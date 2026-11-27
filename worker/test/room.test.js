import test from "node:test";
import assert from "node:assert/strict";
import { Room } from "../src/index.js";

function createSocket() {
  let attachment = {
    peerId: "test-peer-0001",
    lastFeedAt: 0,
    feedWindowStartedAt: Date.now(),
    feedCount: 0
  };
  const sent = [];
  return {
    readyState: WebSocket.OPEN,
    sent,
    deserializeAttachment() { return attachment; },
    serializeAttachment(value) { attachment = value; },
    send(value) { sent.push(JSON.parse(value)); },
    close() { this.readyState = WebSocket.CLOSED; }
  };
}

function createContext(sockets, initialSchools = []) {
  const stored = new Map([["schools", structuredClone(initialSchools)]]);
  const writes = { schools: 0, setAlarm: 0, deleteAlarm: 0 };
  const ctx = {
    stored,
    writes,
    storage: {
      async get(key) { return stored.get(key); },
      async put(key, value) { writes.schools++; stored.set(key, structuredClone(value)); },
      async getAlarm() { return stored.get("alarm") ?? null; },
      async deleteAlarm() { writes.deleteAlarm++; stored.delete("alarm"); },
      async setAlarm(value) { writes.setAlarm++; stored.set("alarm", value); }
    },
    blockConcurrencyWhile(callback) { return callback(); },
    getWebSockets() { return sockets; }
  };
  return ctx;
}

test("feed text is broadcast temporarily but never persisted with fish-school state", async () => {
  const socket = createSocket();
  const observer = createSocket();
  const ctx = createContext([socket, observer]);
  const room = new Room(ctx, {});
  await room.ready;
  socket.sent.length = 0;
  observer.sent.length = 0;
  const secret = "private feed text";

  await room.handleMessage(socket, JSON.stringify({
    type: "feed",
    requestId: "request-0001",
    text: secret
  }));

  const feedResult = socket.sent.find((message) => message.type === "feed-result");
  const feedEvent = socket.sent.find((message) => message.type === "feed-event");
  const observedEvent = observer.sent.find((message) => message.type === "feed-event");
  const feedEventIndex = socket.sent.findIndex((message) => message.type === "feed-event");
  const stateIndex = socket.sent.findIndex((message) => message.type === "state-delta");
  const persisted = ctx.stored.get("schools");

  assert.equal(feedResult.accepted, true);
  assert.equal(feedEvent.text, secret);
  assert.equal(feedEvent.parentId, "yu-lake-founder");
  assert.equal(observedEvent.parentId, feedEvent.parentId);
  assert.equal(observedEvent.text, secret);
  assert.equal(observedEvent.startAt, feedEvent.startAt);
  assert.ok(feedEvent.startAt >= feedEvent.createdAt + 500);
  assert.equal(observedEvent.createdAt, feedEvent.createdAt);
  assert.ok(feedEventIndex >= 0 && feedEventIndex < stateIndex);
  assert.equal(observer.sent.some((message) => message.type === "feed-result"), false);
  assert.equal(persisted.length, 2);
  const spawnedSchool = persisted.find((school) => school.id !== "yu-lake-founder");
  assert.deepEqual(Object.keys(spawnedSchool).sort(), [
    "ancestorId", "bornAt", "count", "expiresAt", "id", "size", "species"
  ]);
  assert.equal(spawnedSchool.ancestorId, "yu-lake-founder");
  assert.deepEqual(socket.sent[stateIndex].upserted, [spawnedSchool]);
  assert.deepEqual(socket.sent[stateIndex].removed, []);
  assert.deepEqual(observer.sent.find(message => message.type === "state-delta"), socket.sent[stateIndex]);
  assert.equal(socket.sent.some(message => message.type === "state"), false);
  assert.deepEqual(room.stateMessage().schools, persisted);
  assert.equal(persisted.filter((school) => school.id === "yu-lake-founder").length, 1);
  assert.ok(!JSON.stringify(persisted).includes(secret));
  assert.ok(!JSON.stringify(persisted).includes("text"));
});

test("the founder is seeded once, persists forever, and does not schedule expiry", async () => {
  const expiredSchool = {
    id: "expired-school",
    species: "yu",
    count: 2,
    size: 1,
    bornAt: 1,
    expiresAt: 2
  };
  const ctx = createContext([], [expiredSchool]);
  const room = new Room(ctx, {});
  await room.ready;

  const founders = room.schools.filter((school) => school.id === "yu-lake-founder");
  assert.equal(founders.length, 1);
  assert.equal(founders[0].count, 1);
  assert.equal(founders[0].permanent, true);
  assert.equal(founders[0].expiresAt, null);
  assert.deepEqual(ctx.stored.get("schools"), room.schools);
  assert.equal(ctx.stored.has("alarm"), false);

  const originalBornAt = founders[0].bornAt;
  const restartedRoom = new Room(ctx, {});
  await restartedRoom.ready;
  assert.equal(restartedRoom.schools.filter((school) => school.id === "yu-lake-founder").length, 1);
  assert.equal(restartedRoom.schools.find((school) => school.id === "yu-lake-founder").bornAt, originalBornAt);

  assert.deepEqual(ctx.writes, { schools: 1, setAlarm: 0, deleteAlarm: 0 });
  room.pruneExpired();
  assert.equal(room.schools.filter((school) => school.id === "yu-lake-founder").length, 1);
  assert.equal(room.schools.some((school) => school.id === "expired-school"), false);
});

