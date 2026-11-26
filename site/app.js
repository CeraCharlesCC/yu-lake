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
  let socket = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let pendingRequestId = null;
  let serverClockOffset = 0;
  let canvas = null;
  let canvasContext = null;
  let pixelRatio = 1;
  let canvasPaintTimer = null;
  let expiryTimer = null;
  const feedEchoTimers = new Map();
  const MAX_FEED_ECHOES = 10;
  const FEED_ECHO_LIFETIME = 8000;

  const SPECIES = Object.freeze({
    yu: ["ゆ", "ゅ"],
    shii: ["し", "ぃ"],
    paper: ["う", "ゝ"]
  });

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

    function drawPaper() {
      try {
        const rect = canvas.getBoundingClientRect();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        context.drawElementImage(paper, 0, 0);
      } catch (_error) {
        // A drawable snapshot may not be ready until the next paint event.
      }
    }

    function resizeCanvas() {
      const rect = canvas.getBoundingClientRect();
      pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(rect.width * pixelRatio));
      const height = Math.max(1, Math.round(rect.height * pixelRatio));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      if (typeof canvas.requestPaint === "function") canvas.requestPaint();
      else window.requestAnimationFrame(drawPaper);
    }

    canvas.addEventListener("paint", drawPaper);
    window.addEventListener("resize", resizeCanvas, { passive: true });
    if (typeof ResizeObserver === "function") new ResizeObserver(resizeCanvas).observe(stage);

    document.documentElement.dataset.renderer = "html-in-canvas";
    window.requestAnimationFrame(resizeCanvas);
    return true;
  }

  function requestCanvasPaint() {
    if (!canvas || !canvasContext) return;
    if (typeof canvas.requestPaint === "function") canvas.requestPaint();
  }

  function hash32(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function clientLayout(school) {
    const seed = hash32(school.id + ":" + peerId);
    const x = 7 + (seed % 7600) / 100;
    const y = 9 + ((seed >>> 8) % 7300) / 100;
    const direction = (seed & 1) === 0 ? 1 : -1;
    const driftX = direction * (18 + ((seed >>> 5) % 48));
    const driftY = ((seed >>> 13) % 35) - 17;
    const duration = 18 + ((seed >>> 17) % 1800) / 100;
    const delay = -((seed >>> 3) % 1200) / 100;
    return { seed, x, y, driftX, driftY, duration, delay };
  }

  function normalizeSchool(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.id !== "string" || raw.id.length > 100) return null;
    if (!Object.prototype.hasOwnProperty.call(SPECIES, raw.species)) return null;
    const bornAt = Number(raw.bornAt);
    if (raw.id === FOUNDER_ID) {
      return {
        id: FOUNDER_ID,
        species: "yu",
        count: 1,
        size: 1.12,
        bornAt: Number.isFinite(bornAt) ? bornAt : 0,
        expiresAt: null,
        permanent: true
      };
    }
    const count = Math.max(1, Math.min(8, Math.floor(Number(raw.count) || 1)));
    const size = Math.max(0.55, Math.min(1.6, Number(raw.size) || 1));
    const expiresAt = Number(raw.expiresAt);
    if (!Number.isFinite(bornAt) || !Number.isFinite(expiresAt) || expiresAt <= bornAt) return null;
    return { id: raw.id, ancestorId: FOUNDER_ID, species: raw.species, count, size, bornAt, expiresAt };
  }

  function ensureFounder() {
    if (schools.has(FOUNDER_ID)) return;
    schools.set(FOUNDER_ID, {
      id: FOUNDER_ID,
      species: "yu",
      count: 1,
      size: 1.12,
      bornAt: 0,
      expiresAt: null,
      permanent: true
    });
  }

  function formatSchool(school, now) {
    const layout = clientLayout(school);
    const permanent = school.id === FOUNDER_ID;
    const life = permanent ? 1 : Math.max(1, school.expiresAt - school.bornAt);
    const remaining = permanent ? 1 : Math.max(0, Math.min(1, (school.expiresAt - now) / life));
    const element = document.createElement("div");
    element.className = "school school--" + school.species;
    if (permanent) element.classList.add("school--founder");
    element.setAttribute("aria-hidden", "true");
    element.style.left = layout.x + "%";
    element.style.top = layout.y + "%";
    element.style.setProperty("--drift-x", layout.driftX + "px");
    element.style.setProperty("--drift-y", layout.driftY + "px");
    element.style.setProperty("--swim-duration", layout.duration + "s");
    element.style.setProperty("--swim-delay", layout.delay + "s");
    element.style.setProperty("--school-size", String(school.size));
    element.style.setProperty("--school-opacity", String(permanent ? 0.96 : 0.3 + remaining * 0.5));
    const baseFontSize = permanent ? 27 : window.matchMedia("(max-width: 600px)").matches ? 18 : 21;
    element.style.setProperty("--school-font-size", baseFontSize * school.size + "px");
    element.style.setProperty("--school-gap", 3 * school.size + "px");
    if (!permanent) element.style.setProperty("--life-remaining", Math.max(0.1, school.expiresAt - now) / 1000 + "s");

    const glyphs = SPECIES[school.species];
    for (let index = 0; index < school.count; index += 1) {
      const fish = document.createElement("span");
      fish.className = "school__fish";
      fish.textContent = glyphs[(layout.seed + index) % glyphs.length];
      fish.style.setProperty("--fish-delay", (index * -0.37) + "s");
      fish.style.setProperty("--fish-nudge", ((index % 3) - 1) * 3 + "px");
      fish.style.setProperty("--arrival-delay", (index * 85) + "ms");
      element.append(fish);
    }
    return element;
  }

  function scheduleExpiry() {
    if (expiryTimer) window.clearTimeout(expiryTimer);
    expiryTimer = null;
    const expiringSchools = Array.from(schools.values()).filter((school) => school.id !== FOUNDER_ID);
    if (expiringSchools.length === 0) return;
    const nextExpiry = Math.min(...expiringSchools.map((school) => school.expiresAt));
    const delay = Math.max(100, Math.min(2147483000, nextExpiry - (Date.now() + serverClockOffset) + 50));
    expiryTimer = window.setTimeout(() => {
      renderSchools();
    }, delay);
  }

  function updateCanvasAnimation() {
    if (canvasPaintTimer) {
      window.clearInterval(canvasPaintTimer);
      canvasPaintTimer = null;
    }
    if (canvas && (schools.size > 0 || feedEchoes.childElementCount > 0)) {
      canvasPaintTimer = window.setInterval(requestCanvasPaint, 50);
    }
  }

  function renderFeedEvent(payload) {
    if (typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > MAX_TEXT_LENGTH) return;
    if (typeof payload.schoolId !== "string" || payload.schoolId.length > 100) return;

    const seed = hash32(payload.schoolId + ":feed:" + peerId);
    const echo = document.createElement("div");
    echo.className = "feed-echo";
    echo.setAttribute("aria-hidden", "true");
    echo.textContent = payload.text;
    echo.style.left = (6 + (seed % 4500) / 100) + "%";
    echo.style.top = (8 + ((seed >>> 8) % 6000) / 100) + "%";
    feedEchoes.append(echo);

    while (feedEchoes.childElementCount > MAX_FEED_ECHOES) {
      const oldest = feedEchoes.firstElementChild;
      const timer = feedEchoTimers.get(oldest);
      if (timer) window.clearTimeout(timer);
      feedEchoTimers.delete(oldest);
      oldest.remove();
    }

    const timer = window.setTimeout(() => {
      echo.remove();
      feedEchoTimers.delete(echo);
      updateCanvasAnimation();
      requestCanvasPaint();
    }, FEED_ECHO_LIFETIME);
    feedEchoTimers.set(echo, timer);
    updateCanvasAnimation();
    requestCanvasPaint();
  }

  function renderSchools() {
    const now = Date.now() + serverClockOffset;
    for (const [id, school] of schools) {
      if (id !== FOUNDER_ID && school.expiresAt <= now) schools.delete(id);
    }

    const ordered = Array.from(schools.values()).sort((a, b) => a.bornAt - b.bornAt);
    aquarium.replaceChildren();
    if (ordered.length > 0) {
      const fragment = document.createDocumentFragment();
      ordered.forEach((school) => fragment.append(formatSchool(school, now)));
      aquarium.append(fragment);
    }

    scheduleExpiry();
    updateCanvasAnimation();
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
  window.addEventListener("pagehide", () => {
    if (reconnectTimer) window.clearTimeout(reconnectTimer);
    if (expiryTimer) window.clearTimeout(expiryTimer);
    if (canvasPaintTimer) window.clearInterval(canvasPaintTimer);
    feedEchoTimers.forEach((timer) => window.clearTimeout(timer));
    feedEchoTimers.clear();
    if (socket) {
      try { socket.close(1000, "page hidden"); } catch (_error) { /* Already closed. */ }
    }
  });

  start();
})();
