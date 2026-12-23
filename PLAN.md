# HomeRadio – Plan und Stand

Wie HomeTV, aber fürs Ohr: eigene Musik, Podcasts, Internetradio und Genre-„Sender“,
self-hosted auf dem Heimserver, mobil als PWA.

## Architektur

- **Server:** Node.js 22 (ES-Module), nur `node:http`, `node:sqlite` und `music-metadata`.
  Kein Build-Schritt. Start: `npm start`, Tests: `npm test` (node:test).
  - `src/config.js` – Umgebungsvariablen (`HOMERADIO_*`)
  - `src/db.js` – SQLite-Schema (`albums`, `tracks`) in `/data/homeradio.db`
  - `src/scanner.js` – liest `/music` rekursiv, Tags + Cover (eingebettet oder `cover.jpg`/`folder.jpg`),
    inkrementell über mtime/Größe; Genre aus dem Tag, sonst oberster Ordner (abschaltbar), entfernt gelöschte Dateien und leere Alben
  - `src/address.js` – Adresse für andere Geräte (wie HomeTV, siehe unten)
  - `src/queue.js` – gemeinsame Warteschlange auf dem Server (Tabellen `queue_items`, `history`, `kv`),
    DJ-Aktionen, Party-Wünsche, Event `change` → Server-Sent Events `/api/events`
  - `src/autoqueue.js` – Auto-Warteschlange à la mpd-sima, offline aus der Bibliothek
  - `src/api.js` – JSON-API, Streaming mit Range, Cover, M3U-Playlist
  - `src/server.js` – HTTP-Server, statische PWA aus `public/`, periodischer Scan
- **PWA:** `public/` mit reinem JS (`app.js`), Hash-Routing, ein `<audio>`-Element,
  Media Session API (Sperrbildschirm, Kopfhörer-Tasten), Service Worker cached nur die App-Hülle.
  Alle Seiten folgen der Server-Warteschlange per SSE. Das Gerät, auf dem zuletzt „Abspielen“ gedrückt
  wurde, ist die Ausgabe (localStorage `homeradio.output`); andere Geräte sind Fernbedienung/DJ-Pult.
  `next` schickt die Item-ID mit, damit zwei Geräte nicht doppelt weiterschalten.
  Unsichtbare Tabs schließen ihren Event-Stream (`public/live.js`), sonst blockieren mehrere Tabs die
  ~6 Verbindungen pro Host und die Musik bricht ab; ein verstecktes Ausgabe-Tab fragt alle 15 s nach.
- **Sprachen:** Code, Kommentare, Logs und Tests auf Englisch. Oberfläche über `public/i18n.js` und
  `public/locales/<code>.json` (Deutsch Standard, Englisch Fallback). Neue Texte immer als Schlüssel in
  beiden Dateien anlegen. Standardsprache per `HOMERADIO_LANGUAGE`, Nutzer wählt in den Einstellungen.
  Der Scanner speichert `Unknown Artist`/`Unknown Genre`, die Oberfläche übersetzt diese Werte.
- **Docker:** `node:22-alpine`, läuft als beliebige UID (TrueNAS: 568), Port **8420** (HomeTV: 8410).
  Image `ghcr.io/bse666/homeradio`, gebaut von `.github/workflows/ci.yml`: Push auf `main` → `latest`
  (Version `main-<commit>`), Git-Tag `v0.5.0` → `v0.5.0`, `0.5.0`, `0.5` und `latest`. Die Version wird
  als Build-Argument `HOMERADIO_VERSION` eingebaut (`src/version.js`, sonst `package.json`) und steht in
  den Einstellungen, unter `GET /api/version` und im Startlog. Die Compose-Datei nutzt einen festen Tag
  (`HOMERADIO_TAG`, Standard die aktuelle Version). Release: `package.json` und Compose-Standard anheben
  und mergen. Gibt es zur Version auf `main` noch keinen Tag, baut die CI das Image mit den Versions-Tags und legt danach
  Tag `vX.Y.Z` und GitHub-Release an (Jobs `release-check`, `image`, `release`). Von Hand gesetzte Tags `v*` bauen weiterhin
  ein Image. Nur reine `X.Y.Z`-Versionen werden automatisch veröffentlicht. TrueNAS zeigt bei YAML-Apps keine eigene Version an,
  nur den Image-Tag.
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
| `HOMERADIO_OWNTONE_URL` | *(leer)* | Adresse von OwnTone für AirPlay vom Server; leer = aus (Compose: `http://host.docker.internal:3689`) |
| `HOMERADIO_AIRPLAY_STREAM_BASE` | `http://127.0.0.1:<Port>` | Adresse, unter der OwnTone den HomeRadio-Strom abholt |
| `OWNTONE_DIAG` | `0` | Nur Compose, Dienst `owntone`: `1` = nach einem Startfehler weiterlaufen, damit das Log sichtbar bleibt |
| `HOMERADIO_FOLDER_GENRE` | `true` | Ohne Genre-Tag den obersten Ordner unter `/music` als Genre nehmen |
| `HOMERADIO_ANALYSIS` | `true` | Audio-Analyse für Übergänge im Hintergrund (ffmpeg) |
| `HOMERADIO_RADIO_ARTWORK` | `true` | Cover für Radio-Titel online suchen (iTunes, MusicBrainz/Cover Art Archive); `false` = nur eigene Bibliothek |
| `HOMERADIO_CACHE_MB` | `2048` | Platz für vorbereitete Sender-Dateien in `/data/cache`, älteste werden gelöscht |
| `HOMERADIO_ANALYSIS_LOAD` | `50` | Anteil der Zeit (%), den die Analyse arbeiten darf; dazwischen ruht sie (ffmpeg mit einem Thread, `nice 19`) |
| `HOMERADIO_LANGUAGE` | `de` | Standardsprache der Oberfläche (`de`, `en`) |
| `HOMERADIO_DJ_PIN` | *(leer)* | PIN für DJ-Pult und Einstellungen; leer = kein Schutz |

