/* Gemeinsame Helfer der PDF-Tools. Alles läuft im Browser, kein PDF wird hochgeladen. */
const PDFX = (() => {
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf/vendor/pdf.worker.min.js';
  const $ = (s, r = document) => r.querySelector(s);

  const fmtSize = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(0) + ' kB' : (b / 1048576).toFixed(1) + ' MB';
  const baseName = n => n.replace(/\.pdf$/i, '');
  const pad = (n, w = 3) => String(n).padStart(w, '0');

  function errText(e) {
    const n = e && (e.name || '');
    const m = String((e && e.message) || e);
    if (n === 'PasswordException' || /encrypt|password/i.test(m)) return 'Das PDF ist passwortgeschützt. Bitte zuerst ohne Passwort speichern und dann nochmals versuchen.';
    if (n === 'InvalidPDFException' || /Invalid PDF|No PDF header|Failed to parse/i.test(m)) return 'Das ist keine gültige PDF-Datei.';
    return m;
  }

  function msg(el, text, kind) {
    if (!text) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false; el.textContent = text; el.className = 'msg ' + (kind || '');
  }

  async function readBytes(file) { return new Uint8Array(await file.arrayBuffer()); }
  const isPdf = f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name);

  // pdf.js übergibt den Puffer an einen Worker, deshalb immer eine Kopie
  function openPdf(bytes) { return pdfjsLib.getDocument({ data: bytes.slice() }).promise; }

  // Vorschau-Rendering nacheinander, damit der Speicher bei grossen PDFs nicht überläuft
  let chain = Promise.resolve();
  function queue(fn) { const p = chain.then(fn); chain = p.catch(() => {}); return p; }

  async function renderToCanvas(doc, n, width, extra) {
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: width / v1.width });
    const c = document.createElement('canvas');
    c.width = Math.ceil(viewport.width); c.height = Math.ceil(viewport.height);
    await page.render(Object.assign({ canvasContext: c.getContext('2d'), viewport }, extra || {})).promise;
    return { canvas: c, page, viewport };
  }
  async function thumbURL(doc, n, width = 220) {
    const { canvas } = await renderToCanvas(doc, n, width);
    return canvas.toDataURL('image/jpeg', 0.82);
  }
  // Vorschaubild erst laden, wenn es fast sichtbar ist
  const io = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); e.target._load(); }
  }, { rootMargin: '500px' }) : null;
  function lazyImg(img, loader) {
    img._load = () => queue(loader).then(url => { img.src = url; }).catch(() => {});
    io ? io.observe(img) : img._load();
  }

  function save(bytes, filename, type = 'application/pdf') {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // Seitenbereiche: "1-3, 5, 8-" -> [1,2,3,5,8,...]; Reihenfolge und Wiederholungen wie getippt (ohne Doppelte)
  function parseRange(str, max) {
    const out = [], seen = new Set();
    for (const part of str.split(/[,;\s]+/).filter(Boolean)) {
      const m = part.match(/^(\d*)\s*[-–]\s*(\d*)$/) || part.match(/^(\d+)$/);
      if (!m) return { error: '«' + part + '» ist kein gültiger Bereich. Beispiel: 1-3, 5, 8-' };
      let a, b;
      if (m.length === 2) { a = b = +m[1]; } else { a = m[1] ? +m[1] : 1; b = m[2] ? +m[2] : max; }
      if (a < 1 || b < 1 || a > max || b > max) return { error: 'Seite ausserhalb von 1–' + max + ' in «' + part + '».' };
      const step = a <= b ? 1 : -1;
      for (let i = a; ; i += step) { if (!seen.has(i)) { seen.add(i); out.push(i); } if (i === b) break; }
    }
    return { pages: out };
  }
  function formatRange(arr) {
    const parts = []; let i = 0;
    while (i < arr.length) {
      let j = i;
      while (j + 1 < arr.length && arr[j + 1] === arr[j] + 1) j++;
      parts.push(j > i ? arr[i] + '-' + arr[j] : String(arr[i]));
      i = j + 1;
    }
    return parts.join(', ');
  }

  // Ablegefläche: Klick, Tastatur, Drag & Drop
  function dropzone(zone, input, onFiles) {
    const handle = list => { const f = [...list].filter(isPdf); if (f.length) onFiles(f); else if (list.length) onFiles([]); };
    zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('over'); handle(e.dataTransfer.files); });
    input.addEventListener('change', () => { handle(input.files); input.value = ''; });
  }

  // ZIP ohne Kompression (genügt für PDFs)
  const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function zip(files) {
    const enc = new TextEncoder(), d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const chunks = [], central = []; let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true);
      lh.setUint32(18, size, true); lh.setUint32(22, size, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      chunks.push(new Uint8Array(lh.buffer), name, f.data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
      ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, size, true); ch.setUint32(24, size, true); ch.setUint16(28, name.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + size;
    }
    const cdSize = central.reduce((s, c) => s + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }

  return { $, fmtSize, baseName, pad, errText, msg, readBytes, isPdf, openPdf, queue, renderToCanvas, thumbURL, lazyImg, save, parseRange, formatRange, dropzone, zip };
})();
