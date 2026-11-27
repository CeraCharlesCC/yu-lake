import { FEED_TIMING, clamp, approachDuration, curvedPath, cruisePath, samplePath, facingPose } from "./motion.js";

(() => {
  "use strict";

  const MAX_TEXT_LENGTH = 500;
  const FOUNDER_ID = "yu-lake-founder";
  const stage = document.getElementById("stage");
  const paper = document.getElementById("paper");
  const aquarium = document.getElementById("aquarium");
  const feedEchoes = document.getElementById("feedEchoes");
  const feedBag = document.getElementById("feedBag");
  const composeLayer = document.getElementById("composeLayer");
  const composeForm = document.getElementById("composeForm");
  const messageInput = document.getElementById("messageInput");
  const composeNote = document.getElementById("composeNote");
  const sendButton = composeForm.querySelector('button[type="submit"]');
  const syncStatus = document.getElementById("syncStatus");

  const config = window.YU_LAKE_CONFIG || {};
  const signalUrl = String(config.signalUrl || "").trim();
  const roomName = String(config.room || "global").trim() || "global";
  const peerId = createId();

  const schools = new Map();
  const schoolElements = new Map();
  const feedEvents = new Map();
  let socket = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let pendingRequestId = null;
  let serverClockOffset = 0;
  let canvas = null;
  let canvasContext = null;
  let pixelRatio = 1;
  let animationFrame = null;
  let viewport = { width: 1, height: 1 };
  let drawPaper = null;
  let expiryTimer = null;
  const MAX_FEED_ECHOES = 10;

  function createId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
      const random = Math.random() * 16 | 0;
      return (char === "x" ? random : (random & 3 | 8)).toString(16);
    });
  }

  function mountHtmlInCanvas() {
    const nextCanvas = document.createElement("canvas");
    const context = nextCanvas.getContext("2d");
    if (!context || typeof context.drawElementImage !== "function") {
      document.documentElement.dataset.renderer = "unsupported";
      const notice = document.createElement("main");
      notice.className = "unsupported-screen";
      const heading = document.createElement("h1");
      heading.textContent = "このブラウザは HTML-in-Canvas に対応していません。";
      const detail = document.createElement("p");
      detail.textContent = "HTML-in-Canvas に対応したブラウザで開いてください。";
      notice.append(heading, detail);
      stage.replaceChildren(notice);
      return false;
    }

    canvas = nextCanvas;
    canvasContext = context;
    canvas.className = "paper-canvas";
    canvas.setAttribute("layoutsubtree", "");
    canvas.setAttribute("content", "drawable");
    paper.setAttribute("drawable", "");
    stage.replaceChildren(canvas);
    canvas.append(paper);

    // Keep the only controls as normal DOM overlays. The notebook and its
    // aquarium remain drawable HTML inside the canvas.
    stage.classList.add("canvas-controls-overlay");
    stage.append(feedBag, composeLayer);

    drawPaper = () => {
      try {
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        context.drawElementImage(paper, 0, 0);
      } catch (_error) {
        // A drawable snapshot may not be ready until the next paint event.
      }
    };

    function resizeCanvas() {
      const rect = canvas.getBoundingClientRect();
      viewport = { width: Math.max(1, aquarium.clientWidth), height: Math.max(1, aquarium.clientHeight) };
      pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(rect.width * pixelRatio));
      const height = Math.max(1, Math.round(rect.height * pixelRatio));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      for (const record of schoolElements.values()) placeSchool(record);
      requestCanvasPaint();
    }

    canvas.addEventListener("paint", drawPaper);
    window.addEventListener("resize", resizeCanvas, { passive: true });
    if (typeof ResizeObserver === "function") new ResizeObserver(resizeCanvas).observe(stage);

    document.documentElement.dataset.renderer = "html-in-canvas";
    resizeCanvas();
    return true;
  }

  function requestCanvasPaint() {
    if (!canvas || !canvasContext) return;
    if (typeof canvas.requestPaint === "function") canvas.requestPaint();
    else drawPaper?.();
  }

  function hash32(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  const serverNow = () => Date.now() + serverClockOffset;

  function normalizeSchool(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.id !== "string" || raw.id.length > 100) return null;
    const bornAt = Number(raw.bornAt);
    if (raw.id === FOUNDER_ID) {
      return { id: FOUNDER_ID, species: "yu", count: 1, size: 1.12,
        bornAt: Number.isFinite(bornAt) ? bornAt : 0, expiresAt: null, permanent: true };
    }
    const count = clamp(Math.floor(Number(raw.count) || 1), 1, 8);
    const size = clamp(Number(raw.size) || 1, 0.55, 1.6);
    const expiresAt = Number(raw.expiresAt);
    if (!Number.isFinite(bornAt) || !Number.isFinite(expiresAt) || expiresAt <= bornAt) return null;
    return { id: raw.id, ancestorId: FOUNDER_ID, species: "yu", count, size, bornAt, expiresAt };
  }

  function ensureFounder() {
    if (!schools.has(FOUNDER_ID)) schools.set(FOUNDER_ID, normalizeSchool({ id: FOUNDER_ID, bornAt: 0 }));
  }

  function lakeBounds() {
    return viewport;
  }

  function boundedPoint(x, y, margin = 56) {
    const { width, height } = lakeBounds();
    const mx = Math.min(0.35, margin / width);
    const my = Math.min(0.35, margin / height);
    // Keep the lower right feeding control out of the usual swimming area.
    return { x: clamp(x, mx, 1 - mx), y: clamp(y, my, Math.max(my, 1 - my - 0.06)) };
  }

  function appendSchoolFish(record, newborn) {
    const index = record.element.childElementCount;
    const fish = document.createElement("span");
    fish.className = "school__fish";
    const direction = document.createElement("span");
    direction.className = "school__direction";
    const glyph = document.createElement("span");
    glyph.className = "school__glyph";
    glyph.textContent = "ゆ";
    direction.append(glyph);
    fish.append(direction);
    // A compact, irregular shoal rather than a horizontal string of text.
    const positions = [[0, 0], [-0.87, -0.48], [-0.72, 0.66], [0.85, -0.54],
      [0.94, 0.57], [-1.65, 0.12], [1.65, 0.05], [0.1, 1.08]];
    const [x, y] = positions[index];
    const variation = index === 0 ? 1 : 0.72 + ((record.seed >>> (index * 3)) % 24) / 100;
    fish.style.setProperty("--fish-x", x + "em");
    fish.style.setProperty("--fish-y", y + "em");
    fish.style.setProperty("--fish-scale", variation);
    fish.style.setProperty("--fish-delay", (-index * 0.43 - (record.seed % 10) / 10) + "s");
    fish.style.setProperty("--arrival-delay", newborn ? index * 135 + "ms" : "0ms");
    if (newborn) {
      fish.classList.add("school__fish--newborn");
      fish.addEventListener("animationend", (event) => {
        if (event.animationName === "fish-unfold") fish.classList.remove("school__fish--newborn");
      });
    }
    record.element.append(fish);
  }

  function createSchoolElement(school, origin = null) {
    const seed = hash32(school.id + ":" + peerId);
    const element = document.createElement("div");
    element.className = "school" + (school.permanent ? " school--founder" : "");
    element.setAttribute("aria-hidden", "true");
    const base = school.permanent ? 35 : window.matchMedia("(max-width: 600px)").matches ? 21 : 24;
    element.style.setProperty("--school-font-size", base * school.size + "px");
    element.style.setProperty("--school-hue", 154 + seed % 38);
    const point = origin || boundedPoint(0.13 + (seed % 7400) / 10000, 0.12 + ((seed >>> 8) % 7000) / 10000);
    const record = { element, seed, ...point, motion: null, busy: null, nextSwimAt: 0,
      heading: null, facing: null, facingAt: null, speed: school.permanent ? 32 : 25 + seed % 12,
      readyAt: origin ? performance.now() + 2600 : 0 };
    for (let index = 0; index < school.count; index += 1) appendSchoolFish(record, Boolean(origin));
    schoolElements.set(school.id, record);
    aquarium.append(element);
    placeSchool(record);
    if (origin) {
      // Start at the parent and unfold outward before settling into free swimming.
      const now = performance.now();
      const angle = (seed % 628) / 100;
      const { width, height } = lakeBounds();
      const target = boundedPoint(origin.x + Math.cos(angle) * 95 / width, origin.y + Math.sin(angle) * 70 / height);
      beginSwim(record, target, now + 240, 2400, 0.12);
    }
    return record;
  }

  function placeSchool(record) {
    const { width, height } = lakeBounds();
    // Pixel translations avoid a left/top layout change on every display frame.
    record.element.style.setProperty("--school-x", (record.x * width).toFixed(2) + "px");
    record.element.style.setProperty("--school-y", (record.y * height).toFixed(2) + "px");
  }

  function beginSwim(record, target, now, duration, bend = 0.22) {
    record.motion = curvedPath(record, target, lakeBounds(), now, duration, bend, record.seed & 1 ? 1 : -1);
  }

  function advanceSwim(record, now) {
    if (!record.motion) return;
    const motion = record.motion;
    const point = samplePath(motion, now, lakeBounds());
    record.x = clamp(point.x, 0.035, 0.965);
    record.y = clamp(point.y, 0.035, 0.965);
    record.heading = point.heading;
    placeSchool(record);
    record.element.style.setProperty("--wake-angle", point.heading + "rad");
    if (point.done) {
      record.motion = null;
      record.nextSwimAt = motion.start + motion.duration;
    }
  }

  function orientSchool(record, now) {
    if (record.heading === null) return;
    const elapsed = record.facingAt === null ? 0 : now - record.facingAt;
    record.facing = facingPose(record.facing, record.heading, elapsed);
    record.facingAt = now;
    record.element.style.setProperty("--fish-heading", record.facing.angle.toFixed(5) + "rad");
    record.element.style.setProperty("--fish-flank", record.facing.flank.toFixed(4));
  }

  function wander(record, now) {
    if (record.busy || record.motion || now < record.nextSwimAt) return;
    const { width, height } = lakeBounds();
    if (width < 2 || height < 2) return;
    const distance = point => Math.hypot((point.x - record.x) * width, (point.y - record.y) * height);
    // Pick from the entire pond, not a tiny radius around the last position.
    // Choose a distant but not necessarily opposite waypoint.
    const candidates = Array.from({ length: 5 }, () => boundedPoint(Math.random(), Math.random()));
    const target = candidates.sort((a, b) => distance(b) - distance(a))[1];
    const heading = record.heading ?? Math.atan2((target.y - record.y) * height, (target.x - record.x) * width);
    const endHeading = Math.atan2((0.5 - target.y) * height, (0.5 - target.x) * width) + (Math.random() - 0.5) * 0.8;
    // Carry the exact end timestamp into the following leg on normal frames.
    // After a long suspended tab, resume locally rather than fast-forwarding.
    const start = record.nextSwimAt && now - record.nextSwimAt < 100 ? record.nextSwimAt : now;
    record.motion = cruisePath(record, target, lakeBounds(), start, record.speed, heading, endHeading, (x, y) => boundedPoint(x, y, 24));
    advanceSwim(record, now);
  }

  function scheduleExpiry() {
    if (expiryTimer) window.clearTimeout(expiryTimer);
    expiryTimer = null;
    const expiring = Array.from(schools.values()).filter((school) => !school.permanent);
    if (!expiring.length) return;
    const delay = Math.max(100, Math.min(...expiring.map((school) => school.expiresAt)) - serverNow() + 50);
    expiryTimer = window.setTimeout(renderSchools, delay);
  }

  function releaseParent(event) {
    const parent = schoolElements.get(event.parentId);
    if (parent?.busy === event.schoolId) {
      parent.busy = null;
      parent.motion = null;
      parent.nextSwimAt = performance.now() + 300;
      parent.element.classList.remove("school--seeking", "school--inspecting", "school--feeding", "school--resting");
    }
  }

  function finishFeed(event, origin = null) {
    releaseParent(event);
    event.element.remove();
    feedEvents.delete(event.schoolId);
    const school = schools.get(event.schoolId);
    if (school && school.expiresAt > serverNow() && !schoolElements.has(school.id)) {
      createSchoolElement(school, origin);
    }
  }

  function renderFeedEvent(payload) {
    if (typeof payload.text !== "string" || !payload.text.trim() || Array.from(payload.text).length > MAX_TEXT_LENGTH) return;
    if (typeof payload.schoolId !== "string" || payload.schoolId.length > 100 || payload.schoolId === FOUNDER_ID) return;
    if (feedEvents.has(payload.schoolId) || schoolElements.has(payload.schoolId)) return;

    const seed = hash32(payload.schoolId + ":feed:" + peerId);
    const point = boundedPoint(0.28 + (seed % 4400) / 10000, 0.27 + ((seed >>> 8) % 4700) / 10000, 76);
    const echo = document.createElement("div");
    echo.className = "feed-echo";
    echo.setAttribute("aria-hidden", "true");
    echo.style.left = point.x * 100 + "%";
    echo.style.top = point.y * 100 + "%";
    const text = document.createElement("span");
    text.className = "feed-echo__text";
    text.textContent = payload.text;
    const ripple = document.createElement("span");
    ripple.className = "feed-echo__ripple";
    echo.append(text, ripple);
    feedEchoes.append(echo);
    feedEvents.set(payload.schoolId, {
      schoolId: payload.schoolId, preferredParentId: payload.parentId, parentId: null,
      element: echo, ...point, phase: "waiting", receivedAt: performance.now()
    });
    while (feedEvents.size > MAX_FEED_ECHOES) finishFeed(feedEvents.values().next().value);
    requestCanvasPaint();
  }

  function chooseParent(event) {
    const eligible = ([id, record]) => {
      const school = schools.get(id);
      return school && !record.busy && performance.now() >= record.readyAt
        && (school.permanent || school.expiresAt > serverNow() + FEED_TIMING.parentReserve);
    };
    const candidates = Array.from(schoolElements).filter(eligible);
    const preferred = candidates.find(([id]) => id === event.preferredParentId);
    if (preferred) return preferred;
    // A parent may be busy or still being born locally. Use another visible,
    // living descendant first, and always keep the founder as a fallback.
    const descendants = candidates.filter(([id]) => id !== FOUNDER_ID);
    const { width, height } = lakeBounds();
    const distance = ([, record]) => Math.hypot((event.x - record.x) * width, (event.y - record.y) * height);
    return descendants.sort((a, b) => distance(a) - distance(b))[0] || candidates.find(([id]) => id === FOUNDER_ID);
  }

  function advanceFeeds(now) {
    for (const event of feedEvents.values()) {
      if (!schools.has(event.schoolId)) {
        if (event.phase !== "waiting" || now - event.receivedAt > FEED_TIMING.waitingTimeout) finishFeed(event);
        continue;
      }
      if (event.phase === "waiting") {
        if (now - event.receivedAt > FEED_TIMING.waitingTimeout) {
          finishFeed(event);
          continue;
        }
        // Let the text land and its ripples spread before a fish reacts.
        if (now - event.receivedAt < FEED_TIMING.notice) continue;
        const selected = chooseParent(event);
        if (!selected) continue;
        const [id, parent] = selected;
        event.parentId = id;
        parent.busy = event.schoolId;
        parent.element.classList.add("school--seeking");
        const { width, height } = lakeBounds();
        const distance = Math.hypot((event.x - parent.x) * width, (event.y - parent.y) * height);
        beginSwim(parent, event, now, approachDuration(distance), 0.18);
        event.phase = "approach";
        event.element.classList.add("feed-echo--noticed");
        continue;
      }
      const parent = schoolElements.get(event.parentId);
      if (!parent) {
        if (event.phase === "eating" || event.phase === "rest") {
          finishFeed(event, { x: event.x, y: event.y });
          continue;
        }
        event.phase = "waiting";
        event.parentId = null;
        event.element.classList.remove("feed-echo--noticed", "feed-echo--eaten");
        continue;
      }
      if (event.phase === "approach" && !parent.motion) {
        parent.element.classList.remove("school--seeking");
        parent.heading = -Math.PI / 2;
        parent.element.style.setProperty("--inspect-duration", FEED_TIMING.inspect + "ms");
        parent.element.classList.add("school--inspecting");
        event.phase = "inspect";
        event.phaseAt = now;
      } else if (event.phase === "inspect" && now - event.phaseAt >= FEED_TIMING.inspect) {
        parent.element.classList.remove("school--inspecting");
        parent.element.classList.add("school--feeding");
        parent.element.style.setProperty("--bite-duration", FEED_TIMING.bite + "ms");
        parent.element.style.setProperty("--bite-count", FEED_TIMING.bites);
        event.element.style.setProperty("--consume-duration", FEED_TIMING.bite * FEED_TIMING.bites + "ms");
        event.element.classList.add("feed-echo--eaten");
        event.phase = "eating";
        event.phaseAt = now;
      } else if (event.phase === "eating" && now - event.phaseAt >= FEED_TIMING.bite * FEED_TIMING.bites) {
        parent.element.classList.remove("school--feeding");
        parent.element.style.setProperty("--rest-duration", FEED_TIMING.rest + "ms");
        parent.element.classList.add("school--resting");
        event.element.remove();
        event.phase = "rest";
        event.phaseAt = now;
      } else if (event.phase === "rest" && now - event.phaseAt >= FEED_TIMING.rest) {
        finishFeed(event, { x: parent.x, y: parent.y });
      }
    }
  }

  function animate(now) {
    animationFrame = window.requestAnimationFrame(animate);
    // requestAnimationFrame is driven by the display. Sample the absolute
    // timestamp on every frame; never tie motion speed to frame count.
    const time = serverNow();
    for (const [id, record] of schoolElements) {
      const school = schools.get(id);
      if (!school) continue;
      advanceSwim(record, now);
      wander(record, now);
      orientSchool(record, now);
      if (!school.permanent) {
        const remaining = clamp((school.expiresAt - time) / (school.expiresAt - school.bornAt), 0, 1);
        const opacity = Math.min(0.88, remaining * 4.4).toFixed(3);
        if (record.element.style.opacity !== opacity) record.element.style.opacity = opacity;
      }
    }
    advanceFeeds(now);
    requestCanvasPaint();
  }

  function renderSchools() {
    const now = serverNow();
    for (const [id, school] of schools) {
      if (!school.permanent && school.expiresAt <= now) schools.delete(id);
    }
    for (const [id, record] of schoolElements) {
      if (!schools.has(id)) {
        record.element.remove();
        schoolElements.delete(id);
      }
    }
    for (const school of schools.values()) {
      // Newly broadcast offspring stays invisible until the parent has eaten.
      if (feedEvents.has(school.id)) continue;
      const record = schoolElements.get(school.id);
      if (!record) createSchoolElement(school);
      else {
        while (record.element.childElementCount > school.count) record.element.lastElementChild.remove();
        while (record.element.childElementCount < school.count) appendSchoolFish(record, false);
      }
    }
    scheduleExpiry();
    if (animationFrame === null) animationFrame = window.requestAnimationFrame(animate);
    requestCanvasPaint();
  }

  function setSyncStatus(label) {
    syncStatus.textContent = label;
  }

  function setComposerMessage(message) {
    composeNote.textContent = message;
    composeNote.hidden = !message;
  }

  function updateComposerState() {
    const hasText = messageInput.value.trim().length > 0;
    const connected = socket && socket.readyState === WebSocket.OPEN;
    sendButton.disabled = !hasText || !connected || Boolean(pendingRequestId);
  }

  function updatePresence(count) {
    const fishCount = Array.from(schools.values()).reduce((sum, school) => sum + school.count, 0);
    const people = Number.isFinite(count) ? count : 1;
    setSyncStatus("接続中 · " + people + "人 / " + fishCount + "匹");
  }

  function handleServerMessage(payload) {
    if (!payload || typeof payload !== "object") return;

    if (payload.type === "state" && Array.isArray(payload.schools)) {
      if (Number.isFinite(Number(payload.serverTime))) {
        serverClockOffset = Number(payload.serverTime) - Date.now();
      }
      schools.clear();
      payload.schools.forEach((rawSchool) => {
        const school = normalizeSchool(rawSchool);
        if (school && (school.id === FOUNDER_ID || school.expiresAt > Date.now() + serverClockOffset)) schools.set(school.id, school);
      });
      ensureFounder();
      renderSchools();
      if (socket && socket.readyState === WebSocket.OPEN) updatePresence(payload.connections);
      return;
    }

    if (payload.type === "presence") {
      updatePresence(payload.connections);
      return;
    }

    if (payload.type === "feed-event") {
      renderFeedEvent(payload);
      return;
    }

    if (payload.type === "feed-result") {
      if (payload.requestId !== pendingRequestId) return;
      pendingRequestId = null;
      if (payload.accepted) {
        messageInput.value = "";
        setComposerMessage("");
        closeComposer();
      } else {
        setComposerMessage(payload.reason || "送信に失敗しました。");
      }
      updateComposerState();
      return;
    }

    if (payload.type === "error") {
      setComposerMessage(payload.message || "接続エラー");
    }
  }

  function buildSocketUrl() {
    const endpoint = new URL(signalUrl);
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : endpoint.protocol === "http:" ? "ws:" : endpoint.protocol;
    const basePath = endpoint.pathname.replace(/\/+$/, "");
    if (!basePath.endsWith("/ws/" + roomName)) {
      endpoint.pathname = basePath + "/ws/" + encodeURIComponent(roomName);
    }
    endpoint.searchParams.set("id", peerId);
    return endpoint.toString();
  }

  function scheduleReconnect() {
    if (reconnectTimer || !signalUrl) return;
    reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
    const delay = Math.min(30000, 1200 * Math.pow(2, reconnectAttempt - 1));
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectToServer();
    }, delay);
  }

  function connectToServer() {
    if (!signalUrl || typeof WebSocket !== "function") {
      setSyncStatus("サーバー未設定");
      updateComposerState();
      return;
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

    setSyncStatus("接続中");
    let nextSocket;
    try {
      nextSocket = new WebSocket(buildSocketUrl());
    } catch (_error) {
      setSyncStatus("接続先を確認してください");
      scheduleReconnect();
      return;
    }
    socket = nextSocket;
    updateComposerState();

    nextSocket.addEventListener("open", () => {
      reconnectAttempt = 0;
      setSyncStatus("接続中");
      updateComposerState();
    });
    nextSocket.addEventListener("message", (event) => {
      try { handleServerMessage(JSON.parse(event.data)); } catch (_error) { /* Ignore malformed frames. */ }
    });
    nextSocket.addEventListener("close", () => {
      if (socket !== nextSocket) return;
      socket = null;
      pendingRequestId = null;
      setSyncStatus("接続が切れました");
      updateComposerState();
      scheduleReconnect();
    });
    nextSocket.addEventListener("error", () => {
      setSyncStatus("接続できません");
      updateComposerState();
    });
  }

  function openComposer() {
    const connected = socket && socket.readyState === WebSocket.OPEN;
    setComposerMessage(!signalUrl ? "サーバー未設定" : connected ? "" : "接続中");
    composeLayer.hidden = false;
    feedBag.classList.add("is-open");
    updateComposerState();
    window.requestAnimationFrame(() => messageInput.focus());
  }

  function closeComposer() {
    composeLayer.hidden = true;
    feedBag.classList.remove("is-open");
    feedBag.focus();
  }

  function submitFeed(event) {
    event.preventDefault();
    const text = messageInput.value.trim();
    if (!text || text.length > MAX_TEXT_LENGTH || !socket || socket.readyState !== WebSocket.OPEN || pendingRequestId) return;

    const requestId = createId();
    pendingRequestId = requestId;
    setComposerMessage("送信中");
    updateComposerState();
    try {
      socket.send(JSON.stringify({ type: "feed", requestId, text }));
    } catch (_error) {
      pendingRequestId = null;
      setComposerMessage("送信できませんでした。");
      updateComposerState();
    }
  }

  function bindComposer() {
    feedBag.addEventListener("click", openComposer);
    composeForm.addEventListener("submit", submitFeed);
    messageInput.addEventListener("input", updateComposerState);
    composeLayer.addEventListener("click", (event) => {
      if (event.target && event.target.hasAttribute("data-close-composer")) closeComposer();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !composeLayer.hidden) closeComposer();
    });
  }

  function start() {
    if (!mountHtmlInCanvas()) return;
    ensureFounder();
    renderSchools();
    bindComposer();
    updateComposerState();
    if (signalUrl) connectToServer();
    else setSyncStatus("サーバー未設定");
  }

  window.addEventListener("online", () => {
    if (signalUrl && (!socket || socket.readyState !== WebSocket.OPEN)) connectToServer();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted || document.documentElement.dataset.renderer !== "html-in-canvas") return;
    renderSchools();
    connectToServer();
  });
  window.addEventListener("pagehide", () => {
    if (reconnectTimer) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (expiryTimer) window.clearTimeout(expiryTimer);
    if (animationFrame !== null) window.cancelAnimationFrame(animationFrame);
    animationFrame = null;
    for (const event of feedEvents.values()) finishFeed(event);
    if (socket) {
      const closing = socket;
      socket = null;
      pendingRequestId = null;
      try { closing.close(1000, "page hidden"); } catch (_error) { /* Already closed. */ }
    }
  });

  start();
})();