test("the founder is never removed when the room reaches its school limit", async () => {
  const now = Date.now();
  const initialSchools = Array.from({ length: 48 }, (_, index) => ({
    id: "school-" + index,
    species: "yu",
    count: 2,
    size: 1,
    bornAt: now + index,
    expiresAt: now + 600_000 + index
  }));
  const socket = createSocket();
  const ctx = createContext([socket], initialSchools);
  const room = new Room(ctx, {});
  await room.ready;

  assert.equal(room.schools.length, 24);
  assert.equal(room.schools.filter((school) => school.id === "yu-lake-founder").length, 1);

  const previousIds = room.schools.map(school => school.id);
  socket.sent.length = 0;
  await room.handleMessage(socket, JSON.stringify({
    type: "feed",
    requestId: "request-limit-0001",
    text: "new descendant"
  }));

  assert.equal(room.schools.length, 24);
  assert.equal(room.schools.filter((school) => school.id === "yu-lake-founder").length, 1);
  assert.ok(room.schools.some((school) => school.ancestorId === "yu-lake-founder"));
  const delta = socket.sent.find(message => message.type === "state-delta");
  assert.equal(delta.upserted.length, 1);
  assert.deepEqual(delta.removed, previousIds.filter(id => !room.schools.some(school => school.id === id)));
  assert.equal(delta.removed.length, 1);
});

test("living descendants eat subsequent feed; expired fish never do", async () => {
  const now = Date.now();
  const initialSchools = [
    { id: "living", species: "shii", count: 3, size: 1, bornAt: now - 10000, expiresAt: now + 60000 },
    { id: "dying", species: "paper", count: 2, size: 1, bornAt: now - 1000, expiresAt: now + 9000 },
    { id: "dead", species: "yu", count: 2, size: 1, bornAt: now - 1000, expiresAt: now - 1 }
  ];
  const socket = createSocket();
  const room = new Room(createContext([socket], initialSchools), {});
  await room.ready;
  assert.equal(room.schools.find(school => school.id === "living").species, "yu");
  assert.equal(room.schools.find(school => school.id === "dying").species, "yu");
  await room.handleMessage(socket, JSON.stringify({ type: "feed", requestId: "next", text: "food" }));
  assert.equal(socket.sent.find(message => message.type === "feed-event").parentId, "living");
  assert.ok(room.schools.every(school => school.species === "yu"));
  const otherSocket = createSocket();
  const emptyRoom = new Room(createContext([otherSocket], [initialSchools[1]]), {});
  await emptyRoom.ready;
  await emptyRoom.handleMessage(otherSocket, JSON.stringify({ type: "feed", requestId: "fallback", text: "food" }));
  assert.equal(otherSocket.sent.find(message => message.type === "feed-event").parentId, "yu-lake-founder");
});

test("unchanged hibernation wake and later-expiring feed do not write the same alarm", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const socket = createSocket();
  const ctx = createContext([socket]);
  let room = new Room(ctx, {});
  await room.ready;
  await room.webSocketMessage(socket, JSON.stringify({ type: "feed", requestId: "first", text: "a" }));
  const firstExpiry = ctx.stored.get("alarm");
  assert.deepEqual(ctx.writes, { schools: 2, setAlarm: 1, deleteAlarm: 0 });

  socket.sent.length = 0;
  now += 1000;
  room = new Room(ctx, {});
  await room.ready;
  assert.deepEqual(ctx.writes, { schools: 2, setAlarm: 1, deleteAlarm: 0 });
  assert.deepEqual(socket.sent, []);

  await room.webSocketMessage(socket, JSON.stringify({ type: "feed", requestId: "second", text: "ab" }));
  assert.equal(ctx.stored.get("alarm"), firstExpiry);
  assert.deepEqual(ctx.writes, { schools: 3, setAlarm: 1, deleteAlarm: 0 });

  const firstSchool = room.schools.find(school => school.expiresAt === firstExpiry);
  now = firstExpiry;
  socket.sent.length = 0;
  ctx.stored.delete("alarm"); // Simulate the runtime consuming the alarm.
  room = new Room(ctx, {});
  await room.ready;
  await room.alarm();
  assert.deepEqual(ctx.writes, { schools: 4, setAlarm: 2, deleteAlarm: 0 });
  assert.deepEqual(socket.sent.map(({ type, upserted, removed }) => ({ type, upserted, removed })), [
    { type: "state-delta", upserted: [], removed: [firstSchool.id] }
  ]);

  now = ctx.stored.get("alarm");
  ctx.stored.delete("alarm");
  socket.sent.length = 0;
  await room.alarm();
  assert.deepEqual(ctx.writes, { schools: 5, setAlarm: 2, deleteAlarm: 0 });
  assert.equal(room.schools.length, 1);
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].removed.length, 1);
  assert.deepEqual(socket.sent[0].upserted, []);
});

test("feed rate limit allows eight feeds per five-minute window and survives wake", async (t) => {
  const start = 1_000_000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const socket = createSocket();
  const ctx = createContext([socket]);
  let room = new Room(ctx, {});
  await room.ready;
  async function feed() {
    await room.webSocketMessage(socket, JSON.stringify({ type: "feed", requestId: String(now), text: "a" }));
    return socket.sent.filter(message => message.type === "feed-result").at(-1);
  }
  for (let index = 0; index < 8; index++) {
    now = start + index * 1000;
    assert.equal((await feed()).accepted, true);
  }
  now = start + 60_000;
  room = new Room(ctx, {});
  await room.ready;
  assert.equal((await feed()).accepted, false);
  now = start + 299_999;
  assert.match((await feed()).reason, /5分/);
  now = start + 300_000;
  assert.equal((await feed()).accepted, true);
});
