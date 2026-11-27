// All durations are milliseconds; all speeds are CSS pixels per second.
export const FEED_TIMING = Object.freeze({
  notice: 720,
  inspect: 480,
  bite: 800,
  bites: 3,
  rest: 460,
  parentReserve: 12_000,
  waitingTimeout: 45_000
});

export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function approachDuration(distance) {
  return clamp(2000 + distance * 6, 2500, 6500);
}

export function curvedPath(from, to, bounds, start, duration, bend = 0.18, sign = 1) {
  const dx = (to.x - from.x) * bounds.width;
  const dy = (to.y - from.y) * bounds.height;
  return {
    kind: "approach", fromX: from.x, fromY: from.y, toX: to.x, toY: to.y,
    curveX: -dy / bounds.width * bend * sign,
    curveY: dx / bounds.height * bend * sign,
    start, duration
  };
}

function bezier(a, b, c, d, t) {
  const u = 1 - t;
  return u ** 3 * a + 3 * u ** 2 * t * b + 3 * u * t ** 2 * c + t ** 3 * d;
}

function tangent(a, b, c, d, t) {
  const u = 1 - t;
  return 3 * (u * u * (b - a) + 2 * u * t * (c - b) + t * t * (d - c));
}

// A cruise leg follows its previous tangent into a distant waypoint. The next
// leg starts with the ending tangent, so a school turns instead of stopping.
export function cruisePath(from, to, bounds, start, speed, heading, endHeading, constrain) {
  const dx = (to.x - from.x) * bounds.width;
  const dy = (to.y - from.y) * bounds.height;
  const distance = Math.hypot(dx, dy);
  const handle = distance * 0.34;
  // Shorten a clipped handle along its own ray instead of changing its
  // direction, preserving the tangent across successive legs.
  const control = (point, angle) => {
    const x = Math.cos(angle) * handle / bounds.width;
    const y = Math.sin(angle) * handle / bounds.height;
    const clipped = constrain(point.x + x, point.y + y);
    const ratio = clamp(Math.min(Math.abs(x) > 1e-9 ? (clipped.x - point.x) / x : 1,
      Math.abs(y) > 1e-9 ? (clipped.y - point.y) / y : 1), 0, 1);
    return { x: point.x + x * ratio, y: point.y + y * ratio };
  };
  const p1 = control(from, heading);
  const p2 = control(to, endHeading + Math.PI);
  const path = {
    kind: "cruise", fromX: from.x, fromY: from.y, toX: to.x, toY: to.y,
    p1, p2, start, duration: 1
  };
  // Approximate arc length once, not per frame. This also limits differences
  // in apparent speed between a straight leg and a wide turn.
  let length = 0;
  let previous = from;
  path.distances = [0];
  for (let i = 1; i <= 32; i += 1) {
    const next = pointOnPath(path, i / 32, bounds);
    length += Math.hypot((next.x - previous.x) * bounds.width, (next.y - previous.y) * bounds.height);
    path.distances.push(length);
    previous = next;
  }
  path.duration = Math.max(500, 1000 * length / speed);
  return path;
}

function pointOnPath(path, t, bounds) {
  let x, y, dx, dy;
  if (path.kind === "cruise") {
    x = bezier(path.fromX, path.p1.x, path.p2.x, path.toX, t);
    y = bezier(path.fromY, path.p1.y, path.p2.y, path.toY, t);
    dx = tangent(path.fromX, path.p1.x, path.p2.x, path.toX, t);
    dy = tangent(path.fromY, path.p1.y, path.p2.y, path.toY, t);
  } else {
    const u = t * t * (3 - 2 * t);
    const arc = Math.sin(u * Math.PI);
    x = path.fromX + (path.toX - path.fromX) * u + path.curveX * arc;
    y = path.fromY + (path.toY - path.fromY) * u + path.curveY * arc;
    dx = path.toX - path.fromX + path.curveX * Math.PI * Math.cos(u * Math.PI);
    dy = path.toY - path.fromY + path.curveY * Math.PI * Math.cos(u * Math.PI);
  }
  return { x, y, heading: Math.atan2(dy * bounds.height, dx * bounds.width) };
}

export function samplePath(path, now, bounds) {
  const t = clamp((now - path.start) / path.duration, 0, 1);
  let parameter = t;
  // Use the precomputed arc length to keep the cruise speed steady around
  // bends and between legs, independent of display refresh rate.
  if (path.distances && t > 0 && t < 1) {
    const lengths = path.distances;
    const target = t * lengths[lengths.length - 1];
    let lo = 0, hi = lengths.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (lengths[mid] < target) lo = mid;
      else hi = mid;
    }
    const span = lengths[hi] - lengths[lo];
    parameter = (lo + (span > 0 ? (target - lengths[lo]) / span : 0)) / (lengths.length - 1);
  }
  return { ...pointOnPath(path, parameter, bounds), done: t === 1 };
}

// The round head of the normal glyph faces right. Turning left uses a
// mirror image rather than an upside-down glyph. Keep the previous flank
// near vertical to avoid flickering between mirrored poses on small turns.
export function facingPose(previous, heading, elapsedMs) {
  const angle = previous
    ? previous.angle + Math.atan2(Math.sin(heading - previous.angle),
      Math.cos(heading - previous.angle)) * (1 - Math.exp(-Math.max(0, elapsedMs) / 95))
    : heading;
  const horizontal = Math.cos(angle);
  const side = horizontal < -0.20 ? -1 : horizontal > 0.20 ? 1 : previous?.side ?? 1;
  const flank = previous
    ? side + (previous.flank - side) * Math.exp(-Math.max(0, elapsedMs) / 65)
    : side;
  return { angle, side, flank };
}
