# HomeRadio – Plan und Stand

Wie HomeTV, aber fürs Ohr: eigene Musik, Podcasts, Internetradio und Genre-„Sender“,
self-hosted auf dem Heimserver, mobil als PWA.

## Architektur

- **Server:** Node.js 22 (ES-Module), nur `node:http`, `node:sqlite` und `music-metadata`.
  Kein Build-Schritt. Start: `npm start`, Tests: `npm test` (node:test).
  - `src/config.js` – Umgebungsvariablen (`HOMERADIO_*`)
  - `src/db.js` – SQLite-Schema (`albums`, `tracks`) in `/data/homeradio.db`
  - `src/scanner.js` – liest `/music` rekursiv, Tags + Cover (eingebettet oder `cover.jpg`/`folder.jpg`),
    inkrementell über mtime/Größe, entfernt gelöschte Dateien und leere Alben
  - `src/address.js` – Adresse für andere Geräte (wie HomeTV, siehe unten)
  - `src/api.js` – JSON-API, Streaming mit Range, Cover, M3U-Playlist
  - `src/server.js` – HTTP-Server, statische PWA aus `public/`, periodischer Scan
- **PWA:** `public/` mit reinem JS (`app.js`), Hash-Routing, ein `<audio>`-Element,
  Media Session API (Sperrbildschirm, Kopfhörer-Tasten), Service Worker cached nur die App-Hülle.
- **Docker:** `node:22-alpine`, läuft als beliebige UID (TrueNAS: 568), Port **8420** (HomeTV: 8410).
  Image `ghcr.io/bse666/homeradio`, gebaut von `.github/workflows/ci.yml` bei Push auf `main`.
  Einzige Compose-Datei: `docker-compose.truenas.yml` (läuft auch mit `docker compose`).

### Umgebungsvariablen

| Variable | Standard | Bedeutung |
|---|---|---|
| `HOMERADIO_PORT` | `8420` | Port |
| `HOMERADIO_HOST` | `0.0.0.0` | Bind-Adresse |
| `HOMERADIO_BASE_URL` | *(automatisch)* | Adresse für andere Geräte, z. B. `http://192.168.1.10:8420` |
| `HOMERADIO_MUSIC_DIR` | `/music` | Musikordner im Container |
| `HOMERADIO_DATA_DIR` | `/data` | DB, Cover, `settings.json` |
| `HOMERADIO_SCAN_INTERVAL_MINUTES` | `60` | automatische Scans, `0` = nur beim Start |

### Adresse (wie HomeTV)

Reihenfolge: `HOMERADIO_BASE_URL` → auf der Webseite unter „Einstellungen“ gespeichert
(`/data/settings.json`) → `X-Forwarded-Host`/`-Proto`/`-Prefix` vom Reverse-Proxy → `Host`-Header.
Ist das Ergebnis `localhost`/`127.0.0.1`, warnt die Einstellungsseite. Genutzt für `/playlist.m3u`
und später für AirPlay/OwnTone und Podcast-Links.

### API (Auszug)

`GET /api/stats`, `/api/genres`, `/api/artists?genre=`, `/api/albums?genre=&artist=`, `/api/albums/:id`,
`/api/albums/:id/cover`, `/api/tracks?genre=&artist=&shuffle=1&limit=`, `/api/search?q=`,
`/api/tracks/:id/stream` (Range), `GET|PUT /api/address`, `GET|POST /api/scan`, `/playlist.m3u?genre=&shuffle=1`.

## Feature-Plan

### Kern
- [x] Eigene Musik aus `MUSIC_DIR` scannen (Tags, Cover), nach Genre, Künstler, Album
- [x] PWA-Player mit Warteschlange, Suche, Media Session (Sperrbildschirm), Fortsetzen nach Neuladen
- [x] Genre-Endlos-Mix (Vorstufe der Genre-Sender) und „Alles zufällig“
- [x] Port 8420, variable Adresse wie HomeTV, M3U-Playlist
- [ ] Podcasts per RSS abonnieren, neue Folgen laden, Fortschritt merken
- [ ] Internetradio-Sender (Stream-URLs, optional Katalog radio-browser.info)

