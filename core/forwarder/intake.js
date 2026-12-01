// Live ride intake from EaseCab: SSE stream + catch-up on every (re)connect.
//
// API (EaseCab packages/api/src/features/forwarderFeed):
//   GET /api/v1/internal/forwarder/rides/stream  → `event: ride` / `data: <item>`, `: ping` every 25s
//   GET /api/v1/internal/forwarder/rides?after=&limit=  → { data: { items, nextCursor } }, last 10 min
// The cursor is opaque and live items carry none, so the cursor we hold is the last catch-up's
// nextCursor. The first catch-up has none (whole 10-min window), which is why rides received
// before this process started are dropped: a restart begins from "now", no backlog.
// Node's built-in fetch, no new dependency.

const BASE = '/api/v1/internal/forwarder';
const MAX_AGE_MS = 5 * 60e3;          // same age gate as the old bots
const SEEN_CAP = 2000;
const AUTH_BACKOFF_MS = 10 * 60e3;     // 20 bad tokens/IP/hour → 429 lockout; don't hammer

export function createIntake({
  url, token, fetch = globalThis.fetch, log, onRide,
  now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  limit = 200, watchdogMs = 60e3,
}) {
  const headers = { 'x-forwarder-token': token, accept: 'text/event-stream' };
  const seen = new Set();
  let cursor = null;
  let stopped = false;
  let controller = null;
  let connected = false;
  const since = now();

  function emit(ride) {
    if (!ride?.id || seen.has(ride.id)) return;
    seen.add(ride.id);
    if (seen.size > SEEN_CAP) seen.delete(seen.values().next().value);
    const at = Date.parse(ride.receivedAt);
    if (at < since || now() - at > MAX_AGE_MS) return;   // NaN passes both: keep the ride
    try { onRide(ride); } catch (err) { log.error(`[fwd] onRide threw: ${err.message}`); }
  }

  async function catchUp() {
    for (let page = 0; page < 50 && !stopped; page++) {
      const q = new URLSearchParams({ limit: String(limit) });
      if (cursor) q.set('after', cursor);
      const res = await fetch(`${url}${BASE}/rides?${q}`, { headers, signal: controller.signal });
      if (!res.ok) throw Object.assign(new Error(`catch-up HTTP ${res.status}`), { status: res.status });
      const { items = [], nextCursor } = (await res.json()).data || {};
      items.forEach(emit);
      cursor = nextCursor || cursor;
      if (items.length < limit) return;
    }
  }

  async function readStream(body) {
    const dec = new TextDecoder();
    let buf = '';
    let dog;
    const pet = () => { clearTimeout(dog); dog = setTimeout(() => controller.abort(), watchdogMs); };
    pet();
    try {
      for await (const chunk of body) {
        pet();
        buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.search(/\r?\n\r?\n/)) !== -1) {
          const block = buf.slice(0, i);
          buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
          let event = 'message';
          const data = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (event !== 'ride' || !data.length) continue;
          try { emit(JSON.parse(data.join('\n'))); } catch { log.warn('[fwd] bad ride event skipped'); }
        }
      }
    } finally { clearTimeout(dog); }
  }

  async function start() {
    let backoff = 1000;
    while (!stopped) {
      controller = new AbortController();
      let wait = backoff;
      try {
        const res = await fetch(`${url}${BASE}/rides/stream`, { headers, signal: controller.signal });
        if (!res.ok) throw Object.assign(new Error(`stream HTTP ${res.status}`), { status: res.status });
        connected = true;
        backoff = 1000;
        log.info('🔌 [fwd] ride stream connected');
        // Catch-up AFTER the stream is open, alongside it: a ride published between the two
        // would otherwise fall in the gap. The id dedup absorbs the overlap. A failed
        // catch-up only costs the gap rides, never the live stream.
        await Promise.all([
          catchUp().catch((err) => log.warn(`[fwd] catch-up failed: ${err.message}`)),
          readStream(res.body),
        ]);
        log.warn('[fwd] ride stream ended — reconnecting');
      } catch (err) {
        if (stopped) break;
        if (err.status === 401 || err.status === 429) wait = AUTH_BACKOFF_MS;
        log.warn(`[fwd] ride stream: ${err.message} — retry in ${Math.round(wait / 1000)}s`);
      }
      connected = false;
      if (stopped) break;
      await sleep(wait);
      backoff = Math.min(backoff * 2, 30e3);
    }
  }

  function stop() { stopped = true; controller?.abort(); }

  return { start, stop, status: () => ({ connected, cursor: !!cursor, seen: seen.size }) };
}