### Adresse (wie HomeTV)

Reihenfolge: `HOMERADIO_BASE_URL` → auf der Webseite unter „Einstellungen“ gespeichert
(`/data/settings.json`) → `X-Forwarded-Host`/`-Proto`/`-Prefix` vom Reverse-Proxy → `Host`-Header.
Ist das Ergebnis `localhost`/`127.0.0.1`, warnt die Einstellungsseite. Genutzt für `/playlist.m3u`
und später für AirPlay/OwnTone und Podcast-Links.

### API (Auszug)

`GET /api/stats`, `/api/genres`, `/api/artists?genre=`, `/api/albums?genre=&artist=`, `/api/albums/:id`,
`/api/albums/:id/cover`, `/api/tracks?genre=&artist=&shuffle=1&limit=`, `/api/search?q=`,
`/api/tracks/:id/stream` (Range), `GET|PUT /api/address`, `GET|POST /api/scan`, `/playlist.m3u?genre=&shuffle=1`,
`GET /api/config`, `GET /api/version`, `GET /api/airplay`, `POST /api/airplay/{start,stop,play,pause}`, `PUT /api/airplay/speakers/:id`, `PUT /api/airplay/settings`, `GET|POST /api/radio`, `GET /api/radio/search`, `POST /api/radio/:id/play`, `POST /api/radio/stop`, `GET /api/radio/:id/stream`, `GET /api/radio/:id/now`, `GET /api/queue`, `GET /api/events` (SSE), `POST /api/queue/{play,add,next,prev,clear}`,
`POST /api/queue/:id/{move,play,approve,reject}`, `DELETE /api/queue/:id`, `PUT /api/queue/auto`, `PUT /api/party`,
`POST /api/login`, Gäste: `GET /api/guest/state`, `GET /api/guest/search?q=`, `POST /api/guest/wish`, `GET /api/party/qr.svg`.

## Umbau: Sender mit gemeinsamem Stand (seit 2026-12-22)

Ziel (Sven): mehrere Sender wie in HomeTV, frei konfigurierbar. Alle Geräte auf einem Sender hören
dieselbe Stelle, auch wenn jemand später einschaltet oder umschaltet. **Stand: Phase 1 (Testversion) ist gebaut**, der Rest ist geplant.

### Ergebnis der Prüfung

**Ja, das geht im Browser** für Sender aus der eigenen Musik. Der Server gibt nur Uhr und Programm vor,
jeder Browser spielt die Datei selbst und regelt sich auf die Sender-Uhr ein.

Prototyp (Wegwerf-Code, zwei getrennte Chromium-Instanzen, die zweite schaltet 4 s später zu und hat 60 ms mehr
Netzlatenz; gemessen am tatsächlich dekodierten Ton, Klick je Sekunde):

| Datei | Abstand zwischen den Geräten |
|---|---|
| MP3 mit fester Bitrate | ca. 3 ms |
| MP3 mit variabler Bitrate, unverändert | **77–179 ms**, dazu rund 0,1–0,3 s neben der Sender-Uhr |
| dieselbe MP3, ohne Neukodierung in einen MP4-Container umgepackt | ca. 5 ms |
| FLAC / AAC (`.m4a`) / Opus | ca. 1 / 2 / 13 ms |

- Folge: Der Browser springt in MP3s mit variabler Bitrate ungenau und meldet trotzdem die richtige Position.
  Sender liefern deshalb **sprunggenaue Dateien** aus, MP3s also verlustfrei umgepackt (`ffmpeg -c copy`).
- Mit der gebauten Testversion (`test/browser/channel-sync.mjs`, zwei Chromium, zweites Gerät mit 10 ms Netzlatenz): ca. 3–5 ms,
  auch nach Weiter, Titelwechsel und Pause; direkt nach dem Einschalten kurz bis 14 ms.
- Die Uhr ist nur so genau wie das Netz: braucht der Hinweg viel länger oder kürzer als der Rückweg, bleibt bis zur halben Laufzeit als
  fester Versatz (60 ms einseitige Latenz ergaben rund 40 ms; der Prototyp oben konnte das nicht sehen). Im Heimnetz sind das wenige ms.
- Grenzen der Messung: ein Rechner, kein echtes Audiogerät, nur Chromium. Firefox, Safari/iPhone, echte
  Lautsprecher und MP3-in-MP4 auf Safari sind ungeprüft; das klärt die Testversion.