### Automatische Warteschlange (à la mpd-sima)
Wenn die Warteschlange fast leer ist, passende Titel nachfüllen statt aufzuhören.
Vorbild: [mpd_sima.cfg(5)](https://manpages.ubuntu.com/manpages/noble/man5/mpd_sima.cfg.5.html).
- [ ] Modus **Titel** (einzelne Titel ähnlicher Künstler), **Album** (ganzes Album eines ähnlichen Künstlers),
      **Top** (meistgehörte Titel ähnlicher Künstler, aus eigenem Verlauf)
- [ ] Ähnlichkeit zuerst offline aus der eigenen Bibliothek: gleiches Genre, gleiche Künstler-Genres,
      Jahrzehnt; später optional Last.fm/ListenBrainz „ähnliche Künstler“ (nur auf Künstler der Bibliothek abgebildet)
- [ ] Optionen wie bei sima: Schwelle `queue_length` (Nachfüllen ab N verbleibenden Titeln), `track_to_add`/
      `album_to_add`, Wiederholungs-Sperre für Titel/Künstler/Alben (`history_duration`), Genre-Filter
      (nur bestimmte Genres), Künstler-Sperrliste, `single_album` (keine Titel aus Samplern)
- [ ] Architektur: serverseitiges Modul `src/autoqueue.js` mit `GET /api/autoqueue?seed=<trackId>&mode=…`,
      Wiedergabe-Verlauf in SQLite (`history`: track_id, user, played_at). Der Genre-Endlos-Mix in `app.js`
      (`maybeExtendRadio`) wird dann auf diese API umgestellt; die Genre-Sender nutzen dieselbe Logik.

### DJ-Panel und Party-Modus
- [ ] **DJ-Panel**: manuelle Auswahl zusätzlich zur Auto-Warteschlange. Titel/Alben aus Bibliothek und Suche
      als „Als Nächstes“ oder „Später“ einreihen, per Ziehen umsortieren, entfernen; die Auto-Warteschlange
      füllt nur auf, was der DJ nicht belegt hat. Optional Übergänge (Crossfade) und „Danach ähnlich weiter“.
- [ ] **Party-Playlist**: aus einer DJ-Session gespeicherte Playlist, später wieder abspielbar.
- [ ] **Party-Modus** (eigene Adresse, z. B. `/party`): große Anzeige „Läuft jetzt / Als Nächstes“, Gäste
      können Wünsche einreichen (optional mit Freigabe durch den DJ, Limit pro Gerät), DJ-Panel steuert.
- [ ] Architektur: Warteschlange wandert vom Browser auf den Server (`queue`-Tabelle, Quelle `dj`|`auto`|`wish`),
      Clients synchronisieren per Server-Sent Events. Voraussetzung auch für serverseitiges AirPlay (Weg 2).

### HomeTV-artig
- [ ] Echte Genre-„Sender“ mit festem Programm (alle hören dasselbe), Jingles/Ansagen dazwischen
- [ ] Programmplan, z. B. morgens Podcasts, abends Chillout

### Bedienung
- [ ] Mehrere Nutzer mit eigenem Verlauf (auch für die Auto-Warteschlange) und Favoriten (derzeit kein Login, nur im Heimnetz freigeben)
- [ ] Mehrere Genres pro Titel (derzeit wird nur das erste Genre-Tag genutzt)

### HomePod / Lautsprecher
- [x] Weg 1: PWA auf dem iPhone, Ausgabe im Kontrollzentrum per AirPlay auf den HomePod
- [ ] Weg 2: serverseitig AirPlay 2 (z. B. OwnTone als Ausgabe-Dienst, Host-Netzwerk für mDNS);
      Sender laufen dann dauerhaft auf HomePods, Handy nur Fernbedienung, mehrere Räume
- [ ] Später: Sonos/Chromecast/DLNA, Sleep-Timer, Wecker

## Offene Punkte
- Image wird erst gebaut, wenn der Stand auf `main` liegt (CI-Workflow); bis dahin lokal `docker build`.
- Dauer wird bei VBR-MP3 ohne Xing-Header nur geschätzt (Scan ohne Vollanalyse, bewusst schnell).
- Keine Authentifizierung: Port nur im Heimnetz freigeben.
