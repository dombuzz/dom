/* Gemeinsame Helfer der Audio-Tools. Alles läuft im Browser, keine Datei wird hochgeladen.
   Benötigt /pdf/common.js (PDFX: Ablegefläche, Speichern, ZIP) und /vendor/lame/ (MP3-Encoder im Worker). */
const AUX = (() => {
  const { $, msg, fmtSize, save, zip } = PDFX;
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const MEM_LIMIT = 1.6e9;      // grobe Obergrenze für das entpackte Audio im Speicher (Bytes)
  const FILE_LIMIT = 800e6;     // grösste Datei, die der Browser sinnvoll einlesen kann (Bytes)
  const CHUNK = 1152 * 300;     // Samples pro Block (Vielfaches von 1152, der MP3-Blockgrösse)

  const ACCEPT = 'audio/*,video/*,.opus,.ogg,.oga,.webm,.weba,.m4a,.aac,.wav,.flac,.mp3,.mp4,.mov,.m4v,.mkv,.3gp,.amr,.aif,.aiff,.caf';
  const isMedia = f => /^(audio|video)\//.test(f.type) || /\.(opus|ogg|oga|webm|weba|m4a|aac|wav|flac|mp3|mp4|mov|m4v|mkv|3gp|amr|aif|aiff|caf)$/i.test(f.name);
  const baseName = n => n.replace(/\.[^.]+$/, '');
  const tick = () => new Promise(r => setTimeout(r));
  function fmtDur(s) {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0') : m + ':' + String(x).padStart(2, '0');
  }

  // ---------- Ogg/Opus: Tags und Dauer lesen ----------
  const ascii = (b, o, s) => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));
  function oggInfo(b) {
    if (b.length < 28 || !ascii(b, 0, 'OggS')) return null;
    const packets = []; let cur = [], pos = 0;
    while (pos + 27 <= b.length && packets.length < 2 && ascii(b, pos, 'OggS')) {
      const nseg = b[pos + 26]; let p = pos + 27 + nseg;
      for (let i = 0; i < nseg; i++) {
        const len = b[pos + 27 + i];
        cur.push(b.subarray(p, p + len)); p += len;
        if (len < 255) { const all = new Uint8Array(cur.reduce((s, c) => s + c.length, 0)); let o = 0; for (const c of cur) { all.set(c, o); o += c.length; } packets.push(all); cur = []; }
      }
      pos = p;
    }
    const head = packets[0];
    if (!head || !ascii(head, 0, 'OpusHead')) return null;
    const info = { channels: head[9] || 2, pre: head[10] | (head[11] << 8), dur: 0, tags: {} };
    for (let i = b.length - 27; i >= Math.max(0, b.length - 70000); i--) {   // Granule-Position der letzten Seite
      if (b[i] === 0x4f && ascii(b, i, 'OggS')) {
        const dv = new DataView(b.buffer, b.byteOffset + i + 6, 8);
        const lo = dv.getUint32(0, true), hi = dv.getUint32(4, true);
        if (!(lo === 0xFFFFFFFF && hi === 0xFFFFFFFF)) info.dur = Math.max(0, (hi * 4294967296 + lo - info.pre) / 48000);
        break;
      }
    }
    try {
      const t = packets[1];
      if (t && ascii(t, 0, 'OpusTags')) {
        const dv = new DataView(t.buffer, t.byteOffset, t.length), dec = new TextDecoder();
        let o = 8; o += 4 + dv.getUint32(o, true);
        const n = dv.getUint32(o, true); o += 4;
        for (let k = 0; k < n && o + 4 <= t.length; k++) {
          const len = dv.getUint32(o, true); o += 4;
          const s = dec.decode(t.subarray(o, o + len)); o += len;
          const eq = s.indexOf('=');
          if (eq > 0) { const key = s.slice(0, eq).toUpperCase(); if (!(key in info.tags)) info.tags[key] = s.slice(eq + 1); }
        }
      }
    } catch (e) { /* Tags sind nur ein Zusatz */ }
    return info;
  }

  // ID3v2.3-Kopf mit den wichtigsten Tags (Text als UTF-16)
  function id3(tags) {
    const frames = [];
    const add = (id, text) => {
      text = String(text || '').trim(); if (!text) return;
      const d = new Uint8Array(3 + text.length * 2);
      d[0] = 1; d[1] = 0xFF; d[2] = 0xFE;
      for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); d[3 + i * 2] = c & 255; d[4 + i * 2] = c >> 8; }
      const f = new Uint8Array(10 + d.length);
      f.set([...id].map(c => c.charCodeAt(0)), 0);
      new DataView(f.buffer).setUint32(4, d.length);
      f.set(d, 10); frames.push(f);
    };
    add('TIT2', tags.TITLE); add('TPE1', tags.ARTIST); add('TALB', tags.ALBUM);
    add('TRCK', tags.TRACKNUMBER); add('TCON', tags.GENRE);
    const y = /^\d{4}/.exec(tags.DATE || ''); if (y) add('TYER', y[0]);
    if (!frames.length) return null;
    const size = frames.reduce((s, f) => s + f.length, 0);
    const out = new Uint8Array(10 + size);
    out.set([0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127], 0);
    let o = 10; for (const f of frames) { out.set(f, o); o += f.length; }
    return out;
  }

  // ---------- Einlesen ----------
  // Liefert { ab: AudioBuffer (auf `rate` umgerechnet), info: Opus-Infos oder null }
  async function decode(file, rate, status) {
    status = status || (() => {});
    if (file.size > FILE_LIMIT) throw new Error('Die Datei ist mit ' + fmtSize(file.size) + ' zu gross für den Browser (Grenze rund 800 MB). Bei Videos hilft es, die Aufnahme vorher zu kürzen.');
    if (!OAC) throw new Error('Dieser Browser kann Audio nicht entschlüsseln. Bitte Chrome, Edge, Firefox oder Safari verwenden.');
    status('liest Datei …');
    const buf = await file.arrayBuffer();
    const info = oggInfo(new Uint8Array(buf));
    if (info && info.dur && info.dur * rate * info.channels * 4 > MEM_LIMIT)
      throw new Error('Die Aufnahme (' + fmtDur(info.dur) + ' Min.) ist zu lang für den Arbeitsspeicher des Browsers. Bitte zuerst in kürzere Stücke teilen.');
    status('dekodiert …');
    let ab;
    try { ab = await new OAC(2, 1, rate).decodeAudioData(buf); }
    catch (e) { throw new Error('Dieser Browser kann den Ton dieser Datei nicht lesen (kein gültiges Audio, kein Ton oder Format nicht unterstützt).'); }
    if (ab.length * ab.numberOfChannels * 4 > MEM_LIMIT * 1.5) throw new Error('Die Aufnahme ist zu lang für den Arbeitsspeicher des Browsers. Bitte zuerst kürzen.');
    return { ab, info };
  }

  // ---------- Ausgeben (MP3 oder WAV) ----------
  function call(w, data, transfer) {
    return new Promise((res, rej) => {
      w.onmessage = e => e.data.t === 'err' ? rej(new Error(e.data.msg)) : res(e.data);
      w.onerror = () => rej(new Error('Der MP3-Encoder konnte nicht gestartet werden.'));
      w.postMessage(data, transfer || []);
    });
  }

  /* o: { format:'mp3'|'wav', kbps, mono, from, to (Sample-Indizes), gain (Faktor), fadeIn, fadeOut (Sekunden), tags (Objekt oder null) }
     Rückgabe: Blob */
  async function render(ab, o, progress) {
    progress = progress || (() => {});
    const nch = ab.numberOfChannels, outCh = (o.mono || nch === 1) ? 1 : 2, rate = ab.sampleRate;
    const from = Math.max(0, o.from || 0), to = Math.min(ab.length, o.to == null ? ab.length : o.to), total = Math.max(0, to - from);
    if (!total) throw new Error('Die Auswahl ist leer.');
    const c0 = ab.getChannelData(0), c1 = nch > 1 ? ab.getChannelData(1) : c0;
    const gain = o.gain == null ? 1 : o.gain, fi = Math.round((o.fadeIn || 0) * rate), fo = Math.round((o.fadeOut || 0) * rate);

    const block = (off, n) => {
      const l = new Float32Array(n), r = outCh === 2 ? new Float32Array(n) : null;
      for (let i = 0; i < n; i++) {
        const pos = off + i, idx = from + pos, rem = total - 1 - pos;
        let g = gain;
        if (pos < fi) g *= pos / fi;
        if (rem < fo) g *= rem / fo;
        if (outCh === 1) l[i] = (nch > 1 ? (c0[idx] + c1[idx]) * 0.5 : c0[idx]) * g;
        else { l[i] = c0[idx] * g; r[i] = c1[idx] * g; }
      }
      return { l, r };
    };

    if (o.format === 'wav') {
      const parts = [];
      for (let off = 0; off < total; off += CHUNK) {
        const n = Math.min(CHUNK, total - off), { l, r } = block(off, n);
        const pcm = new Int16Array(n * outCh);
        for (let i = 0; i < n; i++) {
          for (let c = 0; c < outCh; c++) {
            const v = (c ? r : l)[i], s = v < -1 ? -1 : v > 1 ? 1 : v;
            pcm[i * outCh + c] = s < 0 ? s * 32768 : s * 32767;
          }
        }
        parts.push(pcm);
        progress((off + n) / total); await tick();
      }
      const bytes = total * outCh * 2, h = new DataView(new ArrayBuffer(44));
      const wr = (p, s) => [...s].forEach((c, i) => h.setUint8(p + i, c.charCodeAt(0)));
      wr(0, 'RIFF'); h.setUint32(4, 36 + bytes, true); wr(8, 'WAVE'); wr(12, 'fmt ');
      h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, outCh, true);
      h.setUint32(24, rate, true); h.setUint32(28, rate * outCh * 2, true); h.setUint16(32, outCh * 2, true); h.setUint16(34, 16, true);
      wr(36, 'data'); h.setUint32(40, bytes, true);
      return new Blob([h.buffer, ...parts], { type: 'audio/wav' });
    }

    const w = new Worker('/vendor/lame/mp3-worker.js');
    try {
      await call(w, { t: 'init', ch: outCh, rate, kbps: o.kbps || 192 });
      for (let off = 0; off < total; off += CHUNK) {
        const n = Math.min(CHUNK, total - off), { l, r } = block(off, n);
        await call(w, { t: 'pcm', l, r }, r ? [l.buffer, r.buffer] : [l.buffer]);
        progress((off + n) / total);
      }
      const done = await call(w, { t: 'end' });
      const head = o.tags ? id3(o.tags) : null;
      return new Blob(head ? [head, ...done.parts] : done.parts, { type: 'audio/mpeg' });
    } finally { w.terminate(); }
  }

  // ---------- Wellenform ----------
  function peaks(ab, bins) {
    const nch = ab.numberOfChannels, len = ab.length, out = new Float32Array(bins);
    const chs = []; for (let c = 0; c < Math.min(nch, 2); c++) chs.push(ab.getChannelData(c));
    const step = len / bins;
    for (let b = 0; b < bins; b++) {
      const s = Math.floor(b * step), e = Math.max(s + 1, Math.floor((b + 1) * step));
      let m = 0;
      for (const d of chs) for (let i = s; i < e && i < len; i++) { const v = d[i] < 0 ? -d[i] : d[i]; if (v > m) m = v; }
      out[b] = m;
    }
    return out;
  }

  // ---------- Lautheit nach ITU-R BS.1770 / EBU R128 ----------
  // K-Filter: Hochton-Anhebung + Hochpass (Koeffizienten für beliebige Abtastrate berechnet)
  function kFilters(fs) {
    const shelf = (() => {
      const f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
      const A = Math.pow(10, G / 40), w0 = 2 * Math.PI * f0 / fs, al = Math.sin(w0) / (2 * Q), c = Math.cos(w0), sq = 2 * Math.sqrt(A) * al;
      const a0 = (A + 1) - (A - 1) * c + sq;
      return [A * ((A + 1) + (A - 1) * c + sq) / a0, -2 * A * ((A - 1) + (A + 1) * c) / a0, A * ((A + 1) + (A - 1) * c - sq) / a0,
              2 * ((A - 1) - (A + 1) * c) / a0, ((A + 1) - (A - 1) * c - sq) / a0];
    })();
    const hp = (() => {
      const f0 = 38.13547087602444, Q = 0.5003270373238773;
      const w0 = 2 * Math.PI * f0 / fs, al = Math.sin(w0) / (2 * Q), c = Math.cos(w0), a0 = 1 + al;
      return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
    })();
    return [shelf, hp];   // je [b0, b1, b2, a1, a2]
  }

  // Rückgabe: { lufs (integrierte Lautheit, -Infinity bei Stille), peak (grösster Spitzenwert 0..1), peakDb }
  async function loudness(ab, progress) {
    progress = progress || (() => {});
    const fs = ab.sampleRate, nch = Math.min(ab.numberOfChannels, 2), len = ab.length;
    const step = Math.round(fs * 0.1), nsub = Math.floor(len / step);
    const [f1, f2] = kFilters(fs);
    const sub = []; let peak = 0;
    for (let c = 0; c < nch; c++) {
      const x = ab.getChannelData(c), sums = new Float64Array(nsub);
      let x1a = 0, x2a = 0, y1a = 0, y2a = 0, x1b = 0, x2b = 0, y1b = 0, y2b = 0;
      const [b0a, b1a, b2a, a1a, a2a] = f1, [b0b, b1b, b2b, a1b, a2b] = f2;
      for (let s = 0; s < nsub; s++) {
        let acc = 0;
        const end = (s + 1) * step;
        for (let i = s * step; i < end; i++) {
          const v = x[i], av = v < 0 ? -v : v; if (av > peak) peak = av;
          const ya = b0a * v + b1a * x1a + b2a * x2a - a1a * y1a - a2a * y2a;
          x2a = x1a; x1a = v; y2a = y1a; y1a = ya;
          const yb = b0b * ya + b1b * x1b + b2b * x2b - a1b * y1b - a2b * y2b;
          x2b = x1b; x1b = ya; y2b = y1b; y1b = yb;
          acc += yb * yb;
        }
        sums[s] = acc;
        if ((s & 63) === 63) { progress((c + s / nsub) / nch); await tick(); }
      }
      for (let i = nsub * step; i < len; i++) { const av = Math.abs(x[i]); if (av > peak) peak = av; }
      sub.push(sums);
    }
    // 400-ms-Blöcke mit 75 % Überlappung
    const z = [];
    for (let j = 0; j + 4 <= nsub; j++) {
      let sum = 0;
      for (let c = 0; c < nch; c++) sum += (sub[c][j] + sub[c][j + 1] + sub[c][j + 2] + sub[c][j + 3]) / (4 * step);
      z.push(sum);
    }
    const L = v => -0.691 + 10 * Math.log10(v);
    const absGate = z.filter(v => v > 0 && L(v) > -70);
    const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    if (!absGate.length) return { lufs: -Infinity, peak, peakDb };
    const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
    const thr = L(mean(absGate)) - 10;
    const relGate = absGate.filter(v => L(v) > thr);
    return { lufs: L(mean(relGate.length ? relGate : absGate)), peak, peakDb };
  }

  // ---------- Einstellungs-Baustein ----------
  // el: leeres Element; o: { mono, rate, tags } (jeweils true = anzeigen). get() liefert die gewählten Werte.
  function mountSettings(el, o = {}) {
    el.className = 'panel settings'; el.setAttribute('aria-label', 'Einstellungen');
    el.innerHTML =
      '<label>Format<select data-k="fmt"><option value="mp3" selected>MP3</option><option value="wav">WAV (unkomprimiert, gross)</option></select></label>' +
      '<label data-mp3>Qualität (Bitrate)<select data-k="kbps">' +
        '<option value="64">64 kbps · Sprache, klein</option><option value="96">96 kbps · Sprache, gut</option><option value="128">128 kbps · gut</option>' +
        '<option value="192" selected>192 kbps · sehr gut</option><option value="256">256 kbps</option><option value="320">320 kbps · maximal</option></select></label>' +
      (o.mono ? '<label>Kanäle<select data-k="ch"><option value="0" selected>wie Original</option><option value="1">Mono (für Sprache meist genug)</option></select></label>' : '') +
      (o.rate ? '<label>Abtastrate<select data-k="rate"><option value="48000" selected>48 kHz (Video, Radio)</option><option value="44100">44,1 kHz (CD-Standard)</option></select></label>' : '') +
      (o.tags ? '<label class="chk" data-mp3><input type="checkbox" data-k="tags" checked> Titel und Interpret übernehmen</label>' : '');
    const q = k => el.querySelector('[data-k=' + k + ']');
    const sync = () => el.querySelectorAll('[data-mp3]').forEach(x => { x.hidden = q('fmt').value !== 'mp3'; });
    el.addEventListener('change', sync); sync();
    return {
      get: () => ({
        format: q('fmt').value, kbps: +q('kbps').value,
        mono: !!q('ch') && q('ch').value === '1', rate: q('rate') ? +q('rate').value : 48000,
        tags: !!q('tags') && q('tags').checked,
      }),
      onChange: fn => el.addEventListener('change', fn),
    };
  }

  // ---------- Stapel-Verarbeitung mit Dateiliste ----------
  /* Erwartet auf der Seite: #drop, #file, #msg, #list, #dock, #count, #clear, #zip, #run.
     cfg.process(it, ui) → { blob (oder null bei «nur messen»), name, note }; ui.status(text, anteil 0..1).
     cfg.runLabel: Beschriftung des Hauptknopfs. */
  function batch(cfg) {
    const msgEl = $('#msg'), listEl = $('#list');
    let items = [], nextId = 1, running = false;

    PDFX.dropzone($('#drop'), $('#file'), addFiles, isMedia);
    $('#clear').onclick = () => { if (running) return; items = []; render(); };
    $('#run').onclick = runAll;
    $('#zip').onclick = saveZip;
    window.addEventListener('beforeunload', e => { if (running) { e.preventDefault(); e.returnValue = ''; } });

    function addFiles(list) {
      if (!list.length) return msg(msgEl, 'Bitte Audio- oder Videodateien wählen.', 'bad');
      msg(msgEl, '');
      for (const f of list) items.push({ id: nextId++, file: f, state: 'wartet', pct: 0, status: '', blob: null, note: '', err: '', name: '' });
      render();
    }
    function reset() {   // Einstellungen geändert: fertige Dateien müssen neu bearbeitet werden
      if (running) return;
      for (const it of items) if (it.state !== 'wartet') { it.state = 'wartet'; it.blob = null; it.err = ''; it.note = ''; it.status = ''; }
      render();
    }
    function render() {
      listEl.innerHTML = '';
      for (const it of items) {
        const li = document.createElement('li');
        li.innerHTML = '<span class="nm"></span><span class="st"></span>' +
          '<button class="ghost dl" type="button" hidden>Speichern</button>' +
          '<button class="x" type="button" title="Entfernen" aria-label="Entfernen">✕</button>' +
          '<span class="bar" hidden><i></i></span>';
        li.querySelector('.dl').onclick = () => { if (it.blob) save(it.blob, it.name, it.blob.type); };
        li.querySelector('.x').onclick = () => { items = items.filter(x => x !== it); render(); };
        it.el = li; paint(it);
        listEl.appendChild(li);
      }
      update();
    }
    function paint(it) {
      const li = it.el; if (!li) return;
      li.className = 'row ' + it.state;
      const nm = li.querySelector('.nm');
      nm.textContent = it.file.name; nm.title = it.file.name;
      const small = document.createElement('small');
      small.textContent = fmtSize(it.file.size) + (it.dur ? ' · ' + fmtDur(it.dur) + ' Min.' : '');
      nm.appendChild(small);
      let st = '';
      if (it.state === 'wartet') st = 'bereit';
      else if (it.state === 'läuft') st = it.status;
      else if (it.state === 'fertig') st = (it.blob ? 'fertig · ' + fmtSize(it.blob.size) : 'gemessen') + (it.note ? ' · ' + it.note : '');
      else if (it.state === 'fehler') st = it.err;
      li.querySelector('.st').textContent = st;
      li.querySelector('.dl').hidden = !(it.state === 'fertig' && it.blob);
      li.querySelector('.x').disabled = it.state === 'läuft';
      const bar = li.querySelector('.bar');
      bar.hidden = it.state !== 'läuft';
      bar.firstChild.style.width = Math.round(it.pct * 100) + '%';
    }
    function update() {
      const n = items.length, done = items.filter(i => i.state === 'fertig').length, todo = n - done;
      const files = items.filter(i => i.state === 'fertig' && i.blob).length;
      $('#dock').hidden = !n;
      $('#drop').classList.toggle('small', n > 0);
      $('#count').textContent = n + (n === 1 ? ' Datei' : ' Dateien') + (done ? ' · ' + done + ' fertig' : '');
      $('#run').disabled = running || !todo;
      $('#run').textContent = running ? 'Läuft …' : (done && todo ? 'Rest ' + cfg.runLabel.toLowerCase() : cfg.runLabel);
      $('#zip').disabled = running || files < 2;
      $('#clear').disabled = running;
    }
    async function runAll() {
      if (running) return;
      running = true; msg(msgEl, ''); update();
      let ok = 0, bad = 0;
      for (const it of [...items]) {
        if (!items.includes(it) || it.state === 'fertig') continue;
        it.state = 'läuft'; it.pct = 0; it.status = 'startet …'; paint(it); update();
        const ui = { status: (t, p) => { it.status = t; if (p != null) it.pct = p; paint(it); } };
        try {
          const r = await cfg.process(it, ui);
          it.blob = r.blob || null; it.name = r.name || ''; it.note = r.note || '';
          it.state = 'fertig'; it.pct = 1; ok++;
        } catch (e) { it.state = 'fehler'; it.err = e.message || String(e); it.blob = null; bad++; }
        paint(it);
      }
      running = false; update();
      if (ok && !bad) msg(msgEl, ok + (ok === 1 ? ' Datei' : ' Dateien') + ' fertig.' + (items.filter(i => i.blob).length > 1 ? ' Mit «Alle als ZIP speichern» holst du alle auf einmal.' : ''), 'ok');
      else if (bad) msg(msgEl, bad + (bad === 1 ? ' Datei' : ' Dateien') + ' konnten nicht bearbeitet werden (siehe Liste).', 'bad');
    }
    async function saveZip() {
      const used = new Set(), files = [];
      for (const it of items) {
        if (it.state !== 'fertig' || !it.blob) continue;
        let name = it.name, k = 2;
        const dot = name.lastIndexOf('.'), stem = name.slice(0, dot), ext = name.slice(dot);
        while (used.has(name.toLowerCase())) name = stem + ' (' + k++ + ')' + ext;
        used.add(name.toLowerCase());
        files.push({ name, data: new Uint8Array(await it.blob.arrayBuffer()) });
      }
      if (files.length) save(zip(files), 'Audio.zip', 'application/zip');
    }
    render();
    return { reset };
  }

  return { $, msg, fmtSize, fmtDur, baseName, isMedia, ACCEPT, decode, render, peaks, loudness, mountSettings, batch, tick, save };
})();
