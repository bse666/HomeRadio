// HomeRadio – PWA-Oberfläche (ohne Build-Schritt, reines ES-Modul)

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');

// ---------- Hilfsfunktionen ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;
const fmtTime = (s) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const hue = (str) => [...String(str)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
// Dunkle, gesättigte Verläufe: weiße Schrift bleibt gut lesbar
const hueBg = (str) => {
  const h = hue(str);
  return `background: linear-gradient(135deg, hsl(${h} 55% 26%), hsl(${(h + 40) % 360} 55% 18%))`;
};
const coverUrl = (albumId) => `/api/albums/${albumId}/cover`;
const initials = (s) => String(s || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

function art(albumId, hasCover, label, cls = 'art') {
  if (hasCover && albumId) return `<img class="${cls}" src="${coverUrl(albumId)}" alt="" loading="lazy">`;
  return `<div class="${cls} ph" style="${hueBg(label)}" aria-hidden="true">${esc(initials(label))}</div>`;
}

async function api(path, opts) {
  const res = await fetch(`/api${path}`, opts);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// ---------- Player ----------
const audio = $('#audio');
const playerEl = $('#player');
const STORAGE_KEY = 'homeradio.player';

const player = {
  queue: [],
  index: -1,
  radio: null, // { genre } für Endlos-Genre-Mix
  loadingMore: false,

  get current() { return this.queue[this.index]; },

  play(tracks, start = 0, { radio = null } = {}) {
    if (!tracks.length) return;
    this.queue = tracks.slice();
    this.radio = radio;
    this.load(start, true);
  },

  enqueue(tracks) {
    this.queue.push(...tracks);
    if (this.index < 0) this.load(0, true);
    this.save();
    if (location.hash === '#/queue') route();
  },

  load(i, autoplay, position = 0) {
    if (i < 0 || i >= this.queue.length) return;
    this.index = i;
    const t = this.current;
    audio.src = `/api/tracks/${t.id}/stream`;
    if (position) audio.addEventListener('loadedmetadata', () => { audio.currentTime = position; }, { once: true });
    if (autoplay) audio.play().catch(() => {});
    this.render();
    this.updateMediaSession();
    this.save();
    this.maybeExtendRadio();
    document.querySelectorAll('[data-track-id]').forEach((el) => {
      el.classList.toggle('current', Number(el.dataset.trackId) === t.id);
    });
  },

  toggle() {
    if (!this.current) return;
    if (audio.paused) audio.play().catch(() => {}); else audio.pause();
  },
  next() {
    if (this.index + 1 < this.queue.length) this.load(this.index + 1, true);
    else if (this.radio) this.maybeExtendRadio(true);
  },
  prev() {
    if (audio.currentTime > 4 || this.index === 0) audio.currentTime = 0;
    else this.load(this.index - 1, true);
  },

  async maybeExtendRadio(playAfter = false) {
    if (!this.radio || this.loadingMore || this.queue.length - this.index > 3) return;
    this.loadingMore = true;
    try {
      const recent = new Set(this.queue.slice(-30).map((t) => t.id));
      const q = this.radio.genre ? `genre=${enc(this.radio.genre)}&` : '';
      let more = await api(`/tracks?${q}shuffle=1&limit=50`);
      const fresh = more.filter((t) => !recent.has(t.id));
      if (fresh.length) more = fresh;
      this.queue.push(...more);
      // Warteschlange nicht endlos wachsen lassen
      if (this.index > 200) { this.queue.splice(0, 100); this.index -= 100; }
      this.save();
      if (playAfter) this.load(this.index + 1, true);
    } catch (e) {
      console.warn('Genre-Mix konnte nicht nachladen', e);
    } finally {
      this.loadingMore = false;
    }
  },

  render() {
    const t = this.current;
    playerEl.hidden = !t;
    if (!t) return;
    $('#np-title').textContent = t.title;
    $('#np-artist').textContent = [t.artist, t.album].filter(Boolean).join(' · ');
    const img = $('#np-cover');
    if (t.hasCover) { img.src = coverUrl(t.albumId); img.style.visibility = ''; }
    else { img.removeAttribute('src'); img.style.visibility = 'hidden'; }
    document.title = `${t.title} – HomeRadio`;
  },

  updateMediaSession() {
    if (!('mediaSession' in navigator) || !this.current) return;
    const t = this.current;
    const artwork = t.hasCover
      ? [{ src: new URL(coverUrl(t.albumId), location.href).href, sizes: '512x512' }]
      : [{ src: new URL('/icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }];
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.artist, album: this.radio?.genre ? `${t.album} · ${this.radio.genre}-Mix` : t.album, artwork,
    });
  },

  updatePosition() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration, playbackRate: audio.playbackRate,
        position: Math.min(audio.currentTime, audio.duration),
      });
    } catch { /* ältere Browser */ }
  },

  save() {
    try {
      const start = Math.max(0, this.index - 50);
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        queue: this.queue.slice(start, start + 300), index: this.index - start,
        position: audio.currentTime || 0, radio: this.radio,
      }));
    } catch { /* Speicher voll oder privat */ }
  },

  restore() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (!s?.queue?.length) return;
      this.queue = s.queue;
      this.radio = s.radio;
      this.load(Math.min(s.index, s.queue.length - 1), false, s.position);
    } catch { /* ignorieren */ }
  },
};

