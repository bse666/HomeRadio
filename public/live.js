// Live queue updates without starving the browser's connection pool.
//
// Browsers allow only ~6 HTTP/1.1 connections per host. Every open event stream holds one
// for good, so a few HomeRadio tabs used to block audio range requests and API calls on the
// playing tab: the music stopped as soon as the page fetched anything. Hidden tabs therefore
// close their stream and, only if they play the audio, poll now and then instead.

export function createLiveConnection({
  url = '/api/events',
  pollUrl = '/api/queue',
  onState,
  onOpen = () => {},
  shouldPoll = () => false,
  events = {},              // more named events: { name: handler(data) }
  keepOpen = () => false,   // a hidden tab keeps its stream while this is true (it plays a channel)
  pollMs = 15_000,
  doc = globalThis.document,
  EventSourceImpl = globalThis.EventSource,
  fetchImpl = (...args) => globalThis.fetch(...args),
  setIntervalImpl = (...args) => globalThis.setInterval(...args),
  clearIntervalImpl = (...args) => globalThis.clearInterval(...args),
}) {
  let es = null;
  let timer = null;

  const open = () => {
    if (es) return;
    es = new EventSourceImpl(url);
    es.addEventListener('open', () => onOpen());
    es.addEventListener('queue', (e) => onState(JSON.parse(e.data), 'event'));
    for (const [name, fn] of Object.entries(events)) es.addEventListener(name, (e) => fn(JSON.parse(e.data)));
  };
  const close = () => {
    es?.close();
    es = null;
  };
  const poll = async () => {
    if (!shouldPoll()) return;
    try {
      onState(await (await fetchImpl(pollUrl)).json(), 'poll');
    } catch { /* offline for a moment */ }
  };
  const update = () => {
    if (doc.visibilityState === 'hidden' && !keepOpen()) {
      close();
      timer ??= setIntervalImpl(poll, pollMs);
    } else {
      if (timer != null) { clearIntervalImpl(timer); timer = null; }
      open();
    }
  };

  doc.addEventListener('visibilitychange', update);
  update();
  return {
    get connected() { return !!es; },
    get polling() { return timer != null; },
    stop() {
      doc.removeEventListener('visibilitychange', update);
      close();
      if (timer != null) clearIntervalImpl(timer);
      timer = null;
    },
  };
}
