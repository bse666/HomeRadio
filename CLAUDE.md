# Hinweise für Claude

- Architektur, Stand und offene Punkte stehen in `PLAN.md` – bei Änderungen dort mitpflegen.
- Antworten an Sven auf Deutsch, kurz.
- Code, Bezeichner, Kommentare, Logs und Tests auf Englisch. Oberflächentexte nur über i18n
  (`public/locales/de.json` + `en.json`, Deutsch ist Standard); nie hart in HTML/JS schreiben. Committen/Pushen nur auf Nachfrage; vorher `npm test` grün.
- Kein TrueNAS-spezifischer Aufbau, keine Extra-Verzeichnisse; TrueNAS nur über `docker-compose.truenas.yml`.
- Port 8420 (HomeTV: 8410). Umgebungsvariablen mit Präfix `HOMERADIO_`, angelehnt an HomeTV.
- Farben: keine helle Schrift auf grauem Grund; Kontrast in Hell- und Dunkelmodus prüfen.
- Tests erzeugen ihre MP3s selbst (`test/helpers.js`), kein ffmpeg nötig.
- Release: Version in `package.json`, `package-lock.json` und den Standard von `HOMERADIO_TAG` in `docker-compose.truenas.yml`
  gemeinsam anheben und mergen; Tag, GitHub-Release und Image macht die CI. Keine Tags von Hand nötig.
