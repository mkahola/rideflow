// Group ride: riders who join the same group name see each other on the map.
// Each rider shows as a light blue circle with the nickname at 10 o'clock,
// joined by a black line. Positions travel over a WebSocket to the Worker's
// GroupRoom (worker/ors-proxy.js): on connecting the server pushes every
// rider of the group, after that every update.
import {
  GROUP_KEY,
  GROUP_SEND_MS,
  GROUP_STALE_SHOW_MS,
  RIDER_KEY,
} from "./config.js";
import { esc } from "./dom.js";

// Letters and digits of any alphabet (ä, ö, å, é, ...) and hyphens, 3-32
// characters, in canonical form (NFC, lower case).
export const GROUP_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}-]{2,31}$/u;

// "Sunday Ride" -> "sunday-ride"; "" when it cannot be a valid group name.
export function cleanGroupId(s) {
  const id = String(s ?? "")
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}\p{M}-]/gu, "")
    .replace(/^[-\p{M}]+/u, "");
  const cut = Array.from(id).slice(0, 32).join("");
  return GROUP_ID_RE.test(cut) ? cut : "";
}
export function cleanNickname(s) {
  const nick = String(s ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f<>&"']/g, "")
    .trim();
  return Array.from(nick).slice(0, 20).join("");
}
// Circle at the anchor, black line to 10 o'clock, nickname at its end.
export function riderPinHtml(nick) {
  return `<span class="gr-line"></span><span class="gr-dot"></span><span class="gr-name">${esc(nick)}</span>`;
}
export function groupSocketUrl(base, group, rider, nick) {
  return `${String(base).replace(/^http/, "ws")}/group/${encodeURIComponent(group)}/ws?rider=${encodeURIComponent(rider)}&nick=${encodeURIComponent(nick)}`;
}

function riderId() {
  try {
    const saved = localStorage.getItem(RIDER_KEY);
    if (saved) return saved;
  } catch {}
  const id =
    globalThis.crypto?.randomUUID?.() ??
    `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    localStorage.setItem(RIDER_KEY, id);
  } catch {}
  return id;
}

// map: Leaflet map, view3d: the 3D view (setRiders), workerUrl: the Worker,
// onStatus(text): shows the connection state in the menu.
export function createGroupRide({
  map,
  view3d,
  workerUrl,
  onStatus = () => {},
  onAudio = () => {}, // a binary voice frame from the server
  WS = globalThis.WebSocket,
  now = () => Date.now(),
}) {
  const me = riderId();
  const riders = new Map(); // id -> { rider, nick, lat, lon, ts }
  const markers = new Map();
  let ws = null,
    group = "",
    nick = "",
    joined = false,
    retry = 0,
    retryTimer = null,
    lastSent = 0,
    lastPos = null,
    voiceOn = false,
    talking = new Set(); // rider ids that are talking

  const status = () => {
    if (!joined) return onStatus("");
    if (ws?.readyState === 1)
      return onStatus(
        `Connected to ${group} · ${riders.size} other rider${riders.size === 1 ? "" : "s"}`,
      );
    onStatus(retry ? "Offline, retrying…" : "Connecting…");
  };

  function render() {
    const shown = [...riders.values()].filter(
      (r) => now() - r.ts < GROUP_STALE_SHOW_MS,
    );
    const ids = new Set(shown.map((r) => r.rider));
    for (const [id, m] of markers)
      if (!ids.has(id)) {
        map.removeLayer(m);
        markers.delete(id);
      }
    for (const r of shown) {
      const stale = now() - r.ts > 2 * 60 * 1000,
        html = riderPinHtml(r.nick);
      let m = markers.get(r.rider);
      if (!m) {
        m = L.marker([r.lat, r.lon], {
          icon: L.divIcon({
            className: "group-pin",
            html,
            iconSize: [18, 18],
            iconAnchor: [9, 9],
          }),
          zIndexOffset: 300,
          keyboard: false,
          interactive: false,
        }).addTo(map);
        markers.set(r.rider, m);
      } else m.setLatLng([r.lat, r.lon]);
      m.getElement?.()?.classList.toggle("stale", stale);
      m.getElement?.()?.classList.toggle("talking", talking.has(r.rider));
    }
    view3d?.setRiders(
      shown.map((r) => ({
        id: r.rider,
        lat: r.lat,
        lon: r.lon,
        html: riderPinHtml(r.nick),
        stale: now() - r.ts > 2 * 60 * 1000,
        talking: talking.has(r.rider),
      })),
    );
    status();
  }

  function onMessage(ev) {
    if (typeof ev.data !== "string") return onAudio(ev.data); // a voice frame
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.t === "snapshot") {
      riders.clear();
      for (const r of msg.riders || [])
        if (r.rider !== me) riders.set(r.rider, r);
    } else if (msg.t === "pos" && msg.rider !== me) riders.set(msg.rider, msg);
    else if (msg.t === "left") riders.delete(msg.rider);
    else return;
    render();
  }

  function connect() {
    clearTimeout(retryTimer);
    if (!joined || !WS) return;
    try {
      ws?.close();
    } catch {}
    ws = new WS(groupSocketUrl(workerUrl, group, me, nick));
    ws.binaryType = "arraybuffer";
    const mine = ws;
    ws.onopen = () => {
      retry = 0;
      lastSent = 0;
      if (voiceOn) sendJson({ t: "voice", on: true });
      status();
      if (lastPos) share(lastPos[0], lastPos[1]);
    };
    ws.onmessage = onMessage;
    ws.onclose = ws.onerror = () => {
      if (ws !== mine || !joined) return;
      retry = Math.min(retry + 1, 6);
      retryTimer = setTimeout(connect, Math.min(30000, 1000 * 2 ** retry));
      status();
    };
    status();
  }

  function save() {
    try {
      localStorage.setItem(GROUP_KEY, JSON.stringify({ group, nick, joined }));
    } catch {}
  }

  // Returns an error text, or "" when joining went ahead.
  function join(rawGroup, rawNick) {
    const g = cleanGroupId(rawGroup),
      n = cleanNickname(rawNick);
    if (!g) return "Group name: 3-32 letters, digits or dashes.";
    if (!n) return "Choose a nickname.";
    leave(false);
    group = g;
    nick = n;
    joined = true;
    retry = 0;
    save();
    connect();
    return "";
  }
  function leave(persist = true) {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify({ t: "bye" }));
      } catch {}
    }
    joined = false;
    clearTimeout(retryTimer);
    const old = ws;
    ws = null;
    try {
      old?.close();
    } catch {}
    riders.clear();
    render();
    if (persist) save();
  }

  function sendJson(msg) {
    try {
      if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
    } catch {}
  }
  // The intercom is on for this rider: the server then sends the other riders'
  // voices here and accepts this rider's.
  function setVoice(on) {
    voiceOn = Boolean(on);
    sendJson({ t: "voice", on: voiceOn });
  }
  // A binary message (a voice frame) to the group; false when not connected.
  function sendBinary(bytes) {
    if (!joined || ws?.readyState !== 1) return false;
    try {
      ws.send(bytes);
      return true;
    } catch {
      return false;
    }
  }
  // Which riders are talking (by the start of their rider id): shown as a ring.
  function setTalking(tag, on) {
    const ids = [...riders.keys()].filter((id) => id.startsWith(tag));
    for (const id of ids) on ? talking.add(id) : talking.delete(id);
    if (ids.length) render();
  }
  // Called with every GPS fix; sends at most one position per GROUP_SEND_MS.
  function share(lat, lon) {
    lastPos = [lat, lon];
    if (!joined || ws?.readyState !== 1 || now() - lastSent < GROUP_SEND_MS)
      return;
    lastSent = now();
    try {
      ws.send(JSON.stringify({ t: "pos", lat, lon }));
    } catch {}
  }

  // What was typed in the menu is kept as soon as it is typed, joined or not,
  // so the fields are filled in again when the app is opened next time.
  function saveDraft(rawGroup, rawNick) {
    try {
      localStorage.setItem(
        GROUP_KEY,
        JSON.stringify({
          group: String(rawGroup ?? "").slice(0, 32),
          nick: String(rawNick ?? "").slice(0, 20),
          joined,
        }),
      );
    } catch {}
  }
  // The saved group, if the rider was in one when the app was closed.
  function saved() {
    try {
      return JSON.parse(localStorage.getItem(GROUP_KEY) || "null") || null;
    } catch {
      return null;
    }
  }
  // The page is being closed: tell the server right away, so the others stop
  // seeing this rider (the server also drops riders whose connection is gone).
  function bye() {
    try {
      if (joined && ws?.readyState === 1) ws.send(JSON.stringify({ t: "bye" }));
    } catch {}
  }
  // Back from the background: phones drop sockets, so reconnect if needed.
  function wake() {
    if (joined && ws?.readyState !== 1 && ws?.readyState !== 0) connect();
    else render();
  }
  // Riders that went quiet fade out and finally disappear.
  setInterval(() => joined && render(), 20000).unref?.();

  return {
    join,
    leave,
    share,
    saved,
    saveDraft,
    wake,
    bye,
    setVoice,
    sendBinary,
    setTalking,
    riders,
    get joined() {
      return joined;
    },
    // The group's name as the server knows it; the intercom key is made from it.
    get name() {
      return group;
    },
  };
}
