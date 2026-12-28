// A polite client for the public Overpass servers, for the monthly build that
// asks for ~1100 cells one after another. What it does about being too fast:
//  - it keeps a gap between requests (default 3 s) and widens it whenever a
//    server says "slow down", narrowing it again slowly while things go well;
//  - 429 / 503 (and network errors) put that server on a cooldown (its
//    Retry-After, else 30 s doubling up to 5 min) and the request is made again
//    on another server or after the cooldown, never as a smaller question;
//  - only an answer that says the question itself is too big (a runtime /
//    memory / timeout remark) is reported as `tooBig`, so the caller can ask
//    for a smaller area instead. An HTTP 504 is an overloaded server, not a
//    big question: it gets the same cooldown as a 429;
//  - a question is given up after maxWaitMs (default 10 min) so that a server
//    that is down costs minutes, not hours.
// "fetch failed" says nothing: add what undici says caused it
const why = (err) =>
  [err.message, err.cause?.code, err.cause?.message]
    .filter(Boolean)
    .filter((x, i, a) => a.indexOf(x) === i)
    .join(" / ");
const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(res, now) {
  const value = res.headers?.get?.("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now()) : null;
}

export function createOverpassClient({
  endpoints,
  fetchImpl = fetch,
  gapMs = 3000, // least time between two requests
  maxGapMs = 60000,
  maxAttempts = 12, // per question, over all servers
  maxWaitMs = 10 * 60 * 1000, // per question
  requestTimeoutMs = 240000, // one request; the servers' own limit is 180 s
  sleep = sleepFor,
  now = Date.now,
  log = () => {},
  userAgent = "rideflow-road-data/1.0 (+https://github.com/mkahola/rideflow)",
}) {
  const state = endpoints.map((url) => ({
    url,
    host: new URL(url).host,
    until: 0, // cooldown: not before this time
    strikes: 0, // 429s in a row
  }));
  let gap = gapMs,
    lastEnd = 0,
    lastUsed = -1;

  function slowDown(server, res) {
    server.strikes++;
    const wait =
      (res && retryAfterMs(res, now)) ??
      Math.min(300000, 30000 * 2 ** (server.strikes - 1));
    server.until = now() + wait;
    gap = Math.min(maxGapMs, gap * 2);
    log(
      `${server.host} busy: cooling down ${Math.round(wait / 1000)} s, gap now ${Math.round(gap / 1000)} s`,
    );
  }

  async function ask(query) {
    let last = "",
      tooBig = 0;
    const lastBy = new Map(); // each server's last complaint
    const started = now();
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt && now() - started > maxWaitMs) break;
      // the server that is free soonest, the one after the last used on a tie
      const order = state
        .map((s, i) => ({
          s,
          i,
          k: (i - lastUsed - 1 + state.length) % state.length,
        }))
        .sort((a, b) => a.s.until - b.s.until || a.k - b.k);
      const server = order[0].s;
      lastUsed = order[0].i;
      const wait = Math.max(server.until - now(), lastEnd + gap - now());
      if (wait > 0) await sleep(wait);
      let res;
      try {
        res = await fetchImpl(server.url, {
          signal: AbortSignal.timeout(requestTimeoutMs),
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": userAgent,
            Accept: "application/json",
          },
          body: `data=${encodeURIComponent(query)}`,
        });
      } catch (err) {
        lastEnd = now();
        last = `${server.host}: ${why(err)}`;
        lastBy.set(server.host, last);
        slowDown(server, null); // no connection: treat the server as busy
        continue;
      }
      lastEnd = now();
      if ([429, 502, 503, 504].includes(res.status)) {
        last = `${server.host}: HTTP ${res.status}`;
        lastBy.set(server.host, `${server.host}: HTTP ${res.status}`);
        slowDown(server, res);
        continue;
      }
      if (!res.ok) {
        last = `${server.host}: HTTP ${res.status}`;
        lastBy.set(server.host, `${server.host}: HTTP ${res.status}`);
        throw Object.assign(Error(last), { fatal: true });
      }
      let data;
      try {
        data = JSON.parse(await res.text());
      } catch (err) {
        last = `${server.host}: ${err.message}`;
        lastBy.set(server.host, `${server.host}: ${err.message}`);
        slowDown(server, null);
        continue;
      }
      if (data.remark && !(data.elements || []).length) {
        last = `${server.host}: ${String(data.remark).slice(0, 80)}`;
        lastBy.set(
          server.host,
          `${server.host}: ${String(data.remark).slice(0, 80)}`,
        );
        if (
          /runtime error|timed out|out of memory|too (much|many)/i.test(
            data.remark,
          )
        ) {
          if (++tooBig >= 2) break;
          continue;
        }
        slowDown(server, null);
        continue;
      }
      server.strikes = 0;
      gap = Math.max(gapMs, gap * 0.9); // things go well: speed up again
      return data;
    }
    const all = [...lastBy.values()].join("; ");
    throw Object.assign(Error(all || last || "no answer"), {
      tooBig: tooBig >= 2,
    });
  }

  return { ask, gap: () => gap };
}
