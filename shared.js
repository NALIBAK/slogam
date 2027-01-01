/* Shared hardened helpers + Proofreading 4-Script Editor for Student Portal & Teacher Panel */
(function () {
  "use strict";

  const TOKEN_KEY = "slogam_google_id_token";
  const DRIVE_TOKEN_KEY = "slogam_teacher_drive_token";
  const DRIVE_EXP_KEY = "slogam_teacher_drive_exp";
  const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
  const CFG = window.SLOGAM_CONFIG || {};

  const SCRIPT_META = [
    { key: "deva", label: "देवनागरी (Devanagari)", lang: "sa" },
    { key: "grantha", label: "𑌗𑍍𑌰𑌨𑍍𑌥 (Grantha)", lang: "sa-Gran" },
    { key: "tamil", label: "தமிழ் (Tamil)", lang: "ta" },
    { key: "iast", label: "English (IAST)", lang: "en" },
  ];

  let onAuthExpiredHandler = null;
  function setOnAuthExpired(fn) {
    onAuthExpiredHandler = typeof fn === "function" ? fn : null;
  }

  function isCloudMode() {
    return Boolean(CFG.GOOGLE_CLIENT_ID && CFG.APPS_SCRIPT_URL);
  }

  // Prefer sessionStorage over localStorage on shared origins (reduces persistent token exposure)
  function getSavedToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
  }

  function saveToken(token) {
    try {
      if (token) sessionStorage.setItem(TOKEN_KEY, token);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch {}
  }

  function clearToken() {
    saveToken("");
    try {
      sessionStorage.removeItem(DRIVE_TOKEN_KEY);
      sessionStorage.removeItem(DRIVE_EXP_KEY);
    } catch {}
  }

  function getSavedDriveToken() {
    try {
      const tok = sessionStorage.getItem(DRIVE_TOKEN_KEY) || "";
      const exp = Number(sessionStorage.getItem(DRIVE_EXP_KEY) || 0);
      if (tok && Date.now() < exp - 60000) return tok;
      return "";
    } catch { return ""; }
  }

  function saveDriveToken(token, expiresInSec) {
    try {
      sessionStorage.setItem(DRIVE_TOKEN_KEY, token);
      sessionStorage.setItem(DRIVE_EXP_KEY, String(Date.now() + Number(expiresInSec || 3500) * 1000));
    } catch {}
  }

  function clearDriveToken() {
    try {
      sessionStorage.removeItem(DRIVE_TOKEN_KEY);
      sessionStorage.removeItem(DRIVE_EXP_KEY);
    } catch {}
  }

  async function apiCall(action, payload = {}, overrideToken = "", opts = {}) {
    if (!CFG.APPS_SCRIPT_URL) throw new Error("APPS_SCRIPT_URL is not configured.");
    const idToken = overrideToken || getSavedToken();
    const timeoutMs = opts.timeoutMs || (String(action).includes("Upload") || String(action).includes("Submit") ? 60000 : 30000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(CFG.APPS_SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ ...payload, action, idToken }),
        redirect: "follow",
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) throw new Error(`Server returned HTTP ${res.status}.`);
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error("Server returned an unexpected response (possibly Apps Script timeout or quota limit). Please try again.");
      }

      if (data && !data.ok && ["TOKEN_EXPIRED", "INVALID_TOKEN", "MISSING_TOKEN"].includes(data.error) && !overrideToken && onAuthExpiredHandler) {
        onAuthExpiredHandler(data.message || "Session expired. Please sign in again.");
      }
      return data;
    } catch (err) {
      if (err && err.name === "AbortError") throw new Error("Request timed out. Please check your connection and retry.");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function initGoogleSignInButton(containerEl, onCredential, onError) {
    if (!CFG.GOOGLE_CLIENT_ID) {
      if (onError) onError("GOOGLE_CLIENT_ID is not configured.");
      return;
    }
    let tries = 0;
    const boot = () => {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.initialize({
          client_id: CFG.GOOGLE_CLIENT_ID,
          callback: (resp) => {
            if (resp && resp.credential) {
              saveToken(resp.credential);
              onCredential(resp.credential);
            } else if (onError) onError("Google sign-in was cancelled.");
          },
          auto_select: false,
          ux_mode: "popup",
        });
        containerEl.innerHTML = "";
        window.google.accounts.id.renderButton(containerEl, {
          theme: "outline",
          size: "large",
          shape: "pill",
          text: "signin_with",
          width: 280,
        });
        return;
      }
      tries++;
      if (tries < 40) setTimeout(boot, 150);
      else if (onError) onError("Could not load Google Sign-In script.");
    };
    boot();
  }

  function requestTeacherDriveToken(loginHintEmail) {
    return new Promise((resolve, reject) => {
      if (!window.google || !window.google.accounts || !window.google.accounts.oauth2) {
        return reject(new Error("Google OAuth library not loaded yet."));
      }
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: CFG.GOOGLE_CLIENT_ID,
        scope: "https://www.googleapis.com/auth/drive.file",
        hint: loginHintEmail || undefined,
        callback: (resp) => {
          if (resp && resp.access_token) {
            saveDriveToken(resp.access_token, resp.expires_in);
            resolve(resp.access_token);
          } else {
            reject(new Error(resp && resp.error ? resp.error : "Google Drive authorization cancelled."));
          }
        },
        error_callback: (err) => reject(new Error(err && err.message ? err.message : "Popup closed or blocked.")),
      });
      client.requestAccessToken({ prompt: "" });
    });
  }

  async function ensureTeacherDriveFolder(accessToken, folderName = "Slogam_Teacher_Master_Audio") {
    const safeName = String(folderName).replace(/'/g, "\\'");
    const q = encodeURIComponent(`name='${safeName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const searchRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (searchRes.status === 401) { clearDriveToken(); throw new Error("Drive session expired. Reconnect your Google Drive."); }
    if (!searchRes.ok) throw new Error(`Drive search failed (HTTP ${searchRes.status}).`);
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) return searchData.files[0].id;

    const createRes = await fetch("https://www.googleapis.com/drive/v3/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: folderName, mimeType: "application/vnd.google-apps.folder" }),
    });
    if (!createRes.ok) throw new Error(`Could not create Drive folder (HTTP ${createRes.status}).`);
    return (await createRes.json()).id;
  }

  async function uploadAudioToTeacherDrive({ accessToken, blob, fileName, mimeType, shareWithEmail }) {
    if (blob.size > MAX_AUDIO_BYTES) throw new Error("Audio file exceeds 8 MB limit.");
    const folderId = await ensureTeacherDriveFolder(accessToken);
    const metadata = { name: fileName, parents: [folderId], mimeType: mimeType || "audio/webm" };
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    form.append("file", blob, fileName);

    const upRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      body: form,
    });
    if (upRes.status === 401) { clearDriveToken(); throw new Error("Drive session expired. Reconnect your Google Drive."); }
    if (!upRes.ok) throw new Error(`Drive upload failed (HTTP ${upRes.status}).`);
    const uploaded = await upRes.json();

    if (shareWithEmail) {
      const permRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(uploaded.id)}/permissions?sendNotificationEmail=false`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ role: "reader", type: "user", emailAddress: shareWithEmail }),
        }
      );
      if (!permRes.ok) {
        // Attempt cleanup if sharing failed so orphan file doesn't confuse teacher
        await trashTeacherDriveFile(accessToken, uploaded.id).catch(() => {});
        throw new Error(`Could not share audio privately with Admin backend (HTTP ${permRes.status}).`);
      }
    }
    return uploaded.id;
  }

  async function trashTeacherDriveFile(accessToken, fileId) {
    if (!accessToken || !fileId) return false;
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: true }),
    });
    return res.ok;
  }

  function signOutGoogle(redirectUrl) {
    const dt = getSavedDriveToken();
    if (dt && window.google && window.google.accounts && window.google.accounts.oauth2) {
      try { window.google.accounts.oauth2.revoke(dt); } catch {}
    }
    clearToken();
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try { window.google.accounts.id.disableAutoSelect(); } catch {}
    }
    if (redirectUrl) window.location.href = redirectUrl;
  }

  function escapeHtml(s) {
    return String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function safeStatus(s) {
    return ["requested", "submitted", "rerecord", "approved"].includes(s) ? s : "requested";
  }

  function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function formatDate(iso) {
    if (!iso) return "Never";
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return escapeHtml(String(iso));
      return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    } catch { return escapeHtml(String(iso)); }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result || "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error("Failed to read audio blob."));
      reader.readAsDataURL(blob);
    });
  }

  function base64ToBlobUrl(b64, mimeType) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: mimeType || "audio/webm" });
    return { blob, url: URL.createObjectURL(blob) };
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-visible"), 3000);
  }

  async function withBusy(btn, busyLabel, fn) {
    if (!btn) return fn();
    if (btn.disabled) return;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      return await fn();
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  function showModalError(dialogEl, msg) {
    if (!dialogEl) { showToast(msg); return; }
    const box = dialogEl.querySelector(".modal-error");
    if (!box) { showToast(msg); return; }
    box.textContent = msg || "";
    box.classList.toggle("hidden", !msg);
  }

  function observeHeaderHeight() {
    const header = document.querySelector(".site-header");
    if (!header) return;
    const apply = () => {
      document.documentElement.style.setProperty("--header-h", `${Math.ceil(header.getBoundingClientRect().height)}px`);
    };
    apply();
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(apply).observe(header);
    } else {
      window.addEventListener("resize", apply);
    }
  }

  function initBackToTop() {
    const btn = document.getElementById("back-to-top-btn");
    if (!btn) return;
    const toggle = () => btn.classList.toggle("is-visible", window.scrollY > 560);
    window.addEventListener("scroll", toggle, { passive: true });
    btn.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
    toggle();
  }

  function initPWA() {
    // Only register Service Worker over HTTPS or localhost
    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
      });
    }

    let deferredPrompt = null;
    const installBtn = document.getElementById("pwa-install-btn");
    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      deferredPrompt = ev;
      if (installBtn) installBtn.classList.remove("hidden");
    });
    if (installBtn) {
      installBtn.addEventListener("click", async () => {
        if (!deferredPrompt) return;
        deferredPrompt.prompt();
        try { await deferredPrompt.userChoice; } catch {}
        deferredPrompt = null;
        installBtn.classList.add("hidden");
      });
    }
    window.addEventListener("appinstalled", () => {
      deferredPrompt = null;
      if (installBtn) installBtn.classList.add("hidden");
      showToast("Slogam installed ✓");
    });
  }

  /* ------------------------------------------------------------------------
     Shared Proofreading & 4-Script Auto-Transliteration Modal
     Works identically from index.html cards AND teacher.html Proofread tab.
     ------------------------------------------------------------------------ */
  function createProofreadModal(onSavedCallback) {
    let dialog = document.getElementById("proofread-dialog");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "proofread-dialog";
      dialog.className = "modal-dialog modal-dialog--wide";
      dialog.setAttribute("aria-labelledby", "proofread-dialog-title");
      dialog.innerHTML = `
        <form id="proofread-form" class="modal-card" method="dialog">
          <div class="modal-head">
            <div>
              <p class="eyebrow" style="margin:0;">Śloka Proofreading Studio</p>
              <h2 id="proofread-dialog-title">Edit Śloka</h2>
            </div>
            <button type="button" class="icon-circle-btn" id="pr-close-btn" aria-label="Close">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </div>
          <div class="modal-body form-stack">
            <p class="modal-error rec-note--err hidden" role="alert"></p>

            <label class="field">
              <span>Primary script you are editing</span>
              <select id="pr-source-script">
                ${SCRIPT_META.map((s) => `<option value="${s.key}">${s.label}</option>`).join("")}
              </select>
            </label>

            <label class="field">
              <span>Edit text (one line per pāda)</span>
              <textarea id="pr-source-text" class="pr-textarea" rows="5" required></textarea>
            </label>

            <fieldset class="pr-mode-box">
              <legend class="field-lbl">When saving, how should the other 3 scripts be updated?</legend>
              <div class="radio-row">
                <label class="radio-pill">
                  <input type="radio" name="pr-mode" value="all4" checked />
                  <span>Auto-update all 4 scripts (Aksharamukha + preview)</span>
                </label>
                <label class="radio-pill">
                  <input type="radio" name="pr-mode" value="single" />
                  <span>Only change this script</span>
                </label>
              </div>
              <div class="pr-preview-bar">
                <button type="button" class="studio-btn" id="pr-generate-preview-btn">Generate 4-Script Preview</button>
                <span class="rec-note" id="pr-preview-status">Preview lets you inspect &amp; tweak all 4 scripts before saving.</span>
              </div>
            </fieldset>

            <div id="pr-4script-grid" class="pr-4script-grid hidden">
              ${SCRIPT_META.map((s) => `
                <label class="field">
                  <span>${s.label}</span>
                  <textarea class="pr-textarea pr-textarea--sm" data-pr-script="${s.key}" lang="${s.lang}" rows="4"></textarea>
                </label>
              `).join("")}
            </div>

            <div class="form-grid">
              <label class="field field--checkbox">
                <input type="checkbox" id="pr-verified" checked />
                <span>Mark śloka as Proofread &amp; Verified ✓</span>
              </label>
              <label class="field">
                <span>Proofreading note (logged in history)</span>
                <input type="text" id="pr-note" placeholder="e.g., Fixed visarga typo in line 2" />
              </label>
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn-secondary" id="pr-cancel-btn">Cancel</button>
            <button type="submit" class="btn-primary" id="pr-save-btn">Save Changes</button>
          </div>
        </form>`;
      document.body.appendChild(dialog);
    }

    let currentSloka = null; // { n, scripts: {deva,grantha,tamil,iast}, verified, note }
    let previewReady = false;

    const elTitle = dialog.querySelector("#proofread-dialog-title");
    const elSrcSel = dialog.querySelector("#pr-source-script");
    const elSrcTxt = dialog.querySelector("#pr-source-text");
    const elPreviewBtn = dialog.querySelector("#pr-generate-preview-btn");
    const elPreviewStatus = dialog.querySelector("#pr-preview-status");
    const elGrid = dialog.querySelector("#pr-4script-grid");
    const elVerified = dialog.querySelector("#pr-verified");
    const elNote = dialog.querySelector("#pr-note");
    const elSaveBtn = dialog.querySelector("#pr-save-btn");

    const getMode = () => (dialog.querySelector("input[name='pr-mode']:checked") || {}).value || "all4";

    function syncPreviewVisibility() {
      const isAll4 = getMode() === "all4";
      elPreviewBtn.classList.toggle("hidden", !isAll4);
      elGrid.classList.toggle("hidden", !isAll4 || !previewReady);
      elPreviewStatus.textContent = isAll4
        ? (previewReady ? "You can manually adjust any of the 4 scripts below before saving." : "Click Generate 4-Script Preview, or click Save Changes to convert & review.")
        : "Only the selected primary script will be updated; the other 3 stay unchanged.";
    }

    function fillSourceTextarea() {
      if (!currentSloka) return;
      const k = elSrcSel.value;
      elSrcTxt.value = (currentSloka.scripts[k] || []).join("\n");
      elSrcTxt.setAttribute("lang", (SCRIPT_META.find((s) => s.key === k) || SCRIPT_META[0]).lang);
      previewReady = false;
      syncPreviewVisibility();
    }

    elSrcSel.addEventListener("change", fillSourceTextarea);
    dialog.querySelectorAll("input[name='pr-mode']").forEach((r) => r.addEventListener("change", syncPreviewVisibility));
    dialog.querySelector("#pr-close-btn").addEventListener("click", () => dialog.close());
    dialog.querySelector("#pr-cancel-btn").addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", (ev) => { if (ev.target === dialog) dialog.close(); });

    async function runPreview() {
      showModalError(dialog, "");
      const lines = elSrcTxt.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) { showModalError(dialog, "Śloka text cannot be empty."); return false; }

      return withBusy(elPreviewBtn, "Converting 4 scripts…", async () => {
        try {
          const res = await apiCall("previewSlokaTransliteration", { source_script: elSrcSel.value, lines });
          if (!res.ok) { showModalError(dialog, res.message || "Conversion failed."); return false; }
          SCRIPT_META.forEach((s) => {
            const ta = dialog.querySelector(`[data-pr-script="${s.key}"]`);
            if (ta) ta.value = (res.scripts[s.key] || []).join("\n");
          });
          previewReady = true;
          syncPreviewVisibility();
          return true;
        } catch (err) {
          showModalError(dialog, `Conversion failed: ${err.message}`);
          return false;
        }
      });
    }

    elPreviewBtn.addEventListener("click", runPreview);

    dialog.querySelector("#proofread-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!currentSloka) return;
      showModalError(dialog, "");
      const mode = getMode();
      const srcKey = elSrcSel.value;
      const srcLines = elSrcTxt.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (srcLines.length === 0) { showModalError(dialog, "Śloka text cannot be empty."); return; }

      // Always show 4-script preview first when mode === 'all4' and teacher hasn't previewed yet
      if (mode === "all4" && !previewReady) {
        const ok = await runPreview();
        if (ok) {
          elPreviewStatus.textContent = "Preview ready! Review/tweak all 4 scripts below, then click Save Changes again.";
          elSaveBtn.textContent = "Confirm & Save All 4 Scripts";
        }
        return;
      }

      const scriptsPayload = {};
      if (mode === "single") {
        scriptsPayload[srcKey] = srcLines;
      } else {
        SCRIPT_META.forEach((s) => {
          const ta = dialog.querySelector(`[data-pr-script="${s.key}"]`);
          scriptsPayload[s.key] = (ta ? ta.value : "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        });
      }

      await withBusy(elSaveBtn, "Saving…", async () => {
        try {
          const res = await apiCall("saveSlokaEdit", {
            sloka_n: currentSloka.n,
            source_script: srcKey,
            mode,
            scripts: scriptsPayload,
            verified: elVerified.checked,
            note: elNote.value.trim(),
          });
          if (!res.ok) { showModalError(dialog, res.message || "Could not save śloka edit."); return; }
          dialog.close();
          showToast(mode === "all4" ? `Saved all 4 scripts for Śloka ${currentSloka.n} ✓` : `Saved ${srcKey} for Śloka ${currentSloka.n} ✓`);
          if (typeof onSavedCallback === "function") onSavedCallback(res);
        } catch (err) {
          showModalError(dialog, `Save failed: ${err.message}`);
        }
      });
    });

    return {
      open({ slokaN, scripts, initialScript = "deva", verified = false, label = "" }) {
        currentSloka = { n: Number(slokaN), scripts };
        elTitle.textContent = label || (slokaN === 0 ? "Edit Opening Invocation" : slokaN === 316 ? "Edit Closing Colophon" : `Edit / Proofread Śloka ${slokaN}`);
        elSrcSel.value = SCRIPT_META.some((s) => s.key === initialScript) ? initialScript : "deva";
        dialog.querySelector("input[name='pr-mode'][value='all4']").checked = true;
        elVerified.checked = Boolean(verified);
        elNote.value = "";
        elSaveBtn.textContent = "Save Changes";
        previewReady = false;
        showModalError(dialog, "");
        fillSourceTextarea();
        dialog.showModal();
      },
    };
  }

  window.SlogamShared = {
    MAX_AUDIO_BYTES,
    isCloudMode,
    setOnAuthExpired,
    getSavedToken,
    saveToken,
    clearToken,
    getSavedDriveToken,
    clearDriveToken,
    apiCall,
    initGoogleSignInButton,
    requestTeacherDriveToken,
    uploadAudioToTeacherDrive,
    trashTeacherDriveFile,
    signOutGoogle,
    escapeHtml,
    safeStatus,
    formatTime,
    formatDate,
    blobToBase64,
    base64ToBlobUrl,
    showToast,
    withBusy,
    showModalError,
    observeHeaderHeight,
    initBackToTop,
    initPWA,
    createProofreadModal,
  };
})();
