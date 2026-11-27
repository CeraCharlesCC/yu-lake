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
  const ctx = {
    stored,
    storage: {
      async get(key) { return stored.get(key); },
      async put(key, value) { stored.set(key, structuredClone(value)); },
      async deleteAlarm() { stored.delete("alarm"); },
      async setAlarm(value) { stored.set("alarm", value); }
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
  const stateIndex = socket.sent.findIndex((message) => message.type === "state");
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

  await room.pruneExpired(true);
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

  assert.equal(room.schools.length, 48);
  assert.equal(room.schools.filter((school) => school.id === "yu-lake-founder").length, 1);

  await room.handleMessage(socket, JSON.stringify({
    type: "feed",
    requestId: "request-limit-0001",
    text: "new descendant"
  }));

  assert.equal(room.schools.length, 48);
  assert.equal(room.schools.filter((school) => school.id === "yu-lake-founder").length, 1);
  assert.ok(room.schools.some((school) => school.ancestorId === "yu-lake-founder"));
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
