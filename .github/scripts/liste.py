#!/usr/bin/env python3
"""Erzeugt tools.json: alle HTML-Seiten mit ihrem <title>.
Die Startseite (index.html) liest diese Datei für das Dropdown. So braucht sie keine Abfrage
bei der GitHub-API mehr (deren Limit von 60 Anfragen pro Stunde und IP blockiert sonst die Liste)."""
import html, json, pathlib, re

root = pathlib.Path(__file__).resolve().parents[2]
eintraege = []
for p in sorted(root.rglob('*.html')):
    rel = p.relative_to(root).as_posix()
    if any(t.startswith('.') or t in ('node_modules', 'vendor') for t in rel.split('/')[:-1]):
        continue
    kopf = p.read_text(encoding='utf-8', errors='replace')[:20000]
    m = re.search(r'<title[^>]*>(.*?)</title>', kopf, re.S | re.I)
    titel = html.unescape(re.sub(r'\s+', ' ', m.group(1))).strip() if m else ''
    eintraege.append({'path': rel, 'title': titel})

text = json.dumps(eintraege, ensure_ascii=False, indent=1) + '\n'
ziel = root / 'tools.json'
if not ziel.exists() or ziel.read_text(encoding='utf-8') != text:
    ziel.write_text(text, encoding='utf-8')
    print('tools.json aktualisiert:', len(eintraege), 'Seiten')
else:
    print('tools.json ist aktuell')
