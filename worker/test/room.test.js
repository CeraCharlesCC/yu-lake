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

function createContext(sockets) {
  const stored = new Map();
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
  const persisted = ctx.stored.get("schools");

  assert.equal(feedResult.accepted, true);
  assert.equal(feedEvent.text, secret);
  assert.equal(observedEvent.text, secret);
  assert.equal(observer.sent.some((message) => message.type === "feed-result"), false);
  assert.equal(persisted.length, 1);
  assert.deepEqual(Object.keys(persisted[0]).sort(), [
    "bornAt", "count", "expiresAt", "id", "size", "species"
  ]);
  assert.ok(!JSON.stringify(persisted).includes(secret));
  assert.ok(!JSON.stringify(persisted).includes("text"));
});
