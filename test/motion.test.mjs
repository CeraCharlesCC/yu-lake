import test from "node:test";
import assert from "node:assert/strict";
import { FEED_TIMING, approachDuration, curvedPath, cruisePath, samplePath, facingPose } from "../site/motion.js";

const bounds = { width: 900, height: 700 };
const from = { x: 0.18, y: 0.24 };
const to = { x: 0.78, y: 0.68 };
const start = 200;
const constrain = (x, y) => ({ x: Math.max(0.07, Math.min(0.93, x)), y: Math.max(0.08, Math.min(0.86, y)) });

test("approach and feeding have deliberately paced, bounded durations", () => {
  assert.equal(approachDuration(0), 2500);
  assert.equal(approachDuration(350), 4100);
  assert.equal(approachDuration(2000), 6500);
  assert.equal(FEED_TIMING.bite * FEED_TIMING.bites, 2400);
  assert.ok(FEED_TIMING.parentReserve >
    FEED_TIMING.notice + approachDuration(2000) + FEED_TIMING.inspect + FEED_TIMING.bite * FEED_TIMING.bites + FEED_TIMING.rest);
});

test("identical elapsed time gives identical approach and cruise positions at 60/144/240 Hz", () => {
  const paths = [
    curvedPath(from, to, bounds, start, 6000),
    cruisePath(from, to, bounds, start, 30, 0.5, -0.7, constrain)
  ];
  for (const path of paths) {
    for (const hz of [60, 144, 240]) {
      let previous;
      for (let i = 0; i <= hz * 4; i++) {
        const point = samplePath(path, start + i * 1000 / hz, bounds);
        assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
        if (previous) assert.ok(Math.hypot((point.x - previous.x) * bounds.width, (point.y - previous.y) * bounds.height) < 5);
        previous = point;
      }
      assert.deepEqual(previous, samplePath(path, start + 4000, bounds));
    }
    const end = samplePath(path, start + path.duration, bounds);
    assert.equal(end.x, to.x);
    assert.equal(end.y, to.y);
    assert.equal(end.done, true);
  }
});

test("cruise legs cover the pond continuously and connect without a position jump", () => {
  const path = cruisePath(from, to, bounds, start, 32, 0.5, -0.7, constrain);
  const mid = samplePath(path, start + path.duration / 2, bounds);
  assert.ok(Math.hypot((mid.x - from.x) * bounds.width, (mid.y - from.y) * bounds.height) > 200);
  const end = samplePath(path, start + path.duration, bounds);
  const next = cruisePath(end, from, bounds, start + path.duration, 32, end.heading, 0.5, constrain);
  const nextStart = samplePath(next, next.start, bounds);
  assert.equal(nextStart.x, end.x);
  assert.equal(nextStart.y, end.y);
  assert.ok(Math.abs(nextStart.heading - end.heading) < 1e-9);
  assert.ok(!nextStart.done);
});

test("glyph faces right, mirrors left, and rotates head-down or head-up", () => {
  const right = facingPose(null, 0, 0);
  const left = facingPose(null, Math.PI, 0);
  const down = facingPose(null, Math.PI / 2, 0);
  const up = facingPose(null, -Math.PI / 2, 0);
  assert.deepEqual(right, { angle: 0, side: 1, flank: 1 });
  assert.deepEqual(left, { angle: Math.PI, side: -1, flank: -1 });
  assert.equal(down.flank, 1);
  assert.equal(up.flank, 1);
  assert.equal(down.angle, Math.PI / 2);
  assert.equal(up.angle, -Math.PI / 2);
  assert.equal(facingPose(left, Math.PI / 2, 2000).side, -1);
});

test("turning takes the shortest angle and settles consistently across refresh rates", () => {
  const initial = facingPose(null, Math.PI - 0.1, 0);
  const across = facingPose(initial, -Math.PI + 0.1, 100);
  assert.ok(across.angle > Math.PI && across.angle < Math.PI + 0.1);
  for (const hz of [60, 144, 240]) {
    let pose = facingPose(null, 0, 0);
    for (let i = 0; i < hz; i++) pose = facingPose(pose, Math.PI, 1000 / hz);
    assert.ok(Math.abs(pose.angle - Math.PI) < 0.001);
    assert.ok(Math.abs(pose.flank + 1) < 0.001);
  }
});
