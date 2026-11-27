import { FEED_TIMING, FEED_LEAD_MS, WORLD, clamp, hash32, facingPose, schoolPosition, feedPoint, planFeed, feedPhase, parentPosition, newbornPosition } from "./motion.js";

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
  const reservations = new Map();
  let socket = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let pendingRequestId = null;
  let serverClockOffset = Date.now() - performance.now();
  let lastServerNow = -Infinity;
  let clockSynced = false;
  let canvas = null;
  let canvasContext = null;
  let pixelRatio = 1;
  let animationFrame = null;
  let viewport = { width: 1, height: 1 };
  let drawPaper = null;
  let expiryTimer = null;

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

  // State frames already contain serverTime; no additional clock requests.
  // Do not rewind completed visual phases when network jitter changes the offset.
  const serverNow = () => (lastServerNow = Math.max(lastServerNow, performance.now() + serverClockOffset));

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

  function appendSchoolFish(record, newborn, age = 0) {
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
    fish.style.setProperty("--arrival-delay", newborn ? (index * 135 - age) + "ms" : "0ms");
    if (newborn) {
      fish.classList.add("school__fish--newborn");
      fish.addEventListener("animationend", (event) => {
        if (event.animationName === "fish-unfold") fish.classList.remove("school__fish--newborn");
      });
    }
    record.element.append(fish);
  }

  function createSchoolElement(school, birth = null, now = serverNow()) {
    const seed = hash32(school.id);
    const element = document.createElement("div");
    element.className = "school" + (school.permanent ? " school--founder" : "");
    element.setAttribute("aria-hidden", "true");
    const base = school.permanent ? 35 : window.matchMedia("(max-width: 600px)").matches ? 21 : 24;
    element.style.setProperty("--school-font-size", base * school.size + "px");
    element.style.setProperty("--school-hue", 154 + seed % 38);
    const cache = {};
    const position = schoolPosition(school, now, cache);
    const point = birth ? newbornPosition(birth, position, now) : position;
    const record = { element, seed, cache, ...point, facing: null, facingAt: null, phase: null, eventId: null };
    const age = birth ? now - birth.birthAt : 0;
    for (let index = 0; index < school.count; index += 1) appendSchoolFish(record, Boolean(birth) && age < 2000, age);
    schoolElements.set(school.id, record);
    aquarium.append(element);
    placeSchool(record);
    return record;
  }

  function placeSchool(record) {
    const { width, height } = lakeBounds();
    // Pixel translations avoid a left/top layout change on every display frame.
    record.element.style.setProperty("--school-x", (record.x * width).toFixed(2) + "px");
    record.element.style.setProperty("--school-y", (record.y * height).toFixed(2) + "px");
  }

  function orientSchool(record, now) {
    if (record.heading === null) return;
    const elapsed = record.facingAt === null ? 0 : now - record.facingAt;
    record.facing = facingPose(record.facing, record.heading, elapsed);
    record.facingAt = now;
    record.element.style.setProperty("--fish-heading", record.facing.angle.toFixed(5) + "rad");
    record.element.style.setProperty("--fish-flank", record.facing.flank.toFixed(4));
  }

  function scheduleExpiry() {
    if (expiryTimer) window.clearTimeout(expiryTimer);
    expiryTimer = null;
    const expiring = Array.from(schools.values()).filter((school) => !school.permanent);
    if (!expiring.length) return;
    const delay = Math.max(100, Math.min(...expiring.map((school) => school.expiresAt)) - serverNow() + 50);
    expiryTimer = window.setTimeout(renderSchools, delay);
  }

  function renderFeedEvent(payload) {
    if (typeof payload.text !== "string" || !payload.text.trim() || Array.from(payload.text).length > MAX_TEXT_LENGTH) return;
    if (typeof payload.schoolId !== "string" || payload.schoolId.length > 100 || payload.schoolId === FOUNDER_ID) return;
    if (feedEvents.has(payload.schoolId) || schoolElements.has(payload.schoolId)) return;
    if (!Number.isFinite(payload.createdAt)) return;
    const startAt = Number.isFinite(payload.startAt) ? payload.startAt : payload.createdAt + FEED_LEAD_MS;
    const point = feedPoint(payload.schoolId);
    const echo = document.createElement("div");
    echo.className = "feed-echo";
    echo.setAttribute("aria-hidden", "true");
    echo.hidden = true;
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
      schoolId: payload.schoolId, parentId: payload.parentId, createdAt: payload.createdAt,
      startAt, element: echo, plan: null, phase: null
    });
  }

  // The server sends the event immediately before the state containing its child.
  // Plan once against that shared snapshot, never against a local render frame.
  function scheduleFeeds(now) {
    for (const event of feedEvents.values()) {
      if (event.plan || !schools.has(event.schoolId)) continue;
      for (const [id, plan] of reservations) {
        if (plan.endAt <= event.startAt) reservations.delete(id);
      }
      event.plan = planFeed(event, schools, reservations.values());
      if (event.plan) reservations.set(event.schoolId, event.plan);
      if (!event.plan || event.plan.endAt <= now) {
        event.element.remove();
        feedEvents.delete(event.schoolId);
      }
    }
  }

  function advanceFeeds(now) {
    const parents = new Map();
    const births = new Map();
    for (const event of feedEvents.values()) {
      const plan = event.plan;
      if (!plan) {
        if (now > event.startAt + FEED_TIMING.waitingTimeout) {
          event.element.remove();
          feedEvents.delete(event.schoolId);
        }
        continue;
      }
      const phase = feedPhase(plan, now);
      if (phase === "done") {
        event.element.remove();
        feedEvents.delete(event.schoolId);
        continue;
      }
      if (!schools.has(event.schoolId)) event.element.remove();
      if (phase !== event.phase) {
        event.phase = phase;
        if (phase === "rest" || phase === "return") event.element.remove();
        else if (phase !== "queued") {
          event.element.hidden = false;
          event.element.classList.toggle("feed-echo--noticed", phase !== "notice");
          event.element.classList.toggle("feed-echo--eaten", phase === "eating");
          event.element.style.setProperty("--settle-delay", -Math.max(0, now - plan.startAt) + "ms");
          if (phase === "eating") event.element.style.setProperty("--phase-delay", -(now - plan.eatAt) + "ms");
        }
      }
      if (phase !== "queued" && phase !== "notice") parents.set(plan.parentId, { plan, phase });
      if (phase === "return") births.set(plan.schoolId, plan);
    }
    // A late frame may skip the entire birth animation; create the fish at its
    // current baseline position instead of replaying the missed event.
    for (const school of schools.values()) {
      const event = feedEvents.get(school.id);
      if (!schoolElements.has(school.id) && (!event || births.has(school.id))) {
        createSchoolElement(school, births.get(school.id), now);
      }
    }
    return { parents, births };
  }

  function updateParentStyle(record, animation, now) {
    const phase = animation?.phase;
    const eventId = animation?.plan.schoolId;
    if (record.phase === phase && record.eventId === eventId) return;
    record.phase = phase;
    record.eventId = eventId;
    for (const [name, value] of [["seeking", "approach"], ["inspecting", "inspect"], ["feeding", "eating"], ["resting", "rest"]]) {
      record.element.classList.toggle("school--" + name, phase === value);
    }
    const plan = animation?.plan;
    const at = phase === "inspect" ? plan.inspectAt : phase === "eating" ? plan.eatAt : phase === "rest" ? plan.restAt : now;
    record.element.style.setProperty("--phase-delay", -(now - at) + "ms");
  }

  function animate(now) {
    animationFrame = window.requestAnimationFrame(animate);
    const time = serverNow();
    const { parents, births } = advanceFeeds(time);
    for (const [id, record] of schoolElements) {
      const school = schools.get(id);
      if (!school) continue;
      const base = schoolPosition(school, time, record.cache);
      const animation = parents.get(id);
      const birth = births.get(id);
      const point = animation ? parentPosition(animation.plan, base, time) : birth ? newbornPosition(birth, base, time) : base;
      const heading = Math.atan2(Math.sin(point.heading) * viewport.height / WORLD.height,
        Math.cos(point.heading) * viewport.width / WORLD.width);
      Object.assign(record, point, { heading });
      placeSchool(record);
      record.element.style.setProperty("--wake-angle", heading + "rad");
      updateParentStyle(record, animation, time);
      orientSchool(record, now);
      if (!school.permanent) {
        const remaining = clamp((school.expiresAt - time) / (school.expiresAt - school.bornAt), 0, 1);
        const opacity = Math.min(0.88, remaining * 4.4).toFixed(3);
        if (record.element.style.opacity !== opacity) record.element.style.opacity = opacity;
      }
    }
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
    scheduleFeeds(now);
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

    const isSnapshot = payload.type === "state" && Array.isArray(payload.schools);
    const isDelta = payload.type === "state-delta" && Array.isArray(payload.upserted) && Array.isArray(payload.removed);
    if (isSnapshot || isDelta) {
      if (Number.isFinite(Number(payload.serverTime))) {
        serverClockOffset = Number(payload.serverTime) - performance.now();
        if (!clockSynced) {
          lastServerNow = -Infinity;
          clockSynced = true;
        }
      }
      if (isSnapshot) schools.clear();
      else for (const id of payload.removed) schools.delete(id);
      const upserted = isSnapshot ? payload.schools : payload.upserted;
      upserted.forEach((rawSchool) => {
        const school = normalizeSchool(rawSchool);
        if (school && (school.id === FOUNDER_ID || school.expiresAt > serverNow())) schools.set(school.id, school);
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
    for (const event of feedEvents.values()) event.element.remove();
    feedEvents.clear();
    reservations.clear();
    if (socket) {
      const closing = socket;
      socket = null;
      pendingRequestId = null;
      try { closing.close(1000, "page hidden"); } catch (_error) { /* Already closed. */ }
    }
  });

  start();
})();
