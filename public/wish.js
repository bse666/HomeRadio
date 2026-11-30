// Guest request page (/wish): only uses /api/guest/* and covers, so it works with a DJ PIN set.
import { initI18n, t, tText } from './i18n.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;
const GUEST_KEY = 'homeradio.guest';
const artistName = (a) => (a === 'Unknown Artist' ? tText('unknown.artist') : a);

const cover = (tr, cls) => (tr.hasCover
  ? `<img class="${cls} art" src="/api/albums/${tr.albumId}/cover" alt="" loading="lazy">`
  : `<div class="${cls} art ph" style="background:#2a2f3a" aria-hidden="true">♪</div>`);

async function getJson(url, opts) {
  const res = await fetch(url, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || res.statusText), { status: res.status });
  return body;
}

let enabled = null;

function renderNow(s) {
  const cur = s.current;
  $('#now').innerHTML = `
    ${cur ? `<h2>${t('wish.nowPlaying')}</h2><div class="party-now">${cover(cur, 'party-cover')}
      <div><div class="party-title">${esc(cur.title)}</div><div class="party-artist">${esc(artistName(cur.artist))}</div>
      ${cur.requestedBy ? `<span class="badge wish">${t('source.wish', { name: cur.requestedBy })}</span>` : ''}</div></div>` : ''}
    ${s.upcoming.length ? `<h2>${t('party.next')}</h2><ol class="party-next">${s.upcoming.map((i) => `<li><b>${esc(i.title)}</b> · ${esc(artistName(i.artist))}${i.requestedBy ? ` <span class="badge wish">${t('source.wish', { name: i.requestedBy })}</span>` : ''}</li>`).join('')}</ol>` : ''}`;
}

function renderForm(on) {
  const box = $('#wish-box');
  if (!on) {
    box.innerHTML = `<h2>${t('party.wishTitle')}</h2><p class="muted">${t('party.off')}</p>`;
    return;
  }
  box.innerHTML = `
    <h2>${t('party.wishTitle')}</h2>
    <input type="text" id="guest" placeholder="${esc(tText('party.name'))}" aria-label="${esc(tText('party.name'))}" value="${esc(localStorage.getItem(GUEST_KEY) || '')}" maxlength="40" autocomplete="nickname">
    <input type="search" id="wish-q" placeholder="${esc(tText('party.searchHint'))}" aria-label="${esc(tText('party.searchHint'))}">
    <p id="wish-msg" role="status"></p>
    <ul class="list" id="wish-results"></ul>`;
  let timer;
  $('#wish-q').addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => search(e.target.value.trim()), 250);
  });
}

async function search(q) {
  const box = $('#wish-results');
  if (q.length < 2) { box.innerHTML = ''; return; }
  const tracks = await getJson(`/api/guest/search?q=${enc(q)}`);
  box.innerHTML = tracks.map((tr) => `
    <li class="track"><span class="row static">${cover(tr, 'thumb')}
      <span class="main"><div>${esc(tr.title)}</div><div class="sub">${esc(artistName(tr.artist))}</div></span></span>
      <span class="row-actions"><button class="btn primary" data-wish="${tr.id}">${t('track.wish')}</button></span></li>`).join('');
  box.querySelectorAll('[data-wish]').forEach((b) => b.addEventListener('click', () => wish(b)));
}

async function wish(button) {
  const guest = $('#guest').value.trim();
  localStorage.setItem(GUEST_KEY, guest);
  const msg = $('#wish-msg');
  try {
    const res = await getJson('/api/guest/wish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackId: Number(button.dataset.wish), guest }),
    });
    msg.className = 'ok';
    msg.textContent = tText(res.pending ? 'party.sentPending' : 'party.sent');
    button.disabled = true;
    refresh();
  } catch (err) {
    msg.className = 'warn';
    msg.textContent = [403, 409, 429].includes(err.status) ? tText(`party.error.${err.status}`) : err.message;
  }
}

async function refresh() {
  try {
    const s = await getJson('/api/guest/state');
    renderNow(s);
    if (s.party.enabled !== enabled) {
      enabled = s.party.enabled;
      renderForm(enabled);
    }
  } catch { /* server briefly away: try again on the next tick */ }
}

await initI18n();
document.title = `${tText('wish.pageTitle')} – HomeRadio`;
await refresh();
setInterval(refresh, 10_000);
