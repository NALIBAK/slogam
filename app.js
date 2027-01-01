/* ==========================================================================
   Slogam — Kuñcitāṅghri Stavam Reader, Recorder & Proofreading Client
   No Read Aloud / TTS anywhere: Play appears ONLY when a real teacher audio exists.
   ========================================================================== */

(function () {
  "use strict";

  const S = window.SlogamShared;
  const {
    escapeHtml, safeStatus, formatTime, showToast, apiCall,
    blobToBase64, base64ToBlobUrl, withBusy, observeHeaderHeight, initBackToTop,
    initPWA, createProofreadModal, setOnAuthExpired, MAX_AUDIO_BYTES
  } = S;

  const SCRIPTS = [
    { key: "deva", label: "देवनागरी", lang: "sa", name: "Devanagari" },
    { key: "grantha", label: "𑌗𑍍𑌰𑌨𑍍𑌥", lang: "sa-Gran", name: "Grantha" },
    { key: "tamil", label: "தமிழ்", lang: "ta", name: "Tamil" },
    { key: "iast", label: "English", lang: "en", name: "English (IAST)" },
  ];

  const SPEEDS = [0.75, 1, 1.25];
  const PAGE_STEP = 20;
  const BASE_STORAGE_KEY = "kunchitanghri_state_v2";
  const DB_NAME = "kunchitanghri_media_v2";
  const DB_STORE = "blobs";

  let DATA = null;
  let cloudMode = false;
  let currentUser = null;
  let teacherAudios = [];
  let studentRequests = [];
  let selectedMasterAudio = new Map();

  const teacherAudioCache = new Map();
  const recordedBlobs = new Map();
  const speeds = new Map();

  let activeAudio = null;
  let activeCompareCancel = null;
  let activeRecorder = null;
  let proofreadModal = null;

  const isStaff = () => Boolean(currentUser && (currentUser.role === "admin" || currentUser.role === "teacher"));
  const storageKeyForUser = () => currentUser ? `${BASE_STORAGE_KEY}:${currentUser.email}` : BASE_STORAGE_KEY;
  const idbKey = (prefix, key) => currentUser ? `${prefix}:${currentUser.email}:${key}` : `${prefix}:local:${key}`;

  const defaultState = () => ({ globalScript: "deva", cardScripts: {}, bookmarks: {}, status: {}, gridMode: false });
  let state = defaultState();

  function loadState() {
    try {
      const raw = localStorage.getItem(storageKeyForUser());
      state = raw ? { ...defaultState(), ...JSON.parse(raw) } : defaultState();
    } catch { state = defaultState(); }
  }
  function saveState() {
    try { localStorage.setItem(storageKeyForUser(), JSON.stringify(state)); } catch {}
  }

  let activeFilter = "all";
  let searchQuery = "";
  let visibleLimit = PAGE_STEP;

  /* ------------------------------------------------------------------------
     IndexedDB (Private student recordings on device, namespaced by email)
     ------------------------------------------------------------------------ */
  let dbPromise = null;
  function openMediaDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!("indexedDB" in window)) return resolve(null);
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
    return dbPromise;
  }

  async function idbPut(id, val) {
    const db = await openMediaDB();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).put(val, id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
  }

  async function idbDelete(id) {
    const db = await openMediaDB();
    if (!db) return;
    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, "readwrite");
      tx.objectStore(DB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function hydrateMediaFromDB() {
    recordedBlobs.forEach((v) => { if (v.url) URL.revokeObjectURL(v.url); });
    recordedBlobs.clear();

    const db = await openMediaDB();
    if (!db) return;
    const recPrefix = currentUser ? `rec:${currentUser.email}:` : "rec:local:";

    return new Promise((resolve) => {
      const tx = db.transaction(DB_STORE, "readonly");
      const req = tx.objectStore(DB_STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          if (DATA) {
            updateCounts();
            for (const key of recordedBlobs.keys()) refreshCardStudio(key);
          }
          return resolve();
        }
        const id = String(cursor.key);
        const val = cursor.value;
        if (val && val.blob && id.startsWith(recPrefix)) {
          recordedBlobs.set(id.slice(recPrefix.length), { ...val, url: URL.createObjectURL(val.blob) });
        }
        cursor.continue();
      };
      req.onerror = () => resolve();
    });
  }

  /* ------------------------------------------------------------------------
     DOM References
     ------------------------------------------------------------------------ */
  const elAuthGate = document.getElementById("auth-gate");
  const elAuthSpinner = document.getElementById("auth-spinner");
  const elAuthTitle = document.getElementById("auth-title");
  const elAuthMsg = document.getElementById("auth-message");
  const elAuthEmailBox = document.getElementById("auth-email-box");
  const elAuthEmailVal = document.getElementById("auth-email-val");
  const elSignInMount = document.getElementById("google-signin-mount");
  const elAuthActions = document.getElementById("auth-actions");
  const elStudentApp = document.getElementById("student-app");

  const elFeed = document.getElementById("sloka-feed");
  const elInvocation = document.getElementById("invocation-mount");
  const elColophon = document.getElementById("colophon-mount");
  const elSummary = document.getElementById("feed-summary");
  const elResetFilters = document.getElementById("reset-filters-btn");
  const elLoadMoreWrap = document.getElementById("load-more-wrap");
  const elLoadMoreBtn = document.getElementById("load-more-btn");
  const elLoadAllBtn = document.getElementById("load-all-btn");
  const elSearchForm = document.getElementById("search-form");
  const elSearchInput = document.getElementById("search-input");
  const elJumpInput = document.getElementById("jump-input");
  const elLayoutToggle = document.getElementById("layout-toggle");
  const elLayoutLabel = document.getElementById("layout-toggle-label");
  const elDialog = document.getElementById("progress-dialog");
  const elAccessBanner = document.getElementById("access-banner");

  function showAuthGate(title, message, opts = {}) {
    elStudentApp.classList.add("hidden");
    elAuthGate.classList.remove("hidden");
    elAuthSpinner.classList.toggle("hidden", !opts.loading);
    elAuthTitle.textContent = title;
    elAuthMsg.textContent = message;
    elAuthEmailBox.classList.toggle("hidden", !opts.email);
    if (opts.email) elAuthEmailVal.textContent = opts.email;
    elAuthActions.classList.toggle("hidden", !opts.showSignOut);
  }

  setOnAuthExpired((msg) => {
    S.clearToken();
    showAuthGate("Session Expired", msg, { showSignOut: false });
    S.initGoogleSignInButton(elSignInMount, (tok) => bootCloud(tok), (err) => showAuthGate("Sign-In Error", err));
  });

  async function bootCloud(idTokenOverride) {
    showAuthGate("Slogam", "Signing in…", { loading: true });
    try {
      const res = await apiCall("getBootstrap", {}, idTokenOverride);
      if (!res.ok) {
        if (["INVALID_TOKEN", "TOKEN_EXPIRED", "MISSING_TOKEN"].includes(res.error)) {
          S.clearToken();
          showAuthGate("Slogam", res.message || "Sign in with your approved Gmail.", { showSignOut: false });
          S.initGoogleSignInButton(elSignInMount, (tok) => bootCloud(tok), (err) => showAuthGate("Sign-In Error", err));
          return;
        }
        showAuthGate(
          res.error === "PAUSED" ? "Access Paused" : "Access Required",
          res.message || "Send your Gmail to your teacher.",
          { email: res.email || "", showSignOut: true }
        );
        return;
      }

      currentUser = res.user;
      loadState();
      teacherAudios = res.teacherAudios || [];
      studentRequests = res.requests || [];
      DATA = {
        title: res.meta.title,
        author: res.meta.author,
        invocation: res.invocation,
        colophon: res.colophon,
        verses: res.verses || [],
      };

      state.status = {};
      state.bookmarks = {};
      Object.entries(res.progress || {}).forEach(([n, p]) => {
        if (p.status) state.status[n] = p.status;
        if (p.bookmarked) state.bookmarks[n] = true;
      });
      saveState();

      elAuthGate.classList.add("hidden");
      elStudentApp.classList.remove("hidden");
      document.getElementById("student-signout-btn").classList.remove("hidden");
      document.getElementById("clear-marks-btn").textContent = "Sync";
      const panelLink = document.getElementById("teacher-panel-link");
      panelLink.classList.toggle("hidden", !isStaff());
      panelLink.textContent = currentUser.role === "admin" ? "Admin" : "Teacher";
      document.getElementById("brand-sub-text").textContent = `Kuñcitāṅghri Stavam · ${currentUser.role === "admin" ? "Admin" : currentUser.role === "teacher" ? "Teacher" : `1–${currentUser.unlocked_up_to}`}`;
      elJumpInput.placeholder = `# 1–${currentUser.unlocked_up_to}`;

      const reqCount = countOpenRequests();
      if (!isStaff()) {
        elAccessBanner.classList.remove("hidden");
        elAccessBanner.innerHTML = `<span>Ślokas <strong>1–${currentUser.unlocked_up_to}</strong> / 315${currentUser.teacher_name ? ` · ${escapeHtml(currentUser.teacher_name)}` : ""}${reqCount > 0 ? ` · <strong>${reqCount} requested</strong>` : ""}</span>`;
      } else {
        elAccessBanner.classList.add("hidden");
      }

      syncGlobalScriptChips();
      applyLayoutMode();
      renderSpecialCards();
      renderFeed();
      observeHeaderHeight();
      await hydrateMediaFromDB();
    } catch (err) {
      showAuthGate("Connection Error", err.message, { showSignOut: true });
    }
  }

  function bootLocalPreview() {
    DATA = window.SLOKAM_DATA || null;
    loadState();
    if (!DATA || !Array.isArray(DATA.verses)) {
      showAuthGate("Slogam", "Backend configuration missing.", { showSignOut: false });
      return;
    }
    elAuthGate.classList.add("hidden");
    elStudentApp.classList.remove("hidden");
    elAccessBanner.classList.add("hidden");
    syncGlobalScriptChips();
    applyLayoutMode();
    renderSpecialCards();
    renderFeed();
    observeHeaderHeight();
    hydrateMediaFromDB();
  }

  function syncGlobalScriptChips() {
    document.querySelectorAll("[data-global-script]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.globalScript === state.globalScript));
    });
  }

  /* ------------------------------------------------------------------------
     Lookups
     ------------------------------------------------------------------------ */
  const getScriptFor = (key) => state.cardScripts[key] || state.globalScript || "deva";

  function getVerseDataByKey(key) {
    if (!DATA) return null;
    if (key === "inv") return DATA.invocation;
    if (key === "colo") return DATA.colophon;
    return DATA.verses.find((v) => v.n === Number(key)) || null;
  }

  function getMasterAudiosForSloka(n) {
    return teacherAudios.filter((a) => Number(a.sloka_n) === Number(n));
  }

  function getActiveMasterAudio(key) {
    const slokaN = key === "inv" ? 0 : Number(key);
    const list = getMasterAudiosForSloka(slokaN);
    if (list.length === 0) return null;
    const chosenId = selectedMasterAudio.get(slokaN);
    return list.find((a) => a.audio_id === chosenId) || list[0];
  }

  function getLatestRequestForSloka(n) {
    const matches = studentRequests.filter((r) => Number(r.sloka_n) === Number(n));
    return matches.length ? matches[matches.length - 1] : null;
  }

  function countOpenRequests() {
    if (!DATA) return 0;
    return DATA.verses.filter((v) => {
      const req = getLatestRequestForSloka(v.n);
      return req && (req.status === "requested" || req.status === "rerecord");
    }).length;
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */
  function cornerSvg(pos) {
    return `<svg class="corner corner--${pos}" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2 16V4a2 2 0 0 1 2-2h12" /><path d="M6 12V6h6" /><circle cx="6" cy="6" r="1.4" fill="currentColor" stroke="none" /><path d="M10 2c2 4 4 6 8 8" opacity="0.7" /></svg>`;
  }

  const iconHeart = () => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z" /></svg>`;
  const iconPlay = () => `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>`;
  const iconPause = () => `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>`;
  const iconDownload = () => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
  const iconTrash = () => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>`;
  const iconCompare = () => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`;

  const renderLinesHtml = (lines) => (lines || []).map((ln) => `<span class="line">${escapeHtml(ln)}</span>`).join("");

  function buildScriptSwitcherHtml(key, activeScript) {
    return `<div class="script-switcher" role="group" aria-label="Script">
      ${SCRIPTS.map((s) => `<button type="button" class="script-btn" data-action="card-script" data-key="${key}" data-script="${s.key}" aria-pressed="${s.key === activeScript}" title="${s.name}">${s.label}</button>`).join("")}
    </div>`;
  }

  function buildRequestBannerHtml(key) {
    const req = getLatestRequestForSloka(Number(key));
    if (!req) return "";
    const rec = recordedBlobs.get(key);
    const st = safeStatus(req.status);
    if (st === "approved") {
      return `<div class="teacher-req-banner teacher-req-banner--approved">
        <div class="teacher-req-banner__row"><strong>✓ Approved</strong></div>
        ${req.teacher_feedback ? `<span>“${escapeHtml(req.teacher_feedback)}”</span>` : ""}
      </div>`;
    }
    if (st === "submitted") {
      return `<div class="teacher-req-banner teacher-req-banner--submitted">
        <div class="teacher-req-banner__row"><strong>Sent for review</strong></div>
        ${rec ? `<button type="button" class="studio-btn studio-btn--ghost" data-action="send-to-teacher" data-key="${key}" data-req-id="${escapeHtml(req.req_id)}">Re-send</button>` : ""}
      </div>`;
    }
    return `<div class="teacher-req-banner">
      <div class="teacher-req-banner__row">
        <strong>${st === "rerecord" ? "Re-record requested" : "Audio requested"}</strong>
        ${rec ? `<button type="button" class="studio-btn studio-btn--submit" data-action="send-to-teacher" data-key="${key}" data-req-id="${escapeHtml(req.req_id)}">Send</button>` : ""}
      </div>
      ${req.teacher_note ? `<span>${escapeHtml(req.teacher_note)}</span>` : ""}
      ${req.teacher_feedback ? `<span>“${escapeHtml(req.teacher_feedback)}”</span>` : ""}
    </div>`;
  }

  function buildMasterChipsHtml(key) {
    const slokaN = key === "inv" ? 0 : Number(key);
    const list = getMasterAudiosForSloka(slokaN);
    if (list.length <= 1) return "";
    const active = getActiveMasterAudio(key);
    return `<div class="audio-chip-row" role="group" aria-label="Recordings">
      ${list.map((a, idx) => `<button type="button" class="chip" data-action="select-master" data-key="${key}" data-audio-id="${escapeHtml(a.audio_id)}" aria-pressed="${active && active.audio_id === a.audio_id}">${escapeHtml(a.title || `Audio ${idx + 1}`)}</button>`).join("")}
    </div>`;
  }

  function buildStudioHtml(key, listenOnly = false) {
    const master = getActiveMasterAudio(key); // ONLY real teacher recordings!
    const hasMaster = Boolean(master);
    const rec = recordedBlobs.get(key);
    const req = listenOnly ? null : getLatestRequestForSloka(Number(key));
    const hasOpenReq = req && (req.status === "requested" || req.status === "rerecord" || req.status === "submitted");
    const speed = speeds.get(key) || 1;
    const isRecActive = activeRecorder && activeRecorder.key === key;
    const isPlayingRef = activeAudio && activeAudio.key === key && activeAudio.kind === "ref";
    const isPlayingRec = activeAudio && activeAudio.key === key && activeAudio.kind === "rec";

    // On listen-only Invocation card with no master audio, show nothing
    if (listenOnly && !hasMaster) return "";

    return `<div class="studio-box" data-studio-for="${key}">
      ${!listenOnly ? buildRequestBannerHtml(key) : ""}
      ${hasMaster ? `
        ${buildMasterChipsHtml(key)}
        <div class="studio-row">
          <span class="studio-label">Audio</span>
          <button type="button" class="studio-btn studio-btn--play" data-action="play-ref" data-key="${key}" aria-label="${isPlayingRef ? "Stop" : "Play"}">${isPlayingRef ? iconPause() : iconPlay()}<span>${isPlayingRef ? "Stop" : "Play"}</span></button>
          <div class="audio-track">
            <input type="range" class="seek-slider" min="0" max="100" value="0" data-seek="ref:${key}" aria-label="Seek audio" />
            <span class="time-code" data-time="ref:${key}">${formatTime(master.duration)}</span>
          </div>
          <button type="button" class="studio-btn speed-btn" data-action="cycle-speed" data-key="${key}" title="Speed">${speed}×</button>
        </div>
      ` : ""}
      ${hasMaster && !listenOnly ? `<div class="studio-divider"></div>` : ""}
      ${!listenOnly ? `
        <div class="studio-row">
          <span class="studio-label">Record</span>
          <button type="button" class="studio-btn studio-btn--record ${isRecActive ? "is-recording" : ""}" data-action="toggle-record" data-key="${key}" aria-pressed="${isRecActive ? "true" : "false"}"><span class="rec-dot" aria-hidden="true"></span><span>${isRecActive ? "Stop" : (rec ? "Re-rec" : "Record")}</span></button>
          ${rec && !isRecActive ? `
            <button type="button" class="studio-btn" data-action="play-rec" data-key="${key}">${isPlayingRec ? iconPause() : iconPlay()}<span>${isPlayingRec ? "Stop" : "Play"}</span></button>
            <div class="audio-track"><input type="range" class="seek-slider" min="0" max="100" value="0" data-seek="rec:${key}" aria-label="Seek recording" /><span class="time-code" data-time="rec:${key}">${formatTime(rec.duration || 0)}</span></div>
            ${hasMaster ? `<button type="button" class="studio-btn studio-btn--ghost" data-action="compare" data-key="${key}" title="Compare">${iconCompare()}<span>Compare</span></button>` : ""}
            ${cloudMode && !hasOpenReq && (!req || req.status !== "approved") ? `<button type="button" class="studio-btn studio-btn--submit" data-action="send-to-teacher" data-key="${key}">Send</button>` : ""}
            <button type="button" class="studio-btn studio-btn--ghost studio-btn--icon" data-action="download-rec" data-key="${key}" title="Download" aria-label="Download">${iconDownload()}</button>
            <button type="button" class="studio-btn studio-btn--ghost studio-btn--icon" data-action="delete-rec" data-key="${key}" title="Delete" aria-label="Delete">${iconTrash()}</button>
          ` : ""}
        </div>
        ${isRecActive ? `<div class="waveform-wrap" role="status" aria-live="polite"><span class="time-code" data-rec-timer="${key}">0:00</span><div class="waveform-bars" data-wave="${key}" aria-hidden="true">${"<span></span>".repeat(16)}</div></div>` : ""}
      ` : ""}
      <p class="rec-note hidden" data-note="${key}"></p>
    </div>`;
  }

  function buildSlokaCardHtml(v, options = {}) {
    const key = options.key || String(v.n);
    const isSpecial = options.isSpecial || false;
    const badgeText = options.badgeText || `Śloka ${String(v.n).padStart(3, "0")}`;
    const activeScript = getScriptFor(key);
    const lines = v[activeScript] || v.deva;
    const langAttr = (SCRIPTS.find((s) => s.key === activeScript) || SCRIPTS[0]).lang;
    const bookmarked = !isSpecial && Boolean(state.bookmarks[v.n]);
    const st = !isSpecial ? state.status[v.n] : null;
    const hasInvAudio = key === "inv" && getMasterAudiosForSloka(0).length > 0;

    return `<article class="sloka-card" id="card-${key}" data-card-key="${key}">
      <div class="decree">
        <div class="decree__frame">
          ${cornerSvg("tl")}${cornerSvg("tr")}${cornerSvg("bl")}${cornerSvg("br")}
          <div class="decree__top">
            <span class="wax-seal"><span class="seal-dot" aria-hidden="true"></span>${escapeHtml(badgeText)}</span>
            <div class="decree__top-actions">
              ${v.verified ? `<span class="badge-state">✓</span>` : ""}
              ${st ? `<span class="badge-state" data-state-badge="${key}">${st === "memorized" ? "✓ Memorized" : "Practicing"}</span>` : ""}
              ${!isSpecial ? `<button type="button" class="heart-btn" data-action="bookmark" data-key="${key}" aria-pressed="${bookmarked}" aria-label="Save śloka ${v.n}">${iconHeart()}</button>` : ""}
            </div>
          </div>
          <div class="ornament-line" aria-hidden="true">✦</div>
          <p class="sloka-text" data-script="${activeScript}" lang="${langAttr}">${renderLinesHtml(lines)}</p>
          <div class="ornament-line ornament-line--bottom" aria-hidden="true">❖</div>
        </div>
      </div>
      <div class="card-controls">
        ${buildScriptSwitcherHtml(key, activeScript)}
        ${!isSpecial ? buildStudioHtml(key, false) : (hasInvAudio ? buildStudioHtml("inv", true) : "")}
        <div class="card-footer-row">
          ${!isSpecial ? `<div class="status-pills" role="group" aria-label="Status">
            <button type="button" class="status-pill" data-action="status" data-status="practicing" data-key="${key}" aria-pressed="${st === "practicing"}">Practicing</button>
            <button type="button" class="status-pill" data-action="status" data-status="memorized" data-key="${key}" aria-pressed="${st === "memorized"}">✓ Memorized</button>
          </div>` : `<span></span>`}
          <div class="status-pills">
            ${cloudMode && isStaff() ? `<button type="button" class="studio-btn studio-btn--ghost" data-action="edit-sloka" data-key="${key}">✎ Edit</button>` : ""}
            <button type="button" class="studio-btn studio-btn--ghost" data-action="copy" data-key="${key}">Copy</button>
          </div>
        </div>
      </div>
    </article>`;
  }

  function renderSpecialCards() {
    elInvocation.innerHTML = DATA.invocation ? buildSlokaCardHtml(DATA.invocation, { key: "inv", isSpecial: true, badgeText: "Invocation" }) : "";
    elColophon.innerHTML = DATA.colophon ? buildSlokaCardHtml(DATA.colophon, { key: "colo", isSpecial: true, badgeText: "Colophon" }) : "";
  }

  function getFilteredVerses() {
    const q = searchQuery.trim().toLowerCase();
    return DATA.verses.filter((v) => {
      if (activeFilter === "bookmarked" && !state.bookmarks[v.n]) return false;
      if (activeFilter === "recorded" && !recordedBlobs.has(String(v.n))) return false;
      if (activeFilter === "practicing" && state.status[v.n] !== "practicing") return false;
      if (activeFilter === "memorized" && state.status[v.n] !== "memorized") return false;
      if (activeFilter === "requested") {
        const req = getLatestRequestForSloka(v.n);
        if (!req || (req.status !== "requested" && req.status !== "rerecord")) return false;
      }
      if (q) {
        if (String(v.n) === q) return true;
        return [v.deva.join(" "), v.grantha.join(" "), v.tamil.join(" "), v.iast.join(" ")].join(" ").toLowerCase().includes(q);
      }
      return true;
    });
  }

  function renderFeed() {
    if (!DATA) return;
    const filtered = getFilteredVerses();
    const slice = filtered.slice(0, visibleLimit);
    if (filtered.length === 0) {
      elFeed.innerHTML = `<div class="empty-state" role="status"><h3>No results</h3><button type="button" class="btn-secondary" data-action="reset-filters">Reset</button></div>`;
      elSummary.textContent = "0 ślokas";
    } else {
      elFeed.innerHTML = slice.map((v) => buildSlokaCardHtml(v)).join("");
      elSummary.textContent = `${slice.length} / ${filtered.length}`;
    }
    elResetFilters.classList.toggle("hidden", !(activeFilter !== "all" || searchQuery.trim().length > 0));
    const remaining = filtered.length - slice.length;
    elLoadMoreWrap.classList.toggle("hidden", remaining <= 0);
    if (remaining > 0) {
      elLoadMoreBtn.textContent = `More (${Math.min(PAGE_STEP, remaining)})`;
      elLoadAllBtn.textContent = `All (${filtered.length})`;
    }
    document.getElementById("stat-shown").textContent = String(slice.length);
    updateCounts();
  }

  function updateCounts() {
    if (!DATA) return;
    const available = DATA.verses;
    const bm = available.filter((v) => Boolean(state.bookmarks[v.n])).length;
    const rec = available.filter((v) => recordedBlobs.has(String(v.n))).length;
    const prac = available.filter((v) => state.status[v.n] === "practicing").length;
    const mem = available.filter((v) => state.status[v.n] === "memorized").length;
    const reqOpen = countOpenRequests();

    document.getElementById("count-all").textContent = String(available.length);
    document.getElementById("count-requested").textContent = String(reqOpen);
    document.getElementById("count-bookmarked").textContent = String(bm);
    document.getElementById("count-recorded").textContent = String(rec);
    document.getElementById("count-practicing").textContent = String(prac);
    document.getElementById("count-memorized").textContent = String(mem);
    document.getElementById("stat-recorded").textContent = String(rec);
    document.getElementById("stat-memorized").textContent = String(mem);
    document.getElementById("header-progress-count").textContent = String(mem);

    const pct = Math.round((mem / 315) * 100);
    document.getElementById("dlg-memorized").textContent = String(mem);
    document.getElementById("dlg-practicing").textContent = String(prac);
    document.getElementById("dlg-recorded").textContent = String(rec);
    document.getElementById("dlg-bookmarked").textContent = String(bm);
    document.getElementById("dlg-progress-fill").style.width = `${pct}%`;
    document.getElementById("dlg-progress-caption").textContent = `${mem} / 315 (${pct}%)`;
  }

  function refreshCardScript(key) {
    const card = document.getElementById(`card-${key}`);
    const data = getVerseDataByKey(key);
    if (!card || !data) return;
    const activeScript = getScriptFor(key);
    const langAttr = (SCRIPTS.find((s) => s.key === activeScript) || SCRIPTS[0]).lang;
    const p = card.querySelector(".sloka-text");
    if (p) {
      p.style.opacity = "0.25";
      setTimeout(() => {
        p.dataset.script = activeScript;
        p.setAttribute("lang", langAttr);
        p.innerHTML = renderLinesHtml(data[activeScript] || data.deva);
        p.style.opacity = "1";
      }, 90);
    }
    card.querySelectorAll("[data-action='card-script']").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.script === activeScript));
    });
  }

  function refreshCardStudio(key, restoreAction) {
    const existing = document.querySelector(`[data-studio-for="${CSS.escape(key)}"]`);
    if (!existing) return;
    const listenOnly = key === "inv";
    const activeEl = document.activeElement;
    const focusAction = restoreAction || (existing.contains(activeEl) && activeEl.dataset ? activeEl.dataset.action : null);
    existing.outerHTML = buildStudioHtml(key, listenOnly);
    if (focusAction) {
      const nextBtn = document.querySelector(`[data-studio-for="${CSS.escape(key)}"] [data-action="${CSS.escape(focusAction)}"]`);
      if (nextBtn) nextBtn.focus({ preventScroll: true });
    }
  }

  function setCardNote(key, msg, variant = "") {
    const note = document.querySelector(`[data-note="${CSS.escape(key)}"]`);
    if (!note) return;
    note.textContent = msg || "";
    note.className = "rec-note" + (msg ? "" : " hidden") + (variant ? ` rec-note--${variant}` : "");
  }

  async function syncProgressToServer(slokaN) {
    if (!cloudMode) return;
    try {
      await apiCall("saveProgress", { sloka_n: Number(slokaN), status: state.status[slokaN] || "", bookmarked: Boolean(state.bookmarks[slokaN]) });
    } catch {}
  }

  /* ------------------------------------------------------------------------
     Real Audio Playback (Teacher Master Audio Only) & Recorder
     ------------------------------------------------------------------------ */
  function stopAllPlayback(keepCompare = false) {
    if (!keepCompare && activeCompareCancel) { activeCompareCancel(); activeCompareCancel = null; }
    if (activeAudio) {
      const prev = activeAudio;
      activeAudio = null;
      prev.el.pause();
      prev.el.currentTime = 0;
      refreshCardStudio(prev.key);
    }
  }

  function playBlobUrl(key, url, kind, onEnded, keepCompare = false) {
    stopAllPlayback(keepCompare);
    const audio = new Audio(url);
    audio.playbackRate = speeds.get(key) || 1;
    activeAudio = { el: audio, key, kind };
    refreshCardStudio(key);

    audio.addEventListener("timeupdate", () => {
      const slider = document.querySelector(`[data-seek="${CSS.escape(kind)}:${CSS.escape(key)}"]`);
      const tm = document.querySelector(`[data-time="${CSS.escape(kind)}:${CSS.escape(key)}"]`);
      const fallbackDur = kind === "rec" ? (recordedBlobs.get(key)?.duration || 0) : (getActiveMasterAudio(key)?.duration || 0);
      const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : fallbackDur;
      if (slider && dur > 0) slider.value = String(Math.min(100, Math.round((audio.currentTime / dur) * 100)));
      if (tm) tm.textContent = `${formatTime(audio.currentTime)} / ${formatTime(dur)}`;
    });

    audio.addEventListener("ended", () => {
      if (activeAudio && activeAudio.el === audio) activeAudio = null;
      refreshCardStudio(key);
      if (typeof onEnded === "function") onEnded();
    });

    audio.play().catch((err) => {
      if (activeAudio && activeAudio.el === audio) activeAudio = null;
      refreshCardStudio(key);
      setCardNote(key, err.message, "err");
      if (keepCompare) activeCompareCancel = null;
    });
  }

  async function resolveMasterUrl(key) {
    const master = getActiveMasterAudio(key);
    if (!master) return null;
    if (teacherAudioCache.has(master.audio_id)) return teacherAudioCache.get(master.audio_id);
    setCardNote(key, "Loading audio…");
    const res = await apiCall("getTeacherAudio", { audio_id: master.audio_id });
    if (!res.ok) throw new Error(res.message || "Audio unavailable.");
    const { url } = base64ToBlobUrl(res.audio_base64, res.mime_type);
    teacherAudioCache.set(master.audio_id, url);
    return url;
  }

  async function handlePlayRef(key) {
    if (activeAudio && activeAudio.key === key && activeAudio.kind === "ref") { stopAllPlayback(); return; }
    try {
      const url = await resolveMasterUrl(key);
      if (!url) return;
      playBlobUrl(key, url, "ref");
    } catch (err) { setCardNote(key, err.message, "err"); }
  }

  function handlePlayRec(key) {
    if (activeAudio && activeAudio.key === key && activeAudio.kind === "rec") { stopAllPlayback(); return; }
    const rec = recordedBlobs.get(key);
    if (rec) playBlobUrl(key, rec.url, "rec");
  }

  async function handleCompare(key) {
    const rec = recordedBlobs.get(key);
    const master = getActiveMasterAudio(key);
    if (!rec || !master) return;
    stopAllPlayback();
    let cancelled = false;
    let gapTimer = null;
    activeCompareCancel = () => { cancelled = true; if (gapTimer) clearTimeout(gapTimer); };

    const playMine = () => {
      if (cancelled) return;
      gapTimer = setTimeout(() => {
        if (cancelled) return;
        playBlobUrl(key, rec.url, "rec", () => {
          if (!cancelled) { activeCompareCancel = null; setCardNote(key, ""); }
        }, true);
      }, 450);
    };
    try {
      const url = await resolveMasterUrl(key);
      if (!url || cancelled) return;
      playBlobUrl(key, url, "ref", playMine, true);
    } catch (err) {
      activeCompareCancel = null;
      setCardNote(key, err.message, "err");
    }
  }

  function stopActiveRecording() {
    if (!activeRecorder) return;
    const rec = activeRecorder;
    clearInterval(rec.timerId);
    cancelAnimationFrame(rec.rafId);
    if (rec.mediaRecorder && rec.mediaRecorder.state !== "inactive") rec.mediaRecorder.stop();
    else {
      rec.stream.getTracks().forEach((t) => t.stop());
      if (rec.audioCtx) rec.audioCtx.close().catch(() => {});
      if (activeRecorder === rec) activeRecorder = null;
    }
  }

  async function handleToggleRecord(key) {
    if (activeRecorder && activeRecorder.key === key) { stopActiveRecording(); return; }
    if (activeRecorder) stopActiveRecording();
    stopAllPlayback();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      setCardNote(key, "Mic unavailable", "err");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
      const mime = (typeof MediaRecorder.isTypeSupported === "function") ? (mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || "") : "";
      const mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      const startAt = Date.now();
      let audioCtx = null, analyser = null, freqData = null;
      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 64;
        audioCtx.createMediaStreamSource(stream).connect(analyser);
        freqData = new Uint8Array(analyser.frequencyBinCount);
      } catch {}

      const recObj = { key, mediaRecorder, stream, audioCtx, rafId: 0, timerId: 0 };
      activeRecorder = recObj;
      refreshCardStudio(key);

      mediaRecorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
      mediaRecorder.onstop = async () => {
        clearInterval(recObj.timerId);
        cancelAnimationFrame(recObj.rafId);
        stream.getTracks().forEach((t) => t.stop());
        if (audioCtx) audioCtx.close().catch(() => {});
        if (activeRecorder === recObj) activeRecorder = null;

        const duration = Math.max(0.5, (Date.now() - startAt) / 1000);
        const recMime = mediaRecorder.mimeType || mime || "audio/webm";
        const blob = new Blob(chunks, { type: recMime });
        if (blob.size === 0) { refreshCardStudio(key); setCardNote(key, "Empty recording", "err"); return; }
        const prev = recordedBlobs.get(key);
        if (prev && prev.url) URL.revokeObjectURL(prev.url);
        recordedBlobs.set(key, { blob, url: URL.createObjectURL(blob), duration, mime: recMime });
        await idbPut(idbKey("rec", key), { blob, duration, mime: recMime });
        updateCounts();
        refreshCardStudio(key);
        showToast(`Saved (${formatTime(duration)})`);
      };
      mediaRecorder.start();

      recObj.timerId = setInterval(() => {
        const tm = document.querySelector(`[data-rec-timer="${CSS.escape(key)}"]`);
        if (tm) tm.textContent = formatTime((Date.now() - startAt) / 1000);
      }, 250);
      const drawWave = () => {
        if (activeRecorder !== recObj) return;
        const barsWrap = document.querySelector(`[data-wave="${CSS.escape(key)}"]`);
        if (barsWrap && analyser && freqData) {
          analyser.getByteFrequencyData(freqData);
          barsWrap.querySelectorAll("span").forEach((sp, i) => {
            sp.style.height = `${Math.max(4, Math.round(((freqData[i % freqData.length] || 0) / 255) * 22))}px`;
          });
        }
        recObj.rafId = requestAnimationFrame(drawWave);
      };
      recObj.rafId = requestAnimationFrame(drawWave);
    } catch (err) { setCardNote(key, err.message || "Mic denied", "err"); }
  }

  async function handleSendToTeacher(btn, key, reqId) {
    if (!cloudMode) return;
    const rec = recordedBlobs.get(key);
    if (!rec) return;
    if (rec.blob.size > MAX_AUDIO_BYTES) { setCardNote(key, "Over 8 MB limit", "err"); return; }
    await withBusy(btn, "Sending…", async () => {
      try {
        const b64 = await blobToBase64(rec.blob);
        const res = await apiCall("submitPracticeAudio", {
          req_id: reqId || "", sloka_n: Number(key), audio_base64: b64, mime_type: rec.mime, duration: rec.duration || 0,
        });
        if (!res.ok) { setCardNote(key, res.message || "Failed", "err"); return; }
        const existing = studentRequests.find((r) => r.req_id === res.req_id);
        if (existing) { existing.status = "submitted"; existing.has_submission = true; existing.submitted_at = res.submitted_at || ""; }
        else studentRequests.push({ req_id: res.req_id, sloka_n: Number(key), status: "submitted", has_submission: true, submitted_at: res.submitted_at || "" });
        updateCounts();
        refreshCardStudio(key);
        showToast("Sent ✓");
      } catch (err) { setCardNote(key, err.message, "err"); }
    });
  }

  /* ------------------------------------------------------------------------
     Proofreading Modal (Teachers & Admin)
     ------------------------------------------------------------------------ */
  proofreadModal = createProofreadModal((res) => {
    const n = res.sloka_n;
    if (n === 0 && DATA.invocation) { DATA.invocation = { ...res.scripts, verified: res.meta.verified }; renderSpecialCards(); }
    else if (n === 316 && DATA.colophon) { DATA.colophon = { ...res.scripts, verified: res.meta.verified }; renderSpecialCards(); }
    else {
      const idx = DATA.verses.findIndex((v) => v.n === n);
      if (idx >= 0) DATA.verses[idx] = { n, ...res.scripts, verified: res.meta.verified, edited_at: res.meta.edited_at };
      renderFeed();
    }
  });

  /* ------------------------------------------------------------------------
     Events
     ------------------------------------------------------------------------ */
  document.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button");
    if (!btn) return;

    if (btn.dataset.globalScript) {
      state.globalScript = btn.dataset.globalScript;
      state.cardScripts = {};
      saveState();
      syncGlobalScriptChips();
      if (DATA) { renderSpecialCards(); renderFeed(); }
      return;
    }

    if (btn.dataset.filter) {
      activeFilter = btn.dataset.filter;
      visibleLimit = PAGE_STEP;
      document.querySelectorAll("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === activeFilter)));
      renderFeed();
      return;
    }

    const action = btn.dataset.action;
    const key = btn.dataset.key;
    if (!action) return;

    if (action === "reset-filters") { resetFilters(); return; }
    if (action === "card-script") { state.cardScripts[key] = btn.dataset.script; saveState(); refreshCardScript(key); return; }

    if (action === "edit-sloka") {
      const v = getVerseDataByKey(key);
      if (!v) return;
      proofreadModal.open({
        slokaN: key === "inv" ? 0 : key === "colo" ? 316 : Number(key),
        scripts: { deva: v.deva, grantha: v.grantha, tamil: v.tamil, iast: v.iast },
        initialScript: getScriptFor(key),
        verified: Boolean(v.verified),
      });
      return;
    }

    if (action === "select-master") {
      selectedMasterAudio.set(key === "inv" ? 0 : Number(key), btn.dataset.audioId);
      if (activeAudio && activeAudio.key === key && activeAudio.kind === "ref") stopAllPlayback();
      refreshCardStudio(key);
      return;
    }

    if (action === "bookmark") {
      const n = Number(key);
      if (state.bookmarks[n]) delete state.bookmarks[n];
      else state.bookmarks[n] = true;
      saveState();
      btn.setAttribute("aria-pressed", state.bookmarks[n] ? "true" : "false");
      updateCounts();
      syncProgressToServer(n);
      return;
    }

    if (action === "status") {
      const n = Number(key);
      const next = btn.dataset.status;
      if (state.status[n] === next) delete state.status[n];
      else state.status[n] = next;
      saveState();
      const card = document.getElementById(`card-${key}`);
      if (card) {
        card.querySelectorAll(".status-pill").forEach((sp) => {
          if (sp.dataset.status) sp.setAttribute("aria-pressed", String(sp.dataset.status === state.status[n]));
        });
        const topActions = card.querySelector(".decree__top-actions");
        const oldBadge = card.querySelector(`[data-state-badge="${CSS.escape(key)}"]`);
        if (oldBadge) oldBadge.remove();
        if (state.status[n] && topActions) {
          const span = document.createElement("span");
          span.className = "badge-state";
          span.dataset.stateBadge = key;
          span.textContent = state.status[n] === "memorized" ? "✓ Memorized" : "Practicing";
          topActions.insertBefore(span, topActions.querySelector(".heart-btn"));
        }
      }
      updateCounts();
      syncProgressToServer(n);
      return;
    }

    if (action === "copy") {
      const v = getVerseDataByKey(key);
      if (!v) return;
      try { await navigator.clipboard.writeText((v[getScriptFor(key)] || v.deva).join("\n")); showToast("Copied"); }
      catch { showToast("Copy failed"); }
      return;
    }

    if (action === "cycle-speed") {
      const cur = speeds.get(key) || 1;
      const next = SPEEDS[(SPEEDS.indexOf(cur) + 1) % SPEEDS.length];
      speeds.set(key, next);
      if (activeAudio && activeAudio.key === key) activeAudio.el.playbackRate = next;
      btn.textContent = `${next}×`;
      return;
    }

    if (action === "play-ref") { await handlePlayRef(key); return; }
    if (action === "play-rec") { handlePlayRec(key); return; }
    if (action === "compare") { await handleCompare(key); return; }
    if (action === "toggle-record") { await handleToggleRecord(key); return; }
    if (action === "send-to-teacher") { await handleSendToTeacher(btn, key, btn.dataset.reqId); return; }

    if (action === "download-rec") {
      const rec = recordedBlobs.get(key);
      if (!rec) return;
      const ext = rec.mime.includes("mp4") ? "m4a" : rec.mime.includes("ogg") ? "ogg" : "webm";
      const a = document.createElement("a");
      a.href = rec.url;
      a.download = `Slogam_${String(key).padStart(3, "0")}.${ext}`;
      a.click();
      return;
    }

    if (action === "delete-rec") {
      if (activeAudio && activeAudio.key === key && activeAudio.kind === "rec") stopAllPlayback();
      const prev = recordedBlobs.get(key);
      if (prev && prev.url) URL.revokeObjectURL(prev.url);
      recordedBlobs.delete(key);
      await idbDelete(idbKey("rec", key));
      updateCounts();
      refreshCardStudio(key);
      return;
    }
  });

  document.addEventListener("input", (ev) => {
    const slider = ev.target;
    if (!slider.dataset || !slider.dataset.seek) return;
    const [kind, key] = slider.dataset.seek.split(":");
    if (activeAudio && activeAudio.key === key && activeAudio.kind === kind) {
      const fallbackDur = kind === "rec" ? (recordedBlobs.get(key)?.duration || 0) : (getActiveMasterAudio(key)?.duration || 0);
      const dur = isFinite(activeAudio.el.duration) && activeAudio.el.duration > 0 ? activeAudio.el.duration : fallbackDur;
      if (dur > 0) activeAudio.el.currentTime = (Number(slider.value) / 100) * dur;
    }
  });

  function resetFilters() {
    searchQuery = ""; activeFilter = "all"; visibleLimit = PAGE_STEP;
    elSearchInput.value = ""; elJumpInput.value = "";
    document.querySelectorAll("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === "all")));
    renderFeed();
  }

  elResetFilters.addEventListener("click", resetFilters);
  let searchDebounce = null;
  elSearchInput.addEventListener("input", () => {
    elJumpInput.value = "";
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => { searchQuery = elSearchInput.value; visibleLimit = PAGE_STEP; renderFeed(); }, 180);
  });

  elSearchForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const rawJump = elJumpInput.value.trim();
    if (rawJump !== "") {
      const jumpVal = parseInt(rawJump, 10);
      if (Number.isNaN(jumpVal) || jumpVal < 1 || !DATA || jumpVal > DATA.verses.length) {
        showToast(DATA ? `1–${DATA.verses.length}` : "Invalid");
        return;
      }
      activeFilter = "all"; searchQuery = ""; elSearchInput.value = ""; elJumpInput.value = "";
      document.querySelectorAll("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === "all")));
      if (visibleLimit < jumpVal) visibleLimit = Math.min(DATA.verses.length, Math.ceil(jumpVal / PAGE_STEP) * PAGE_STEP);
      renderFeed();
      requestAnimationFrame(() => {
        const target = document.getElementById(`card-${jumpVal}`);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          target.classList.add("is-highlighted");
          setTimeout(() => target.classList.remove("is-highlighted"), 2000);
        }
      });
      return;
    }
    searchQuery = elSearchInput.value; visibleLimit = PAGE_STEP; renderFeed();
  });

  elLoadMoreBtn.addEventListener("click", () => { visibleLimit += PAGE_STEP; renderFeed(); });
  elLoadAllBtn.addEventListener("click", () => { visibleLimit = DATA ? DATA.verses.length : 315; renderFeed(); });

  function applyLayoutMode() {
    elFeed.classList.toggle("is-grid-mode", Boolean(state.gridMode));
    elLayoutToggle.setAttribute("aria-pressed", String(Boolean(state.gridMode)));
    elLayoutLabel.textContent = state.gridMode ? "Scroll" : "Grid";
  }
  elLayoutToggle.addEventListener("click", () => { state.gridMode = !state.gridMode; saveState(); applyLayoutMode(); });

  document.getElementById("open-progress-btn").addEventListener("click", () => { updateCounts(); if (elDialog.showModal) elDialog.showModal(); });
  document.getElementById("close-progress-btn").addEventListener("click", () => elDialog.close());
  document.getElementById("done-progress-btn").addEventListener("click", () => elDialog.close());
  elDialog.addEventListener("click", (ev) => { if (ev.target === elDialog) elDialog.close(); });
  document.getElementById("clear-marks-btn").addEventListener("click", () => {
    if (cloudMode) { elDialog.close(); bootCloud(S.getSavedToken()); return; }
    if (!confirm("Reset local marks?")) return;
    state.bookmarks = {}; state.status = {}; saveState(); renderFeed();
  });

  document.getElementById("copy-auth-email-btn").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(elAuthEmailVal.textContent); showToast("Copied"); } catch {}
  });
  document.getElementById("auth-signout-btn").addEventListener("click", () => S.signOutGoogle("index.html"));
  document.getElementById("student-signout-btn").addEventListener("click", () => S.signOutGoogle("index.html"));

  initBackToTop();
  initPWA();
  cloudMode = S.isCloudMode();
  if (cloudMode) {
    const savedTok = S.getSavedToken();
    if (savedTok) bootCloud(savedTok);
    else {
      showAuthGate("Slogam", "Sign in with your approved Gmail.");
      S.initGoogleSignInButton(elSignInMount, (tok) => bootCloud(tok), (err) => showAuthGate("Sign-In Error", err));
    }
  } else {
    bootLocalPreview();
  }
})();
