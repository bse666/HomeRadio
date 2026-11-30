# Hinweise für Claude

- Architektur, Stand und offene Punkte stehen in `PLAN.md` – bei Änderungen dort mitpflegen.
- Antworten auf Deutsch, kurz. Committen/Pushen nur auf Nachfrage; vorher `npm test` grün.
- Kein TrueNAS-spezifischer Aufbau, keine Extra-Verzeichnisse; TrueNAS nur über `docker-compose.truenas.yml`.
- Port 8420 (HomeTV: 8410). Umgebungsvariablen mit Präfix `HOMERADIO_`, angelehnt an HomeTV.
- Farben: keine helle Schrift auf grauem Grund; Kontrast in Hell- und Dunkelmodus prüfen.
- Tests erzeugen ihre MP3s selbst (`test/helpers.js`), kein ffmpeg nötig.
