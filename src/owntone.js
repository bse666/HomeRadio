// Small client for the OwnTone JSON API (https://owntone.github.io/owntone-server/json-api/).
// OwnTone does the AirPlay 2 part (HomePods); HomeRadio only tells it which speakers to use and
// hands it one endless stream URL. Nobody has to open OwnTone's own web page.

export class OwnToneError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

export class OwnTone {
  constructor(baseUrl, { fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 5000 } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get configured() { return !!this.baseUrl; }

  async #call(method, path, body) {
    if (!this.configured) throw new OwnToneError('AirPlay is not set up (HOMERADIO_OWNTONE_URL)', 503);
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // fetch only says "fetch failed"; the cause tells refused connection, unknown host or timeout apart
      const why = e.cause?.code ?? e.cause?.message ?? e.message;
      throw new OwnToneError(`OwnTone not reachable at ${this.baseUrl}: ${why}`);
    }
    if (!res.ok) throw new OwnToneError(`OwnTone answered ${res.status}`);
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  /** AirPlay speakers OwnTone found on the network (other output types are left out). */
  async outputs() {
    const r = await this.#call('GET', '/api/outputs');
    return (r?.outputs ?? []).filter((o) => /airplay/i.test(o.type)).map((o) => ({
      id: String(o.id),
      name: o.name,
      selected: !!o.selected,
      volume: Number(o.volume) || 0,
      // the speaker wants a PIN shown on its screen or a password before it can be used
      needsPin: !!(o.needs_auth_key || o.requires_auth),
      hasPassword: !!o.has_password,
    }));
  }

  /** Changes one speaker: { selected, volume (0-100), pin }. */
  setOutput(id, { selected, volume, pin } = {}) {
    const body = {};
    if (selected !== undefined) body.selected = !!selected;
    if (volume !== undefined) body.volume = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
    if (pin !== undefined) body.pin = String(pin).replace(/\D/g, '').slice(0, 8);
    return this.#call('PUT', `/api/outputs/${encodeURIComponent(id)}`, body);
  }

  /** Replaces OwnTone's queue with the stream and starts it. */
  playUrl(url) {
    const q = new URLSearchParams({ uris: url, clear: 'true', playback: 'start' });
    return this.#call('POST', `/api/queue/items/add?${q}`);
  }

  async stop() {
    await this.#call('PUT', '/api/player/stop');
    await this.#call('PUT', '/api/queue/clear');
  }

  /** OwnTone's own settings; used as a cheap "is it up" check that also gives the version. */
  async info() {
    const c = await this.#call('GET', '/api/config');
    return { version: c?.version ?? null };
  }

  player() {
    return this.#call('GET', '/api/player');
  }
}
