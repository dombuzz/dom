/* Web Worker für /opus.html: kodiert PCM-Blöcke mit lamejs zu MP3. Läuft im Hintergrund, damit die Seite bedienbar bleibt. */
importScripts('/vendor/lame/lame.min.js');

let enc = null, ch = 1, parts = [];
const toI16 = f => {
  const o = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const s = f[i] < -1 ? -1 : f[i] > 1 ? 1 : f[i];
    o[i] = s < 0 ? s * 32768 : s * 32767;
  }
  return o;
};

onmessage = e => {
  const m = e.data;
  try {
    if (m.t === 'init') {
      ch = m.ch; parts = [];
      enc = new lamejs.Mp3Encoder(m.ch, m.rate, m.kbps);
      postMessage({ t: 'ack' });
    } else if (m.t === 'pcm') {
      const b = ch === 2 ? enc.encodeBuffer(toI16(m.l), toI16(m.r)) : enc.encodeBuffer(toI16(m.l));
      if (b.length) parts.push(b);
      postMessage({ t: 'ack' });
    } else if (m.t === 'end') {
      const b = enc.flush();
      if (b.length) parts.push(b);
      postMessage({ t: 'done', parts }, parts.map(p => p.buffer));
      parts = []; enc = null;
    }
  } catch (err) {
    postMessage({ t: 'err', msg: String((err && err.message) || err) });
  }
};
