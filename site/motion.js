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

// Shared simulation space: screen dimensions affect projection, never the path.
export const WORLD = Object.freeze({ width: 1000, height: 800 });
export const FEED_LEAD_MS = 500;
const RETURN_MS = 4000;
const NEWBORN_MS = 2640;
const FOUNDER_ID = "yu-lake-founder";

export function hash32(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

// Avalanche the hash so adjacent waypoint indices/axes are not correlated.
function random01(key) {
  let value = hash32(key);
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
}

export function feedPoint(id) {
  return { x: 0.28 + random01(id + ":feed:x") * 0.44,
    y: 0.27 + random01(id + ":feed:y") * 0.47 };
}

function waypoint(id, index) {
  if (index === 0 && id !== FOUNDER_ID) return feedPoint(id);
  const x = random01(`${id}:${index}:x`);
  const y = random01(`${id}:${index}:y`);
  const farSide = (index & 1) ^ (hash32(id) & 1);
  // Alternate halves on a school-specific axis to avoid tiny, nearly static legs.
  return hash32(id) & 2
    ? { x: 0.14 + x * 0.72, y: 0.14 + farSide * 0.42 + y * 0.24 }
    : { x: 0.14 + farSide * 0.47 + x * 0.25, y: 0.14 + y * 0.66 };
}

const worldDistance = (a, b) => Math.hypot((b.x - a.x) * WORLD.width, (b.y - a.y) * WORLD.height);
const worldHeading = (a, b) => Math.atan2((b.y - a.y) * WORLD.height, (b.x - a.x) * WORLD.width);
const constrainWorld = (x, y) => ({ x: clamp(x, 0.10, 0.90), y: clamp(y, 0.10, 0.84) });

function cruiseLeg(school, index, duration) {
  const previous = waypoint(school.id, index - 1);
  const from = waypoint(school.id, index);
  const to = waypoint(school.id, index + 1);
  const next = waypoint(school.id, index + 2);
  const path = cruisePath(from, to, WORLD, school.bornAt + index * duration, 32,
    worldHeading(previous, to), worldHeading(from, next), constrainWorld);
  // A fixed, indexable timeline permits direct seeking even for the permanent founder.
  path.duration = duration;
  return path;
}

export function schoolPosition(school, now, cache = null) {
  const duration = 14000 + hash32(school.id) % 8000;
  const index = Math.floor(Math.max(0, now - school.bornAt) / duration);
  let path = cache?.index === index && cache.id === school.id && cache.bornAt === school.bornAt ? cache.path : null;
  if (!path) {
    path = cruiseLeg(school, index, duration);
    if (cache) Object.assign(cache, { index, id: school.id, bornAt: school.bornAt, path });
  }
  return samplePath(path, now, WORLD);
}

// Use only event timestamps and shared school data. Reservations live in the
// browser for the duration of the animation, never in Durable Object storage.
export function planFeed(event, schools, reservations) {
  reservations = Array.from(reservations);
  const desired = event.startAt;
  const point = feedPoint(event.schoolId);
  const candidates = [];
  for (const school of schools.values()) {
    if (school.id === event.schoolId || school.bornAt > event.createdAt) continue;
    let startAt = desired;
    for (const plan of reservations) {
      if (plan.parentId === school.id || plan.schoolId === school.id) startAt = Math.max(startAt, plan.endAt);
    }
    if (startAt - desired > FEED_TIMING.waitingTimeout) continue;
    const approachAt = startAt + FEED_TIMING.notice;
    const from = schoolPosition(school, approachAt);
    const duration = approachDuration(worldDistance(from, point));
    const inspectAt = approachAt + duration;
    const eatAt = inspectAt + FEED_TIMING.inspect;
    const restAt = eatAt + FEED_TIMING.bite * FEED_TIMING.bites;
    const birthAt = restAt + FEED_TIMING.rest;
    const endAt = birthAt + RETURN_MS;
    if (!school.permanent && school.expiresAt <= endAt) continue;
    candidates.push({ schoolId: event.schoolId, parentId: school.id, startAt, approachAt, inspectAt,
      eatAt, restAt, birthAt, endAt, point, distance: worldDistance(from, point),
      approach: curvedPath(from, point, WORLD, approachAt, duration, 0.18, hash32(school.id) & 1 ? 1 : -1) });
  }
  candidates.sort((a, b) => a.startAt - b.startAt ||
    Number(b.parentId === event.parentId) - Number(a.parentId === event.parentId) ||
    Number(a.parentId === FOUNDER_ID) - Number(b.parentId === FOUNDER_ID) ||
    a.distance - b.distance || (a.parentId < b.parentId ? -1 : a.parentId > b.parentId ? 1 : 0));
  return candidates[0] || null;
}

export function feedPhase(plan, now) {
  if (now < plan.startAt) return "queued";
  if (now < plan.approachAt) return "notice";
  if (now < plan.inspectAt) return "approach";
  if (now < plan.eatAt) return "inspect";
  if (now < plan.restAt) return "eating";
  if (now < plan.birthAt) return "rest";
  if (now < plan.endAt) return "return";
  return "done";
}

function joinBase(point, base, elapsed, duration) {
  const t = clamp(elapsed / duration, 0, 1);
  const weight = t * t * (3 - 2 * t);
  const x = point.x + (base.x - point.x) * weight;
  const y = point.y + (base.y - point.y) * weight;
  return { x, y, heading: t > 0.9 ? base.heading : worldHeading(point, base) };
}

export function parentPosition(plan, base, now) {
  const phase = feedPhase(plan, now);
  if (phase === "approach") return samplePath(plan.approach, now, WORLD);
  if (phase === "inspect" || phase === "eating" || phase === "rest") return { ...plan.point, heading: -Math.PI / 2 };
  if (phase === "return") return joinBase(plan.point, base, now - plan.birthAt, RETURN_MS);
  return base;
}

export function newbornPosition(plan, base, now) {
  return now >= plan.birthAt && now < plan.birthAt + NEWBORN_MS
    ? joinBase(plan.point, base, now - plan.birthAt, NEWBORN_MS) : base;
}
