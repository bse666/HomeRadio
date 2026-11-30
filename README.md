# HomeRadio

Self-hosted Radio für den Heimserver: eigene Musik nach Genre, Künstler und Album,
Genre-Endlos-Mix, Steuerung vom Sperrbildschirm – als PWA im Browser oder auf dem Homescreen.

## Start

TrueNAS: Apps → Discover Apps → ⋮ → „Install via YAML“, Inhalt von
[`docker-compose.truenas.yml`](docker-compose.truenas.yml) einfügen und `MUSIC_DIR` auf den Musikordner setzen.
Sonst: `MUSIC_DIR=/pfad/zur/musik docker compose -f docker-compose.truenas.yml up -d`.

Dann `http://<NAS-Adresse>:8420` öffnen. Unter **Einstellungen** die Adresse eintragen, unter der
andere Geräte den Server erreichen (oder `HOMERADIO_BASE_URL` setzen).

**HomePod:** Die Seite auf dem iPhone öffnen (am besten „Zum Home-Bildschirm“), abspielen und im
Kontrollzentrum den HomePod als Ausgabe wählen.

Es gibt kein Login: den Port nur im Heimnetz freigeben.

## Entwicklung

```sh
npm install
HOMERADIO_MUSIC_DIR=~/Musik HOMERADIO_DATA_DIR=./data npm start
npm test
```

Architektur und Plan: [PLAN.md](PLAN.md).
