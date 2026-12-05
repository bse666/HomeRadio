// Minimal i18n: one JSON file per language in /locales, English as fallback.
// Values may contain {placeholders}; values are trusted HTML from our own locale files,
// placeholders are escaped unless passed through raw().

export const LANGUAGES = { de: 'Deutsch', en: 'English' };
const STORAGE_KEY = 'homeradio.lang';
const FALLBACK = 'en';

let strings = {};
let fallback = {};
export let lang = FALLBACK;

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const raw = (html) => ({ __raw: String(html) });

async function load(code) {
  const res = await fetch(`/locales/${code}.json`);
  if (!res.ok) throw new Error(`locale ${code} missing`);
  return res.json();
}

/** Picks the language: saved choice, then the server default (HOMERADIO_LANGUAGE), then German. */
export async function initI18n() {
  let code = localStorage.getItem(STORAGE_KEY);
  if (!code) {
    try {
      code = (await (await fetch('/api/config')).json()).language;
    } catch { /* offline: use default */ }
  }
  if (!LANGUAGES[code]) code = 'de';
  [strings, fallback] = await Promise.all([load(code), code === FALLBACK ? null : load(FALLBACK).catch(() => ({}))]);
  fallback ||= strings;
  lang = code;
  document.documentElement.lang = code;
  applyI18n(document);
}

export function setLanguage(code) {
  localStorage.setItem(STORAGE_KEY, code);
  location.reload();
}

/** Translates key; vars are HTML-escaped unless wrapped in raw(). */
export function t(key, vars = {}) {
  const s = strings[key] ?? fallback[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k) => {
    if (!(k in vars)) return m;
    const v = vars[k];
    return v && typeof v === 'object' && '__raw' in v ? v.__raw : escapeHtml(v);
  });
}

/** Plain-text variant for textContent, aria labels and the Media Session. */
export function tText(key, vars = {}) {
  const el = document.createElement('div');
  el.innerHTML = t(key, vars);
  return el.textContent;
}

/** Fills elements marked with data-i18n, data-i18n-placeholder and data-i18n-aria. */
export function applyI18n(root) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = tText(el.dataset.i18n); });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = tText(el.dataset.i18nPlaceholder); });
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', tText(el.dataset.i18nAria)); });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = tText(el.dataset.i18nTitle); });
}
