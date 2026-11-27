const MAX_ROOM_PEERS = 12;
const MAX_FRAME_LENGTH = 8 * 1024;
const MAX_FEED_LENGTH = 500;
const MAX_FEEDS_PER_WINDOW = 8;
const FEED_WINDOW_MS = 5 * 60_000;
const MAX_MESSAGES_PER_MINUTE = 60;
const MIN_FEED_INTERVAL_MS = 900;
const MAX_SCHOOLS = 24;
const MIN_SCHOOL_LIFETIME_MS = 30 * 60_000;
const MAX_SCHOOL_LIFETIME_MS = 48 * 60 * 60_000;
const FOUNDER_ID = "yu-lake-founder";
const ROOM_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;
const PEER_PATTERN = /^[A-Za-z0-9_-]{8,80}$/;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*"
    }
  });
}

function isValidPeerId(value) {
  return typeof value === "string" && PEER_PATTERN.test(value);
}

function isValidRoom(value) {
  return typeof value === "string" && ROOM_PATTERN.test(value);
}

function allowedRoomNames(env) {
  return String(env.ALLOWED_ROOMS ?? "global").split(",")
    .map((name) => name.trim()).filter(isValidRoom);
}

function hashText(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function createFounder(now = Date.now()) {
  return {
    id: FOUNDER_ID,
    species: "yu",
    count: 1,
    size: 1.12,
    bornAt: now,
    expiresAt: null,
    permanent: true
  };
}

function keepFounderAndNewestSchools(schools, now = Date.now()) {
  const founder = schools.find((school) => school.id === FOUNDER_ID) || createFounder(now);
  const newestSchools = schools
    .filter((school) => school.id !== FOUNDER_ID)
    .slice(-(MAX_SCHOOLS - 1));
  return [founder, ...newestSchools].sort((a, b) => a.bornAt - b.bornAt);
}

function sameSchool(a, b) {
  return a && typeof a === "object" && b && Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function schoolDelta(previous, current) {
  const previousById = new Map(previous.filter((school) => typeof school?.id === "string")
    .map((school) => [school.id, school]));
  const currentIds = new Set(current.map((school) => school.id));
  return {
    upserted: current.filter((school) => !sameSchool(previousById.get(school.id), school)),
    removed: [...previousById.keys()].filter((id) => !currentIds.has(id))
  };
}

export function createSchoolFromFeed(text, now = Date.now()) {
  const normalized = String(text).normalize("NFC").trim();
  const length = Array.from(normalized).length;
  if (length < 1 || length > MAX_FEED_LENGTH) throw new Error("入力は1〜500文字にしてください。");

  const hash = hashText(normalized);
  const count = 2 + ((hash >>> 5) % 5);
  const size = Number((0.72 + Math.min(0.55, length / 180) + ((hash >>> 11) % 15) / 100).toFixed(2));
  const lifetime = Math.round(MIN_SCHOOL_LIFETIME_MS
    + (MAX_SCHOOL_LIFETIME_MS - MIN_SCHOOL_LIFETIME_MS) * (length - 1) / (MAX_FEED_LENGTH - 1));

  return {
    id: crypto.randomUUID(),
    ancestorId: FOUNDER_ID,
    species: "yu",
    count,
    size,
    bornAt: now,
    expiresAt: now + lifetime
  };
}

function normalizeSchool(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || raw.id.length > 100) return null;
  const bornAt = Number(raw.bornAt);
  if (raw.id === FOUNDER_ID) {
    return createFounder(Number.isFinite(bornAt) ? bornAt : 0);
  }
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isFinite(bornAt) || !Number.isFinite(expiresAt) || expiresAt <= bornAt) return null;
  return {
    id: raw.id,
    ancestorId: FOUNDER_ID,
    species: "yu",
    count: Math.max(1, Math.min(8, Math.floor(Number(raw.count) || 1))),
    size: Math.max(0.55, Math.min(1.6, Number(raw.size) || 1)),
    bornAt,
    expiresAt
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "yu-lake", mode: "server-authoritative-aquarium" });
    }

    const match = url.pathname.match(/^\/ws\/([^/]+)$/);
    if (!match) return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    let roomName;
    try { roomName = decodeURIComponent(match[1]); }
    catch (_error) { return new Response("Invalid room", { status: 400 }); }
    if (!isValidRoom(roomName)) return new Response("Invalid room", { status: 400 });
    if (!allowedRoomNames(env).includes(roomName)) return new Response("Room not allowed", { status: 403 });

    const allowedOrigins = String(env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
    const requestOrigin = request.headers.get("Origin") || "";
    if (allowedOrigins.length > 0 && !allowedOrigins.includes(requestOrigin)) {
      return new Response("Origin not allowed", { status: 403 });
    }

    const peerId = url.searchParams.get("id");
    if (!isValidPeerId(peerId)) return new Response("A valid peer id is required", { status: 400 });

    const roomId = env.ROOMS.idFromName(roomName);
    return env.ROOMS.get(roomId).fetch(request);
  }
};

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    // Also enforce the deployment allowlist on sockets surviving a configuration change.
    this.allowed = allowedRoomNames(env).some((name) => ctx.id.equals(env.ROOMS.idFromName(name)));
    this.schools = [];
    this.stateQueue = Promise.resolve();
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get("schools");
      const previous = Array.isArray(stored) ? stored : [];
      this.schools = previous.map(normalizeSchool).filter(Boolean);
      this.pruneExpired();
      // Hibernation preserves storage and sockets. Only write actual changes
      // (including the first founder, expired schools, or normalized data).
      if (previous.length !== this.schools.length
        || previous.some((school, index) => !sameSchool(school, this.schools[index]))) {
        await this.persistSchools();
      }
      await this.scheduleNextAlarm();
      this.broadcastSchoolDelta(previous);
    });
  }

  async fetch(request) {
    if (!this.allowed) return new Response("Room not allowed", { status: 403 });
    await this.ready;
    const peerId = new URL(request.url).searchParams.get("id");
    if (!isValidPeerId(peerId)) return new Response("A valid peer id is required", { status: 400 });

    const activeSockets = this.openSockets();
    if (activeSockets.some((socket) => socket.deserializeAttachment()?.peerId === peerId)) {
      return new Response("This tab is already connected", { status: 409 });
    }
    if (activeSockets.length >= MAX_ROOM_PEERS) {
      return new Response("The room is full. Please try again later.", { status: 503 });
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, ["aquarium"]);
    server.serializeAttachment({ peerId });

    const connections = activeSockets.length + 1;
    this.send(server, this.stateMessage(connections));
    this.broadcast({ type: "presence", connections });
    return new Response(null, { status: 101, webSocket: client });
  }

  openSockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  stateMessage(connections = this.openSockets().length) {
    return {
      type: "state",
      serverTime: Date.now(),
      connections,
      schools: this.schools
    };
  }

  webSocketMessage(socket, message) {
    const operation = this.stateQueue.then(() => this.handleMessage(socket, message));
    this.stateQueue = operation.catch(() => {});
    return operation;
  }

  async handleMessage(socket, message) {
    if (!this.allowed) {
      try { socket.close(1008, "room not allowed"); } catch (_error) { /* Already closed. */ }
      return;
    }
    await this.ready;
    if (typeof message !== "string") return;

    const now = Date.now();
    const attachment = socket.deserializeAttachment() || {};
    let messageWindowStartedAt = Number(attachment.messageWindowStartedAt) || now;
    let messageCount = Number(attachment.messageCount) || 0;
    if (now - messageWindowStartedAt >= 60_000) {
      messageWindowStartedAt = now;
      messageCount = 0;
    }
    messageCount += 1;
    if (messageCount > MAX_MESSAGES_PER_MINUTE) {
      try { socket.close(1008, "message rate limit"); } catch (_error) { /* Already closed. */ }
      return;
    }
    socket.serializeAttachment({ peerId: attachment.peerId, messageWindowStartedAt, messageCount });

    if (message.length > MAX_FRAME_LENGTH) {
      try { socket.close(1009, "message too large"); } catch (_error) { /* Already closed. */ }
      return;
    }

    let payload;
    try {
      payload = JSON.parse(message);
    } catch (_error) {
      this.send(socket, { type: "error", message: "送信内容を読み取れませんでした。" });
      return;
    }

    if (!payload || payload.type !== "feed") return;
    const requestId = typeof payload.requestId === "string" ? payload.requestId.slice(0, 100) : "";
    const reject = (reason) => this.send(socket, { type: "feed-result", requestId, accepted: false, reason });
    if (!requestId) return reject("送信番号がありません。");
    if (typeof payload.text !== "string") return reject("餌の内容を確認してください。");

    const text = payload.text.trim();
    const length = Array.from(text).length;
    if (length < 1 || length > MAX_FEED_LENGTH) return reject("入力は1〜500文字にしてください。");

    // Each accepted feed creates one school. The minimum lifetime exceeds the
    // quota window, and capacity retains more descendants than the window quota.
    // Therefore recent births are the room's durable rate-limit history, with
    // no separate storage, writes, timers, or per-peer feed counters needed.
    let recentFeeds = 0;
    for (const item of this.schools) {
      if (item.id === FOUNDER_ID) continue;
      const age = now - item.bornAt;
      if (age < MIN_FEED_INTERVAL_MS) return reject("ルーム全体の送信間隔が短すぎます。少し待ってください。");
      if (age < FEED_WINDOW_MS) recentFeeds++;
    }
    if (recentFeeds >= MAX_FEEDS_PER_WINDOW) return reject("ルーム全体の5分あたりの送信上限に達しました。");

    let school;
    try {
      school = createSchoolFromFeed(text, now);
    } catch (_error) {
      return reject("送信に失敗しました。");
    }

    // The raw text is deliberately not attached to a school, logged, or stored.
    const previous = this.schools;
    this.schools = this.schools.filter((item) => item.id === FOUNDER_ID || item.expiresAt > now);
    // Existing descendants may eat too, as long as they will survive the
    // short feeding animation. The permanent founder is the last resort.
    const parent = this.schools.filter((item) => item.id !== FOUNDER_ID && item.expiresAt > now + 12_000)
      .sort((a, b) => b.bornAt - a.bornAt)[0];
    const parentId = parent?.id || FOUNDER_ID;
    this.schools.push(school);
    this.schools = keepFounderAndNewestSchools(this.schools, now);

    await this.persistSchools();
    await this.scheduleNextAlarm();
    this.send(socket, { type: "feed-result", requestId, accepted: true });
    // Share the submitted text as a transient event; never persist it with the school.
    this.broadcast({ type: "feed-event", schoolId: school.id, parentId, createdAt: now, startAt: Date.now() + 500, text });
    this.broadcastSchoolDelta(previous);
  }

  pruneExpired() {
    const now = Date.now();
    const remaining = this.schools.filter((school) => school.id === FOUNDER_ID || school.expiresAt > now);
    const nextSchools = keepFounderAndNewestSchools(remaining, now);
    const changed = nextSchools.length !== this.schools.length
      || nextSchools.some((school, index) => school.id !== this.schools[index]?.id);
    this.schools = nextSchools;
    return changed;
  }

  async persistSchools() {
    await this.ctx.storage.put("schools", this.schools);
  }

  async scheduleNextAlarm() {
    const expiringSchools = this.schools.filter((school) => school.id !== FOUNDER_ID);
    const scheduled = await this.ctx.storage.getAlarm();
    if (expiringSchools.length === 0) {
      if (scheduled !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextExpiry = Math.min(...expiringSchools.map((school) => school.expiresAt));
    if (scheduled !== nextExpiry) await this.ctx.storage.setAlarm(nextExpiry);
  }

  alarm() {
    const operation = this.stateQueue.then(async () => {
      await this.ready;
      const previous = this.schools;
      if (this.pruneExpired()) await this.persistSchools();
      await this.scheduleNextAlarm();
      this.broadcastSchoolDelta(previous);
    });
    this.stateQueue = operation.catch(() => {});
    return operation;
  }

  broadcastSchoolDelta(previous) {
    const { upserted, removed } = schoolDelta(previous, this.schools);
    if (upserted.length || removed.length) {
      this.broadcast({ type: "state-delta", serverTime: Date.now(),
        connections: this.openSockets().length, upserted, removed });
    }
  }

  broadcastPresence() {
    this.broadcast({ type: "presence", connections: this.openSockets().length });
  }

  send(socket, payload) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try { socket.send(JSON.stringify(payload)); } catch (_error) { /* Socket is closing. */ }
  }

  broadcast(payload) {
    const message = JSON.stringify(payload);
    for (const socket of this.openSockets()) {
      try { socket.send(message); } catch (_error) { /* Socket is closing. */ }
    }
  }

  webSocketClose() {
    this.broadcastPresence();
  }

  webSocketError(socket) {
    try { socket.close(1011, "socket error"); } catch (_error) { /* Already closed. */ }
    this.broadcastPresence();
  }
}