**Was beim Drücken passiert**

| Aktion | Wirkung |
|---|---|
| Play / Sender wechseln | Gerät steigt an der aktuellen Stelle ein. Andere Geräte merken nichts. |
| Pause / Stopp | Nur dieses Gerät ist still, der Sender läuft weiter. Play steigt wieder live ein. |
| Weiter, Wunsch, Titel einreihen | Ändert das Programm für **alle** auf dem Sender. Gilt mit ca. 1,5 s Vorlauf, damit alle gleichzeitig wechseln. Wer das darf, ist je Sender einstellbar. |
| Spulen | Auf Sendern nicht möglich. |

**Grenzen**
- iPhone/iPad: Ton über das normale `<audio>`-Element, weil Web Audio dort im Hintergrund wiederholt ausgesetzt hat
  ([WebKit 261554](https://bugs.webkit.org/show_bug.cgi?id=261554), [237878](https://bugs.webkit.org/show_bug.cgi?id=237878)).
  Mit gesperrtem Bildschirm kann das Nachregeln pausieren; beim Entsperren und Titelwechsel wird neu abgeglichen.
- Bluetooth und AirPlay verzögern hinter dem Browser, das kann er nicht zuverlässig messen. Dafür gibt es je Gerät
  einen Regler „Versatz“ (ms).
- Das Niveau fester Multiroom-Systeme (Snapcast nennt [unter 0,2 ms](https://github.com/badaix/snapcast)) erreichen wir
  nicht. Ob es im selben Raum reicht, muss man hören; für verschiedene Räume sollte es genügen.
- **Internetradio** hat keine gemeinsame Position: jede Verbindung puffert anders. Dafür braucht es Phase 3.

### Verglichene Wege

| Weg | Bewertung |
|---|---|
| **A. Sender-Uhr + Dateien, Browser regelt nach** | **Empfohlen.** Kaum Serverlast, `<audio>` auf dem iPhone, Überblenden bleibt möglich. |
| B. Ein Icecast-artiger Strom je Sender | Einfach, aber jedes Gerät puffert anders: keine Synchronität. |
| C. HLS mit Zeitstempeln (`EXT-X-PROGRAM-DATE-TIME`) | Gut für Internetradio (Phase 3): Safari kennt [`getStartDate()`](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/getStartDate), sonst hls.js. Mehrere Sekunden Verzögerung, ffmpeg je laufendem Sender. |
| D. Snapcast / PCM über WebSocket + Web Audio | Am genauesten, aber Web Audio auf dem iPhone, zusätzlicher Dienst, mehr Bandbreite. Nur falls A nicht reicht. |

### Architektur

- **`src/channels.js`**: Sender und Regeln. Tabelle `channels` (`id`, `number`, `name`, `config` als JSON).
  Konfiguration in SQLite mit Formular, kein YAML (HomeTV nutzt `channels.yaml`, das wäre hier eine neue Abhängigkeit);
  Export/Import als JSON.
- **Programm** (auch `src/channels.js`): je Sender in Tabelle `channel_slots` (`channel_id`, `track_id`, `starts_at`,
  `duration`, `start_sec`), mindestens 30 min im Voraus.
  HomeTV berechnet das Programm allein aus der Uhr. Das übernehmen wir nicht ganz, weil Weiter und Wünsche das Programm ändern.
- **Ungenutzte Sender (Sven, 2026-12-22, wie HomeTV):** Die Sender-Uhr läuft immer weiter, Arbeit entsteht nur, solange jemand zuhört.
  Ohne Zuhörer laufen weder Timer noch ffmpeg. Der erste Client steigt dort ein, wo der Sender jetzt wäre: bis 1 h Pause werden die
  Titel dazwischen ergänzt, danach rückt „der Reihe nach“ rechnerisch um die vergangene Zeit weiter, „zufällig“ beginnt mitten in einem Titel.
  Weitere Clients hören gleichzeitig dasselbe: **ein** Programm und **eine** vorbereitete Datei je Titel für alle. Jeder Browser lädt diese
  Datei selbst; ein einziger gemeinsamer Live-Strom (Weg B) wäre nicht synchron. Ein Gerät zählt 45 s nach seiner letzten Meldung als Zuhörer.
- Titelwahl: zufällig ohne Wiederholung in N Stunden und mit Künstler-Abstand, gute Übergänge (`transitions.js`) bevorzugt; oder der Reihe nach.
  Je Sender eigener Verlauf. Unbekannte Längen (VBR-MP3 ohne Header) werden geschätzt und korrigiert, sobald die Datei vorbereitet ist.
- **`src/media-cache.js`**: sprunggenaue Fassung je Titel in `/data/cache` (Größe begrenzt, älteste zuerst gelöscht), nächster Titel wird
  vorab erzeugt. MP3 wird umgepackt; kann der Browser das nicht, AAC. FLAC und M4A unverändert.
  Umpacken dauert unter 1 s; AAC muss neu kodiert werden, dort startet der erste Titel erst nach einigen Sekunden.
- **`public/sync.js`** (reine Logik, getestet): Uhr-Abgleich über `GET /api/time` (8 Messungen, die schnellste zählt, jede Minute
  erneut). Alle 250 ms Soll/Ist vergleichen, Median aus 8 Werten.
  Jede Tempoänderung und jeder Sprung kann hörbar sein (Verdacht: Aussetzer auf dem iPhone, v0.10.0), deshalb (seit v0.10.1, Svens Vorschlag) nur
  einmal je Titelstart einregeln und dann laufen lassen: beim Start ab 20 ms, im laufenden Titel erst ab 100 ms, jeweils mit festem Tempo
  (±0,5 %, ab 100 ms ±1 %), bis der Fehler weg ist; Sprung erst ab 500 ms und höchstens alle 30 s, nur direkt nach dem
  Einschalten schon ab 100 ms. Eine neue Uhr-Messung zählt nur, wenn sie genauer ist als der Unterschied.
- **`public/channel-player.js`**: zwei `<audio>`-Elemente im Wechsel, startet den nächsten Titel vorab geladen auf die Millisekunde und lernt dabei
  die Startverzögerung des Geräts. Ohne Web Audio, deshalb zeigt die Visualisierung auf Sendern eine simulierte Animation.
- **Verteilung**: vorhandene Server-Sent Events, kein WebSocket nötig, weil das Programm im Voraus bekannt ist. Das spielende
  Gerät behält seinen Event-Strom auch im Hintergrund, alle anderen versteckten Tabs schließen ihn wie bisher (`public/live.js`).
- **Überblenden** wird Teil des Programms (Sekunden je Sender), sonst laufen Geräte beim Wechsel auseinander.
- **API**: `GET|POST /api/channels`, `PUT|DELETE /api/channels/:id`, `POST /api/channels/preview`, `GET /api/channels/:id/program`,
  `GET /api/channels/suggestions`, `GET /api/channels/:id/now`, `POST /api/channels/:id/{skip,leave}`, `GET /api/time`, `GET /api/tracks/:id/exact`.

### Sender konfigurieren (Vorbild HomeTV)

- Aus HomeTV: Nummer, Name, Gruppe; Regeln `include`/`exclude` mit `all`/`any`/`not`; Reihenfolge `shuffle`/`sequential`/`interleave`
  (nach Künstler); keine Wiederholung in N Stunden, höchstens N Titel eines Künstlers am Stück; Gewichtung; Zeitblöcke
  („abends Chillout“); Vorlagen; Live-Vorschau der passenden Titel; Programmübersicht; Playlist.
- Regelfelder: Genre, Künstler, Album, Titel, Ordner, Jahr von/bis, Dauer, BPM, neu seit N Tagen.
- Sendertypen: `library` (Regeln), `radio` (Internetradio, Phase 3), `dj` (heutige gemeinsame Warteschlange mit Wünschen, Phase 2).
- Idents/Jingles entsprechen den `breaks` in HomeTV (Phase 4).

### Vorschläge und Favoriten

- Bleibt: gespeicherte Radiosender, Suche bei radio-browser.info, eigene Adressen.
- Neu bei Radio: Favoriten mit Stern und eigener Reihenfolge; Vorschläge vor der ersten Suche (beliebt im eigenen Land, passend zu den
  häufigsten Genres der Bibliothek), schon gespeicherte ausgeblendet.
- Neu bei eigenen Sendern: Vorschläge aus der Bibliothek (Genres und Jahrzehnte mit genug Titeln), mit einem Tipp angelegt.

### Cover weitergeben

- [PR 21](https://github.com/bse666/homeradio/pull/21) ergänzte `GET /api/radio/:id/now`: Titel und Cover eines Radiosenders für
  Clients, die den Strom selbst abspielen, ohne HomeRadio umzuschalten.
- `GET /api/channels/:id/now` (gebaut für eigene Musik) liefert dasselbe für Sender: `title`, `artist`, `album`, `cover`, `startedAt`, `endsAt`,
  `next`, `channel` (Name, Logo). Cover als vollständige Adresse aus der Adress-Logik, damit fremde Clients sie direkt laden können.
- Titel und Cover werden je Sender einmal ermittelt und an alle verteilt (heute getrennt: Snapshot der Warteschlange und PR 21).
- In HomeTV (`main`) gibt es noch keinen Code für HomeRadio. Ein Musiksender dort würde diesen Endpunkt nutzen.

### Phasen

1. **Testversion (v0.10.0)**, gebaut: Tab „Sender“ mit automatisch vorgeschlagenen Genre-Sendern, einfaches Formular (Name, Nummer, Genres,
   Künstler, Jahre, Reihenfolge), Einschalten/Umschalten/Pause, gemeinsames Weiter, Synchronanzeige (Abweichung in ms), Regler „Versatz“,
   Cover über `/now`. Warteschlange, DJ-Pult, Radio und AirPlay bleiben unverändert daneben. Titelwechsel ohne Überblenden.
   - Die CI prüft: zwei Browser liegen unter 50 ms auseinander, auch nach Weiter und Pause, und regeln selten nach, auch bei
     verrauschter Positionsanzeige (±15 ms). Offen: auf Svens Geräten
     30 min ohne hörbares Auseinanderlaufen, inklusive gesperrtem iPhone.
2. **Volle Konfiguration**: verschachtelte Regeln, Zeitblöcke, Vorlagen, Gewichtung, Vorschau, Programmübersicht, Überblenden im Programm.
   DJ-Pult und Party je Sender, die heutige Warteschlange wird ein Sender vom Typ `dj`.
3. **Radio synchron + Vorschläge**: ein Abruf je Radiosender für alle, HLS mit Zeitstempeln; Favoriten und Vorschläge.
4. **Lautsprecher und Extras**: die AirPlay-Zone wählt einen Sender (ersetzt die frühere Idee „Zonen mit eigener Warteschlange“),
   Jingles, Podcasts als Zeitblock, Playlist-Links für fremde Player (nicht synchron).

### Entscheidungen

- Entschieden (Sven, 2026-12-22): Weiterschalten ist je Sender einstellbar, Standard „alle mit DJ-Rechten“.
- Entschieden (Sven, 2026-12-22): Testversion mit eigener Musik wie in Phase 1, Internetradio synchron später.
- Offen, erst für Phase 2: Spielt ein angetipptes Album nur auf dem eigenen Gerät oder auf dem laufenden Sender? Bis dahin wie heute.

## Feature-Plan

### Kern
- [x] Eigene Musik aus `MUSIC_DIR` scannen (Tags, Cover), nach Genre, Künstler, Album
- [x] PWA-Player mit Warteschlange, Suche, Media Session (Sperrbildschirm), Fortsetzen nach Neuladen
- [x] Fuzzy-Suche (Sven, v0.7.1, `src/search.js`) für Bibliothek, DJ-Pult und Wunschseite: jedes Suchwort
      muss ein Wort des Eintrags treffen (Reihenfolge egal), exakt, als Anfang, im Wort oder mit Tippfehlern
      (ab 4 Zeichen 1, ab 7 Zeichen 2, vertauschte Buchstaben zählen einfach). Groß/klein, Akzente und
      ä/ae, ö/oe, ü/ue, ß/ss egal. Gewichtung Titel 1, Künstler 0,9, Album 0,8. Index im Speicher über alle
      Wörter (jedes Wort einmal je Suchwort bewertet), prüft alle 5 s, ob sich die Bibliothek geändert hat.
      Die Radio-Suche fragt weiter radio-browser.info.
      Seit v0.7.2 liegen die Matching-Funktionen in `public/fuzzy.js` (Server und Browser); das DJ-Pult
      hat damit ein Suchfeld über den Genre-Chips (ab 9 Genres), gewählte Genres bleiben sichtbar.
- [x] Stopp-Taste (Sven): beendet die Wiedergabe und springt an den Titelanfang, bei Internetradio wird die
      Verbindung geschlossen; Abspielen startet neu. Auch als Media-Session-Aktion „stop“.
- [x] Genre-Sender und „Alles zufällig“ als Endlos-Wiedergabe über die Auto-Warteschlange
- [x] Oberfläche Deutsch/Englisch (i18n), Code auf Englisch
- [x] Port 8420, variable Adresse wie HomeTV, M3U-Playlist
- [ ] Podcasts per RSS abonnieren, neue Folgen laden, Fortschritt merken
- [x] Internetradio (`src/radio.js`, Tab „Radio“): Sender speichern (Tabelle `stations`), Suche im Katalog
      radio-browser.info (Server fragt mit User-Agent `HomeRadio/<Version>`, mehrere Spiegel), eigene
      Stream-Adressen inkl. .pls/.m3u. Wiedergabe über den Server-Proxy `/api/radio/:id/stream` (geht auch
      bei http-Sendern hinter https, eigener HTTP/1.0-Client, weil Node „ICY 200 OK“ ablehnt). ICY-Titel
      („StreamTitle“) landen im Queue-Snapshot (`radio.title`) und damit auf allen Geräten. Läuft ein Sender,
      wartet die Warteschlange; Weiter/Zurück oder ein neuer Titel kehren zu ihr zurück.
      Offen: Sender im Party-Modus/auf der Wunschseite anzeigen, Sender in Programmplan/Wecker.
- [x] Cover beim Radiohören (Sven, v0.9.0, `src/artwork.js`): aus dem ICY-Titel „Künstler - Titel“ sucht der
      Server ein Cover, zuerst in der eigenen Bibliothek (gleicher Titel, Künstler passt), dann online bei der
      iTunes Search API, danach MusicBrainz + Cover Art Archive. Gesendet werden nur Künstler und Titel; Treffer
      müssen bei Künstler und Titel passen, sonst kein Cover. Bilder liegen in `/data/artwork`, ausgeliefert
      unter `/api/artwork/<sha1>.jpg` (ohne PIN, wie Album-Cover); Tabelle `radio_artwork` merkt sich auch
      Fehlschläge (7 Tage, bei Netzfehlern 1 h). Online-Abfragen laufen nacheinander. Die Warteschlange setzt
      `radio.cover` im Snapshot, sobald das Cover da ist, und leert es bei jedem Titelwechsel.
      Anzeige: Player-Leiste zeigt das Cover mit dem Senderlogo als Badge unten rechts, Text „Titel“ /
      „Künstler · Sender“, dazu LIVE. Visualisierung: Cover groß, darunter Logo + „LIVE · Sender“.
      Sperrbildschirm (Media Session): Cover als Artwork, Sender im Album-Feld. Ohne Cover wie bisher
      Senderlogo, ohne Logo ein generiertes Cover.

### Automatische Warteschlange (à la mpd-sima)
Wenn die Warteschlange fast leer ist, passende Titel nachfüllen statt aufzuhören.
Vorbild: [mpd_sima.cfg(5)](https://manpages.ubuntu.com/manpages/noble/man5/mpd_sima.cfg.5.html).
- [x] Modus **Titel** (einzelne Titel ähnlicher Künstler), **Album** (ganzes Album eines ähnlichen Künstlers),
      **Top** (meistgehörte Titel ähnlicher Künstler, aus eigenem Verlauf)
- [x] Zusätzlich Modus **Genre** (nur dasselbe Genre, für Genre-Sender)
- [x] Ähnlichkeit zuerst offline aus der eigenen Bibliothek: gleiches Genre, gleiche Künstler-Genres,
      Jahrzehnt; später optional Last.fm/ListenBrainz „ähnliche Künstler“ (nur auf Künstler der Bibliothek abgebildet)
- [x] Optionen wie bei sima: Schwelle `queue_length` (Nachfüllen ab N verbleibenden Titeln), `track_to_add`/
      `album_to_add`, Wiederholungs-Sperre für Titel/Künstler/Alben (`history_duration`), Genre-Filter
      (nur bestimmte Genres), Künstler-Sperrliste, `single_album` (keine Titel aus Samplern)
- [x] Umgesetzt in `src/autoqueue.js`, Verlauf in `history`, Einstellungen im DJ-Pult
- [ ] Ähnliche Künstler optional über Last.fm/ListenBrainz (auf Künstler der Bibliothek abgebildet)

### DJ-Panel und Party-Modus
- [x] **DJ-Panel**: manuelle Auswahl zusätzlich zur Auto-Warteschlange. Titel/Alben aus Bibliothek und Suche
      als „Als Nächstes“ oder „Später“ einreihen, per Ziehen umsortieren, entfernen; die Auto-Warteschlange
      füllt nur auf, was der DJ nicht belegt hat. Offen: Ziehen statt Pfeile.
- [ ] **Party-Playlist**: aus einer DJ-Session gespeicherte Playlist, später wieder abspielbar.
- [x] **Party-Modus** (eigene Adresse, z. B. `/party`): große Anzeige „Läuft jetzt / Als Nächstes“, Gäste
      können Wünsche einreichen (optional mit Freigabe durch den DJ, Limit pro Gast), DJ-Panel steuert.
- [x] **Wunschseite** `/wish` für Gäste per QR-Code (im DJ-Pult und auf `#/party`): ohne Navigation,
      nutzt nur `/api/guest/*` (Status, Suche, Wunsch). Adresse aus der Adress-Logik (`HOMERADIO_BASE_URL`).
- [x] **DJ-PIN** (`HOMERADIO_DJ_PIN`, optional): sperrt alles außer Wunschseite, Gast-API, Cover, QR, Health.
      Nach PIN-Eingabe Cookie pro Gerät (`src/auth.js`).
- [x] Architektur: Warteschlange wandert vom Browser auf den Server (`queue`-Tabelle, Quelle `dj`|`auto`|`wish`),
      Clients synchronisieren per Server-Sent Events. Voraussetzung auch für serverseitiges AirPlay (Weg 2).

### Übergänge: Überblenden und passende Titelwahl
**Überblenden (Crossfade)**
- [x] Im Browser: zwei `<audio>`-Elemente (`#audio`, `#audio2`) im Wechsel. Der nächste Titel der
      Warteschlange wird im freien Element vorgeladen; ab „Ende minus Überblendzeit“ startet er, die
      Lautstärke wird per `audio.volume` gerampt (0/3/6/9/12 s je Gerät in den Einstellungen,
      localStorage `homeradio.crossfade`; 0 = lückenlos). Das Gerät meldet den Wechsel mit `next(from)`
      an den Server; `sync()` erkennt das schon laufende Element und lädt nichts neu.
- [x] Lautstärke pro Gerät: Regler in der Player-Leiste (breit: Regler + Stummtaste, Handy: Pop-up), nur für
      diesen Browser (localStorage `homeradio.volume`), nie für den Stream oder andere Geräte. Wirkt als
      Obergrenze auch während des Überblendens. Auf iPhone/iPad ausgeblendet (Tasten am Gerät).
- Einschränkung iPhone/iPad: Safari ignoriert `audio.volume`. Dort nur lückenlos, die Einstellung zeigt
  einen Hinweis. Web Audio wurde bewusst nicht genutzt, weil es im Hintergrund und auf dem Sperrbildschirm
  aussetzen kann. Überblenden für HomePods kommt mit dem serverseitigen Stream (AirPlay, ffmpeg mischt
  die Übergänge), siehe Weg 2.
- [x] Stille am Anfang/Ende (aus der Analyse unten, `startSec`/`endSec` im Queue-Snapshot) wird übersprungen, damit Überblenden nicht in Stille läuft.

**Passende Übergänge in der Auto-Warteschlange**
- [x] Analyse beim Scan, einmal pro Datei, Ergebnis in Tabelle `analysis` (track_id, Version), läuft im
      Hintergrund mit niedriger Priorität und blockiert die Wiedergabe nie. ffmpeg kommt dafür ins Image.
  - Stille am Rand: `silencedetect` → echter Start/Ende des Titels
  - Umgesetzt (`src/analyzer.js`): ffmpeg dekodiert mono 11 kHz, gespeichert wird nur die Energie je
    23-ms-Frame. Daraus: Stille am Rand (−50 dB), Lautheit (RMS, noch nicht EBU R128), Energie der ersten
    und letzten 15 s, Tempo per Onset-Autokorrelation (Tags `TBPM` haben Vorrang).
  - Abschaltbar mit `HOMERADIO_ANALYSIS=false`; ohne ffmpeg läuft alles wie vorher.
  - Gedrosselt (v0.7.3, Sven sah 223 % CPU beim ersten Durchlauf): nach jeder Datei Pause, sodass sie
    höchstens `HOMERADIO_ANALYSIS_LOAD` % der Zeit arbeitet; Fortschritt minütlich im Log.
- Dateinamen, die kein UTF-8 sind (Latin-1 von alten Windows-/Samba-Kopien), werden seit v0.7.3 gefunden und
  gespielt: Pfad als `raw:`+Base64 der Bytes (`src/paths.js`), ffmpeg liest sie über stdin. Tags mit
  falschem Zeichensatz („MÃ¼ller“) werden repariert. Nicht lesbare Dateien stehen in `scan_errors` und
  werden erst nach einer Änderung wieder gelesen (vorher bei jedem Scan erneut).
  - Tonart: zuerst aus Tags (`TKEY`/`initialkey`, z. B. von Mixed In Key, Rekordbox), Erkennung im Server später
- [x] Bewertung „passt der Übergang A → B“ (0–1) in `src/transitions.js`:
  - Tempo: Abstand in %, halbes/doppeltes Tempo zählt als passend (±6 % ideal)
  - Tonart: Camelot-Rad, gleiche Zahl oder ±1 bzw. Dur/Moll-Wechsel gilt als harmonisch
  - Energie: Outro von A zu Intro von B, große Sprünge werden abgewertet
- [x] Gewichtung gegen die Sima-Ähnlichkeit: Erst filtern Regeln wie bisher (Verlauf, Künstler-Abstand,
      Genre-Filter), dann Rang = 0,6 × Ähnlichkeit + 0,4 × Übergang. Der Regler „Übergänge“ im DJ-Pult
      (aus / normal / DJ-Mix) verschiebt das Gewicht bis 0,3/0,7. Fehlen Analysewerte, zählt nur die Ähnlichkeit.

### Zonen
- Abgelöst durch den Umbau „Sender mit gemeinsamem Stand“ (oben): Räume wählen einen Sender, statt eigene Warteschlangen zu haben.

### HomeTV-artig
- [ ] Sender mit gemeinsamem Programm, Programmplan und Jingles: siehe „Umbau: Sender mit gemeinsamem Stand“

### Bedienung
- [ ] Mehrere Nutzer mit eigenem Verlauf (auch für die Auto-Warteschlange) und Favoriten (derzeit kein Login, nur im Heimnetz freigeben)
- [ ] Mehrere Genres pro Titel (derzeit wird nur das erste Genre-Tag genutzt)

### HomePod / Lautsprecher
- [x] Weg 1: PWA auf dem iPhone, Ausgabe im Kontrollzentrum per AirPlay auf den HomePod
- [x] Weg 2: AirPlay vom Server, eine Zone (Sven, 2026-11-30): `src/airplay.js` spielt die Warteschlange
      (inkl. Überblenden auf dem Server, Radio) selbst ab. ffmpeg dekodiert je Titel zu PCM (44,1 kHz,
      s16le, stereo), JS mischt Überblendungen, ein Taktgeber hält die Ausgabe 2 s vor Echtzeit, ein
      zweites ffmpeg kodiert MP3. OwnTone (zweiter Container, Host-Netzwerk für mDNS) holt den Strom unter
      `/api/airplay/stream/<token>.mp3` (öffentlich nur mit Zufalls-Token) und spielt ihn auf die
      gewählten Lautsprecher. Steuerung komplett in HomeRadio (Tab „Lautsprecher“, nur sichtbar mit
      `HOMERADIO_OWNTONE_URL`): starten/beenden, Lautsprecher an/aus, Lautstärke je Gerät, PIN-Kopplung,
      eigenes Überblenden. Läuft die Zone, sind alle Browser Fernbedienungen (Snapshot `airplay`).
      Das OwnTone-Image startet sonst per OpenRC, das auf TrueNAS am read-only `/sys/fs/cgroup`
      scheitert (v0.6.0); seit v0.6.1 startet der Compose-Entrypoint dbus, Avahi und `owntone -f` selbst
      (CI prüft das mit read-only cgroup). Seit v0.6.2 liegt das Startskript als Compose-`config`
      unter `/homeradio-owntone.sh`: es meldet jeden Schritt (`[homeradio-owntone] …`), prüft
      Config, Schreibrechte, Port 3689 und Avahi und nennt beim Abbruch den Grund;
      `OWNTONE_DIAG=1` lässt den Container nach einem Fehler weiterlaufen. Healthcheck über die
      OwnTone-API (der des Images fragt OpenRC). MPD und Websocket von OwnTone sind aus. Der Tab
      „Lautsprecher“ zeigt OwnTone-Version und Adresse bzw. die genaue Fehlermeldung.
      Seit v0.6.3: Läuft auf dem Host Avahi (TrueNAS), nutzt OwnTone es über dessen D-Bus
      (`/run/dbus:/run/host-dbus:ro`, geprüft als uid `PUID`); sonst startet der Container ein eigenes
      Avahi im Vordergrund (Meldungen im Log, ohne chroot/rlimits). Auf TrueNAS war das eigene
      Avahi neben dem des Hosts ohne sichtbaren Grund gescheitert. Noch offen: Avahi im Container neben dem Avahi des Hosts,
      echte HomePods. Offen: mehrere Zonen (mehrere OwnTone-Instanzen).
- [x] Ausgabe in der Player-Leiste (Sven, v0.7.0): AirPlay-Symbol öffnet „Ausgabe“: Browser oder
      AirPlay-Lautsprecher (startet/beendet die Zone), Lautsprecher an/aus und Lautstärke je Gerät,
      Fehlerhinweis. Kopplung (PIN), Überblenden der Zone und OwnTone-Status bleiben auf `#/speakers`
      („Kopplung und Einstellungen“), der Tab dafür entfällt.
- [x] Visualisierung (Sven, v0.8.0): Taste mit Balken-Symbol in der Player-Leiste öffnet eine Vollbild-Ansicht
      (`public/visual.js`, reine Logik in `public/visual-core.js`, getestet). Modi, gemerkt je Gerät
      (localStorage `homeradio.visual`): **Cover** (Cover scharf, dahinter groß und unscharf), **Spektrum**
      (Balken), **Welle** (Oszilloskop mit Nachleuchten), **Partikel** (rundes Cover, Strahlenkranz, Partikel
      auf dem Beat). Farben aus dem Cover (48×48-Pixel, Farbeimer gewichtet nach Sättigung, Akzente mit
      Kontrast ≥ 4,5 zum dunklen Grund). Ohne Cover und bei Radio ein **generiertes Cover**: Farbverlauf aus dem
      Hash von Album/Sender, ruhige Formen, Titel groß (Größe passt sich an), Künstler kursiv in Serifenschrift;
      bei Radio aus dem ICY-Titel „Künstler - Titel“. Dasselbe generierte Cover steht auch in der Player-Leiste.
      Echte Pegel per Web-Audio-`AnalyserNode` nur, wenn dieses Gerät selbst spielt (Streams kommen über den
      eigenen Server, also kein CORS-Problem); das Einhängen passiert erst beim Öffnen eines Visualizers und
      bleibt bis zum Neuladen. Sonst simulierte Animation im Takt (BPM aus der Analyse, `bpm` im Snapshot)
      mit Hinweis: anderes Gerät, AirPlay-Zone, iPhone/iPad (Web Audio würde die Wiedergabe im Hintergrund
      stören) oder kein Signal. Hält den Bildschirm wach (Wake Lock), Vollbild wo möglich, Bedienung blendet
      sich beim Spielen nach 3,5 s aus.
- [x] Klick auf Cover/Titel in der Player-Leiste (Sven, v0.7.0): Musik → DJ-Pult mit Warteschlange,
      Radio → Senderliste; ist man schon dort, scrollt es nach oben. Ohne DJ-Rechte gibt es die
      Player-Leiste nicht (PIN-Seite); ist der Party-Modus an, bietet die PIN-Seite „Zur Wunschliste“
      (`/api/config` meldet `party`).
- [ ] Initiale Playlists (Idee Sven, 2026-11-30, noch zu klären): womit eine leere Warteschlange bzw. der
      Party-Modus startet (gespeicherte Playlist, Genre-Mix, Zufall; Standard in den Einstellungen,
      wählbar im DJ-Pult), dazu Sammel-Playlists (Lieblingstitel, zuletzt gespielt, je Genre).
- [ ] Später: Sonos/Chromecast/DLNA, Sleep-Timer, Wecker

## Offene Punkte
- Image wird erst gebaut, wenn der Stand auf `main` liegt (CI-Workflow); bis dahin lokal `docker build`.
- Dauer wird bei VBR-MP3 ohne Xing-Header nur geschätzt (Scan ohne Vollanalyse, bewusst schnell).
- Ohne `HOMERADIO_DJ_PIN` kann jeder im Netz das DJ-Pult öffnen. Port nur im Heimnetz freigeben.
- Pause/Play wirkt nur auf dem Ausgabegerät; andere Geräte können weiterschalten und die Warteschlange ändern.