const seek = $('#seek');
let seeking = false;
$('#btn-play').addEventListener('click', () => player.toggle());
$('#btn-next').addEventListener('click', () => player.next());
$('#btn-prev').addEventListener('click', () => player.prev());
seek.addEventListener('input', () => { seeking = true; });
seek.addEventListener('change', () => {
  if (Number.isFinite(audio.duration)) audio.currentTime = (seek.value / 1000) * audio.duration;
  seeking = false;
});

let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  if (!seeking && Number.isFinite(audio.duration) && audio.duration > 0) {
    seek.value = Math.round((audio.currentTime / audio.duration) * 1000);
  }
  $('#np-time').textContent = `${fmtTime(audio.currentTime)} / ${fmtTime(audio.duration)}`;
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); player.save(); player.updatePosition(); }
});
audio.addEventListener('play', () => {
  playerEl.classList.add('playing');
  $('#btn-play').setAttribute('aria-label', 'Pause');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
});
audio.addEventListener('pause', () => {
  playerEl.classList.remove('playing');
  $('#btn-play').setAttribute('aria-label', 'Abspielen');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  player.save();
});
audio.addEventListener('loadedmetadata', () => player.updatePosition());
audio.addEventListener('ended', () => player.next());
audio.addEventListener('error', () => {
  // Defekte Datei überspringen statt hängen zu bleiben
  if (player.current) setTimeout(() => player.next(), 500);
});

if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const handlers = {
    play: () => audio.play(),
    pause: () => audio.pause(),
    previoustrack: () => player.prev(),
    nexttrack: () => player.next(),
    seekbackward: (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); },
    seekforward: (d) => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 10)); },
    seekto: (d) => { if (d.fastSeek && audio.fastSeek) audio.fastSeek(d.seekTime); else audio.currentTime = d.seekTime; player.updatePosition(); },
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { ms.setActionHandler(action, fn); } catch { /* nicht unterstützt */ }
  }
}

// ---------- Ansichten ----------
function trackRows(tracks, { showArtist = true, numbers = true, thumbs = false } = {}) {
  return `<ul class="list">${tracks.map((t, i) => `
    <li><button class="row${player.current?.id === t.id ? ' current' : ''}" data-play-index="${i}" data-track-id="${t.id}">
      ${thumbs ? art(t.albumId, t.hasCover, t.album, 'thumb art') : `<span class="no">${numbers ? (t.trackNo ?? i + 1) : ''}</span>`}
      <span class="main"><div>${esc(t.title)}</div>${showArtist ? `<div class="sub">${esc(t.artist)}${thumbs ? ` · ${esc(t.album)}` : ''}</div>` : ''}</span>
      <span class="dur">${t.duration ? fmtTime(t.duration) : ''}</span>
    </button></li>`).join('')}</ul>`;
}

