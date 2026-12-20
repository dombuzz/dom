# Mitgelieferter MP3-Encoder (läuft komplett im Browser)

- lamejs 1.2.1 (LAME-Port nach JavaScript, LGPL) – Quelle: https://github.com/zhuker/lamejs, LAME: https://lame.sourceforge.net
  Unverändert als `lame.min.js` abgelegt (Lizenzhinweis: `lamejs.LICENSE`). Wird von `/opus.html` über `mp3-worker.js` geladen.

Bewusst im Repo statt per CDN, damit die Audiodateien das Gerät nie verlassen und das Tool ohne externe Anfragen läuft.
