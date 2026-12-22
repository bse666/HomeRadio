# HomeRadio

**Self-hosted radio for your home server.** HomeRadio turns your own music library into
genre stations: it scans your music folder (tags and cover art), sorts it by genre, artist
and album, and plays it as an endless mix, controllable from the phone's lock screen.
It runs as a single small Docker container (Node.js + SQLite) and is used as a
Progressive Web App, so it can be installed on the home screen and played to a HomePod via AirPlay.
It has an mpd-sima-style auto queue, a DJ panel shared by every device and a party mode
where guests request songs. UI in German and English. Planned: podcasts, internet radio,
scheduled programming and AirPlay from the server. Sibling project of [HomeTV](https://github.com/bse666/hometv).

---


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

**Sender (Beta):** Im Tab „Sender“ einen Vorschlag antippen oder einen eigenen Sender anlegen. Alle Geräte auf
einem Sender spielen dieselbe Stelle. Hängt ein Gerät hörbar nach (Bluetooth, AirPlay), hilft dort „Versatz auf diesem Gerät“.

Es gibt kein Login: den Port nur im Heimnetz freigeben.

## Entwicklung

```sh
npm install
HOMERADIO_MUSIC_DIR=~/Musik HOMERADIO_DATA_DIR=./data npm start
npm test
```

Architektur und Plan: [PLAN.md](PLAN.md).