function bindTrackRows(tracks) {
  view.querySelectorAll('[data-play-index]').forEach((el) => {
    el.addEventListener('click', () => player.play(tracks, Number(el.dataset.playIndex)));
  });
}

const albumCards = (albums) => `<div class="grid">${albums.map((a) => `
  <a class="card" href="#/album/${a.id}">
    ${art(a.id, a.hasCover, a.title)}
    <div class="t1">${esc(a.title)}</div>
    <div class="t2">${esc(a.artist)}${a.year ? ` · ${a.year}` : ''}</div>
  </a>`).join('')}</div>`;

const genreTiles = (genres) => `<div class="tiles">${genres.map((g) => `
  <a class="tile" href="#/genre/${enc(g.name)}" style="${hueBg(g.name)}">
    <b>${esc(g.name)}</b><span>${g.albumCount} Alben · ${g.trackCount} Titel</span>
  </a>`).join('')}</div>`;

function emptyLibrary(stats) {
  const running = stats.scan?.running;
  return `<div class="empty">
    <h1>${running ? 'Bibliothek wird eingelesen …' : 'Noch keine Musik gefunden'}</h1>
    <p>${running ? `${stats.scan.scanned} Dateien geprüft.` : 'Setze <code>MUSIC_DIR</code> in der Compose-Datei auf deinen Musikordner und starte den Container neu.'}</p>
    <button class="btn primary" data-action="scan">Jetzt neu einlesen</button>
  </div>`;
}

function bindActions() {
  view.querySelectorAll('[data-action="scan"]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    b.textContent = 'Wird eingelesen …';
    await api('/scan', { method: 'POST' });
    const poll = setInterval(async () => {
      const s = await api('/scan');
      if (!s.running) { clearInterval(poll); route(); }
    }, 1500);
  }));
}

