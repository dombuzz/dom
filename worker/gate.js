// Cloudflare Worker «dom»: liefert die ganze Seite aus, aber nur nach Anmeldung.
// Secret PASSWORT im Dashboard anlegen. Ohne Secret wird nichts ausgeliefert.
// Service-Binding TODO_API -> Worker «todo», WP_API -> Worker «wp».
const DAYS = 30;
const enc = new TextEncoder();

async function sign(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const same = (a, b) => a.length === b.length && [...a].reduce((d, c, i) => d | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;

async function loggedIn(req, secret) {
  const m = (req.headers.get('Cookie') || '').match(/(?:^|;\s*)dom=(\d+)\.([0-9a-f]{64})/);
  return !!m && Number(m[1]) > Date.now() && same(m[2], await sign(secret, m[1]));
}

const loginPage = (error, next) => new Response(`<!doctype html><html lang="de"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Anmelden</title>
<style>body{background:#111110;color:#eee;font:16px system-ui,sans-serif;display:flex;justify-content:center;padding-top:14vh}
form{width:min(340px,90vw)}input,button{box-sizing:border-box;width:100%;font:inherit;padding:10px 12px;border-radius:8px;margin-top:10px}
input{background:#1d1d1b;color:#eee;border:1px solid #444}button{background:#f0952a;border:0;font-weight:600}p{color:#f0952a}</style>
<form method="post" action="/__login"><h1>Anmelden</h1><input type="hidden" name="next" value="${next.replace(/[&"<>]/g, c => '&#' + c.charCodeAt(0) + ';')}">
<input type="password" name="pw" placeholder="Passwort" autocomplete="current-password" required autofocus><button>Anmelden</button>
<p>${error}</p></form></html>`, { status: 401, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });

export default {
  async fetch(req, env) {
    if (!env.PASSWORT) return new Response('Secret PASSWORT fehlt.', { status: 503 });
    const url = new URL(req.url);

    if (url.pathname === '/__login' && req.method === 'POST') {
      const form = await req.formData();
      let next = String(form.get('next') || '/');
      if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) next = '/';
      if (!same(await sign(env.PASSWORT, String(form.get('pw'))), await sign(env.PASSWORT, env.PASSWORT))) {
        await new Promise(r => setTimeout(r, 1000));
        return loginPage('Passwort falsch.', next);
      }
      const until = String(Date.now() + DAYS * 864e5);
      return new Response(null, { status: 303, headers: {
        Location: next,
        'Set-Cookie': `dom=${until}.${await sign(env.PASSWORT, until)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`,
      } });
    }

    if (!(await loggedIn(req, env.PASSWORT))) return loginPage('', url.pathname + url.search);

    const api = url.pathname.match(/^\/api\/(todo|wp)(\/.*)$/);
    if (api) {
      const target = api[1] === 'todo' ? env.TODO_API : env.WP_API;
      return target.fetch(new Request(`https://${api[1]}${api[2]}${url.search}`, req));
    }

    // Die alte Sperre im Browser ist hier überflüssig.
    if (url.pathname === '/gate.js') return new Response('', { headers: { 'Content-Type': 'text/javascript' } });

    const headers = new Headers(req.headers);
    headers.delete('If-None-Match'); headers.delete('If-Modified-Since');
    const res = await env.ASSETS.fetch(new Request(req, { headers }));
    const out = new Headers(res.headers);
    out.set('Cache-Control', 'private, no-store');
    if (!(res.headers.get('Content-Type') || '').includes('text/html')) return new Response(res.body, { status: res.status, headers: out });
    // Todo und Wärmepumpe laufen über diesen Worker statt über die öffentlichen Adressen.
    const html = (await res.text())
      .replaceAll('https://todo.zappa-pfadi.workers.dev', '/api/todo')
      .replaceAll('https://wp.zappa-pfadi.workers.dev', '/api/wp');
    out.delete('Content-Length'); out.delete('ETag');
    return new Response(html, { status: res.status, headers: out });
  },
};