const views = {
  async home() {
    const [stats, genres] = await Promise.all([api('/stats'), api('/genres')]);
    if (!stats.tracks) return emptyLibrary(stats);
    return `
      <h1>Hallo!</h1>
      <p class="muted">${stats.tracks} Titel · ${stats.albums} Alben · ${stats.artists} Künstler · ${stats.genres} Genres</p>
      <div class="actions">
        <button class="btn primary" data-radio="">Alles zufällig (Endlos-Mix)</button>
        <button class="btn" data-action="scan">Neu einlesen</button>
      </div>
      <h2>Genre-Sender</h2>
      ${genreTiles(genres)}`;
  },

  async genres() {
    const genres = await api('/genres');
    return `<h1>Genres</h1>${genres.length ? genreTiles(genres) : '<p class="empty">Keine Genres.</p>'}`;
  },

  async genre(name) {
    const [artists, albums] = await Promise.all([
      api(`/artists?genre=${enc(name)}`), api(`/albums?genre=${enc(name)}`),
    ]);
    return `
      <h1>${esc(name)}</h1>
      <div class="actions"><button class="btn primary" data-radio="${esc(name)}">${esc(name)}-Sender starten</button></div>
      <h2>Künstler</h2>
      <div class="chips">${artists.map((a) => `<a class="chip" href="#/artist/${enc(a.name)}">${esc(a.name)}</a>`).join('')}</div>
      <h2>Alben</h2>${albumCards(albums)}`;
  },

  async artists() {
    const artists = await api('/artists');
    return `<h1>Künstler</h1><ul class="list">${artists.map((a) => `
      <li><a class="row" href="#/artist/${enc(a.name)}">
        ${art(a.coverAlbumId, !!a.coverAlbumId, a.name, 'thumb art')}
        <span class="main"><div>${esc(a.name)}</div><div class="sub">${a.albumCount} Alben · ${a.trackCount} Titel</div></span>
      </a></li>`).join('')}</ul>`;
  },

  async artist(name) {
    const albums = await api(`/albums?artist=${enc(name)}`);
    return `
      <h1>${esc(name)}</h1>
      <div class="actions"><button class="btn primary" data-shuffle-artist="${esc(name)}">Zufällig abspielen</button></div>
      ${albumCards(albums)}`;
  },

  async albums() {
    const albums = await api('/albums');
    return `<h1>Alben</h1>${albums.length ? albumCards(albums) : '<p class="empty">Keine Alben.</p>'}`;
  },

  async album(id) {
    const a = await api(`/albums/${Number(id)}`);
    const total = a.tracks.reduce((s, t) => s + (t.duration || 0), 0);
    return {
      html: `
        <div class="album-head">
          ${art(a.id, a.hasCover, a.title)}
          <div class="meta">
            <h1>${esc(a.title)}</h1>
            <p class="muted"><a href="#/artist/${enc(a.artist)}">${esc(a.artist)}</a>${a.year ? ` · ${a.year}` : ''} · ${a.trackCount} Titel${total ? ` · ${fmtTime(total)}` : ''}</p>
          </div>
        </div>
        <div class="actions">
          <button class="btn primary" data-play-all>Abspielen</button>
          <button class="btn" data-shuffle-all>Zufällig</button>
          <button class="btn" data-enqueue-all>Anhängen</button>
        </div>
        ${trackRows(a.tracks, { showArtist: a.tracks.some((t) => t.artist !== a.artist) })}`,
      tracks: a.tracks,
    };
  },

  async search(q) {
    const r = await api(`/search?q=${enc(q)}`);
    if (!r.artists.length && !r.albums.length && !r.tracks.length) return `<p class="empty">Nichts gefunden für „${esc(q)}“.</p>`;
    return {
      html: `
        <h1>Suche: ${esc(q)}</h1>
        ${r.artists.length ? `<h2>Künstler</h2><div class="chips">${r.artists.map((a) => `<a class="chip" href="#/artist/${enc(a.name)}">${esc(a.name)}</a>`).join('')}</div>` : ''}
        ${r.albums.length ? `<h2>Alben</h2>${albumCards(r.albums)}` : ''}
        ${r.tracks.length ? `<h2>Titel</h2>${trackRows(r.tracks, { thumbs: true })}` : ''}`,
      tracks: r.tracks,
    };
  },

  async settings() {
    const [a, stats] = await Promise.all([api('/address'), api('/stats')]);
    const sourceText = {
      env: 'aus HOMERADIO_BASE_URL (Compose-Datei)',
      saved: 'hier gespeichert',
      proxy: 'vom Reverse-Proxy übernommen',
      request: 'automatisch aus der Adresse dieser Seite',
    }[a.source];
    return {
      html: `
        <h1>Einstellungen</h1>
        <h2>Adresse für andere Geräte</h2>
        <p class="muted">Playlists und später AirPlay brauchen eine Adresse, die andere Geräte im Netz erreichen, nie <code>localhost</code>.</p>
        <p>Aktuell: <b>${esc(a.baseUrl)}</b> <span class="muted">(${esc(sourceText)})</span></p>
        ${a.loopback ? `<p class="warn">Diese Adresse funktioniert nur auf dem Server selbst. Trage die Adresse des NAS ein, z. B. <code>http://192.168.1.10:8420</code>.</p>` : ''}
        ${a.fromEnv ? '<p class="muted">HOMERADIO_BASE_URL ist gesetzt und hat Vorrang vor dem Feld unten.</p>' : ''}
        <form class="field" id="address-form">
          <input type="text" id="address" inputmode="url" placeholder="http://192.168.1.10:8420" value="${esc(a.saved)}" aria-label="Adresse">
          <button class="btn primary" type="submit">Speichern</button>
        </form>
        <p id="address-msg" class="muted" role="status"></p>
        <h2>Playlist</h2>
        <p class="muted">Für VLC und andere Player: <a class="link" href="/playlist.m3u">${esc(a.baseUrl)}/playlist.m3u</a> (mit <code>?genre=Rock</code> oder <code>&amp;shuffle=1</code> filterbar).</p>
        <h2>Bibliothek</h2>
        <p class="muted">${stats.tracks} Titel · zuletzt eingelesen: ${stats.scan.lastRun ? new Date(stats.scan.lastRun).toLocaleString('de-DE') : 'noch nie'}</p>
        <button class="btn" data-action="scan">Jetzt neu einlesen</button>`,
      after() {
        $('#address-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const msg = $('#address-msg');
          try {
            const res = await fetch('/api/address', {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ baseUrl: $('#address').value }),
            });
            const body = await res.json();
            if (!res.ok) throw new Error(body.error);
            route();
          } catch (err) {
            msg.textContent = err.message;
          }
        });
      },
    };
  },

  async queue() {
    if (!player.queue.length) return '<p class="empty">Die Warteschlange ist leer.</p>';
    const upcoming = player.queue.slice(player.index);
    return {
      html: `<h1>Warteschlange</h1>
        ${player.radio ? `<p class="muted">Endlos-Mix: ${esc(player.radio.genre || 'Alle Genres')}</p>` : ''}
        ${trackRows(upcoming, { thumbs: true })}`,
      onPlay: (i) => player.load(player.index + i, true),
    };
  },
};

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function route() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [name, ...rest] = hash.split('/');
  const arg = rest.length ? decodeURIComponent(rest.join('/')) : undefined;
  const key = name || 'home';
  const fn = views[key] || views.home;

  const tab = { genre: 'genres', artist: 'artists', album: 'albums', search: '' }[key] ?? key;
  document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));

  try {
    const out = await fn(arg);
    const r = typeof out === 'string' ? { html: out } : out;
    view.innerHTML = r.html;
    if (r.onPlay) {
      view.querySelectorAll('[data-play-index]').forEach((el) => el.addEventListener('click', () => r.onPlay(Number(el.dataset.playIndex))));
    } else if (r.tracks) {
      bindTrackRows(r.tracks);
    }
    if (r.tracks) {
      $('[data-play-all]', view)?.addEventListener('click', () => player.play(r.tracks));
      $('[data-shuffle-all]', view)?.addEventListener('click', () => player.play(shuffle(r.tracks)));
      $('[data-enqueue-all]', view)?.addEventListener('click', () => player.enqueue(r.tracks));
    }
    view.querySelectorAll('[data-radio]').forEach((b) => b.addEventListener('click', async () => {
      const genre = b.dataset.radio || null;
      const tracks = await api(`/tracks?${genre ? `genre=${enc(genre)}&` : ''}shuffle=1&limit=50`);
      player.play(tracks, 0, { radio: { genre } });
    }));
    view.querySelectorAll('[data-shuffle-artist]').forEach((b) => b.addEventListener('click', async () => {
      player.play(await api(`/tracks?artist=${enc(b.dataset.shuffleArtist)}&shuffle=1&limit=500`));
    }));
    bindActions();
    r.after?.();
  } catch (e) {
    view.innerHTML = `<div class="empty"><h1>Server nicht erreichbar</h1><p>${esc(e.message)}</p></div>`;
  }
}

// ---------- Suche ----------
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(() => {
    if (q.length >= 2) location.hash = `#/search/${enc(q)}`;
  }, 300);
});
$('#search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#search').value.trim();
  if (q) location.hash = `#/search/${enc(q)}`;
});

window.addEventListener('hashchange', () => { route(); window.scrollTo(0, 0); });
player.restore();
route();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
