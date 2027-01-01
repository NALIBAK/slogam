/* ==========================================================================
   Hardened 3-Tier Admin & Teacher Panel + Proofreading Studio
   ========================================================================== */
(function () {
  "use strict";

  const S = window.SlogamShared;
  const {
    escapeHtml, safeStatus, formatTime, formatDate, showToast, apiCall,
    getSavedDriveToken, clearDriveToken, requestTeacherDriveToken,
    uploadAudioToTeacherDrive, trashTeacherDriveFile, base64ToBlobUrl,
    withBusy, showModalError, observeHeaderHeight, initBackToTop,
    createProofreadModal, setOnAuthExpired, MAX_AUDIO_BYTES
  } = S;

  let dashboard = { admin_email: "", me: null, total_slokas: 315, students: [], teachers: [], progressByEmail: {}, audios: [], requests: [] };
  let proofreadData = null; // { invocation, colophon, verses, proofread_meta, logs }

  let activeTab = "students";
  let studentFilter = "all";
  let teacherEmailFilter = "";
  let studentQuery = "";
  let subFilter = "all";
  let prFilter = "all";
  let prQuery = "";

  const audioUrlCache = new Map();
  let draftMasterBlob = null;
  let draftMasterUrl = "";
  let activeRecorder = null;
  let proofreadModal = null;

  const isAdmin = () => Boolean(dashboard.me && dashboard.me.role === "admin");

  /* ------------------------------------------------------------------------
     Auth & Bootstrap
     ------------------------------------------------------------------------ */
  const elGate = document.getElementById("auth-gate");
  const elSpinner = document.getElementById("auth-spinner");
  const elApp = document.getElementById("teacher-app");
  const elAuthTitle = document.getElementById("auth-title");
  const elAuthMsg = document.getElementById("auth-message");
  const elAuthEmailBox = document.getElementById("auth-email-box");
  const elAuthEmailVal = document.getElementById("auth-email-val");
  const elSignInMount = document.getElementById("google-signin-mount");
  const elAuthActions = document.getElementById("auth-actions");

  function showGate(title, message, opts = {}) {
    elGate.classList.remove("hidden");
    elApp.classList.add("hidden");
    elSpinner.classList.toggle("hidden", !opts.loading);
    elAuthTitle.textContent = title;
    elAuthMsg.textContent = message;
    elAuthEmailBox.classList.toggle("hidden", !opts.email);
    if (opts.email) elAuthEmailVal.textContent = opts.email;
    elAuthActions.classList.toggle("hidden", !opts.showActions);
  }

  setOnAuthExpired((msg) => {
    S.clearToken();
    showGate("Session Expired", msg, { showActions: false });
    S.initGoogleSignInButton(elSignInMount, (tok) => loadDashboard(tok), (err) => showGate("Sign-In Error", err));
  });

  function updateDriveStatusUI() {
    const tok = getSavedDriveToken();
    const chip = document.getElementById("drive-status-chip");
    const note = document.getElementById("drive-status-note");
    const btn = document.getElementById("connect-drive-btn");
    if (tok) {
      chip.textContent = "Drive Connected ✓";
      chip.className = "role-chip role-chip--active";
      note.textContent = "Recordings save privately inside your Google Drive (Slogam_Teacher_Master_Audio).";
      btn.textContent = "Reconnect Drive";
    } else {
      chip.textContent = "Drive Not Connected";
      chip.className = "role-chip role-chip--paused";
      note.textContent = "Connect your Google Drive so master recordings save in your own account.";
      btn.textContent = "Connect My Google Drive";
    }
  }

  async function loadDashboard(idTokenOverride) {
    showGate("Loading Control Panel…", "Verifying Admin / Teacher account.", { loading: true });
    try {
      const res = await apiCall("teacherGetDashboard", {}, idTokenOverride);
      if (!res.ok) {
        if (["INVALID_TOKEN", "TOKEN_EXPIRED", "MISSING_TOKEN"].includes(res.error)) {
          S.clearToken();
          showGate("Control Panel Sign-In", res.message || "Sign in with your Admin or Teacher Gmail.", { showActions: false });
          S.initGoogleSignInButton(elSignInMount, (tok) => loadDashboard(tok), (err) => showGate("Sign-In Error", err));
          return;
        }
        showGate("Admin / Teacher Access Required", res.message || "Your account is not authorized.", { email: res.email || "", showActions: true });
        return;
      }

      dashboard = res;
      const roleLabel = isAdmin() ? "Super Admin" : "Teacher";
      document.getElementById("panel-title-text").textContent = isAdmin() ? "Admin Control Panel" : "Teacher Control Panel";
      document.getElementById("teacher-identity").textContent = `${res.me.name} · ${roleLabel} · ${res.me.email}`;
      document.getElementById("tab-btn-teachers").classList.toggle("hidden", !isAdmin());
      document.getElementById("kpi-teachers-card").classList.toggle("hidden", !isAdmin());
      document.getElementById("filter-unassigned-btn").classList.toggle("hidden", !isAdmin());
      document.getElementById("admin-teacher-filter").classList.toggle("hidden", !isAdmin());
      document.getElementById("stu-teacher-field").classList.toggle("hidden", !isAdmin());

      elGate.classList.add("hidden");
      elApp.classList.remove("hidden");
      updateDriveStatusUI();
      renderAll();
      observeHeaderHeight();
    } catch (err) {
      showGate("Connection Error", `Could not reach LMS backend: ${err.message}`, { showActions: true });
    }
  }

  async function loadProofreadTabData() {
    const mount = document.getElementById("proofread-mount");
    mount.innerHTML = `<p class="rec-note">Loading ślokas &amp; proofreading history…</p>`;
    try {
      const res = await apiCall("getProofreadData");
      if (!res.ok) { mount.innerHTML = `<p class="rec-note rec-note--err">${escapeHtml(res.message)}</p>`; return; }
      proofreadData = res;
      updateVerifiedCount();
      renderProofreadPanel();
    } catch (err) {
      mount.innerHTML = `<p class="rec-note rec-note--err">Failed to load proofreading data: ${escapeHtml(err.message)}</p>`;
    }
  }

  function updateVerifiedCount() {
    if (!proofreadData) return;
    const meta = proofreadData.proofread_meta || {};
    const verifiedCount = Object.values(meta).filter((m) => m && m.verified).length;
    document.getElementById("tab-count-verified").textContent = String(verifiedCount);
  }

  function boot() {
    if (!S.isCloudMode()) {
      showGate("Cloud Setup Required", "Configure GOOGLE_CLIENT_ID and APPS_SCRIPT_URL in config.js (or GitHub Actions Secrets) to connect to your private Google Sheet & Drive backend.", { showActions: true });
      elSignInMount.innerHTML = "";
      return;
    }
    const existing = S.getSavedToken();
    if (existing) loadDashboard(existing);
    else S.initGoogleSignInButton(elSignInMount, (tok) => loadDashboard(tok), (err) => showGate("Sign-In Error", err));
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */
  function renderAll() {
    updateKpis();
    if (isAdmin()) { renderTeachers(); renderAdminTeacherFilter(); }
    renderStudents();
    renderTeacherOptionsSelect();
    renderMasterStudentPicker("master-student-picker", []);
    renderMasterAudios();
    renderSubmissionsQueue();
    if (proofreadData) renderProofreadPanel();
  }

  function updateKpis() {
    const teacherOnlyCount = dashboard.teachers.filter((t) => t.role === "teacher").length;
    const activeStudents = dashboard.students.filter((u) => u.active).length;
    const toReview = dashboard.requests.filter((r) => r.status === "submitted").length;

    document.getElementById("kpi-teachers").textContent = String(teacherOnlyCount);
    document.getElementById("kpi-students").textContent = String(dashboard.students.length);
    document.getElementById("kpi-active").textContent = String(activeStudents);
    document.getElementById("kpi-review").textContent = String(toReview);
    document.getElementById("kpi-masters").textContent = String(dashboard.audios.length);

    document.getElementById("tab-count-teachers").textContent = String(teacherOnlyCount);
    document.getElementById("tab-count-students").textContent = String(dashboard.students.length);
    document.getElementById("tab-count-audios").textContent = String(dashboard.audios.length);
    document.getElementById("tab-count-subs").textContent = String(toReview);
  }

  function statusLabel(s) {
    if (s === "submitted") return "Needs Review";
    if (s === "approved") return "Approved ✓";
    if (s === "rerecord") return "Re-record Asked";
    return "Awaiting Student";
  }

  function renderAdminTeacherFilter() {
    const sel = document.getElementById("admin-teacher-filter");
    const opts = [`<option value="">All Teachers</option>`];
    dashboard.teachers.forEach((t) => {
      opts.push(`<option value="${escapeHtml(t.email)}" ${t.email === teacherEmailFilter ? "selected" : ""}>${escapeHtml(t.name || t.email)}</option>`);
    });
    sel.innerHTML = opts.join("");
  }

  function renderTeacherOptionsSelect(selectedEmail = "") {
    const sel = document.getElementById("stu-teacher");
    if (!sel) return;
    const opts = [`<option value="">Unassigned (paused)</option>`];
    dashboard.teachers.forEach((t) => {
      const lbl = t.role === "admin" ? `${t.name} (Admin)` : `${t.name} (${t.email})`;
      opts.push(`<option value="${escapeHtml(t.email)}" ${t.email === selectedEmail ? "selected" : ""}>${escapeHtml(lbl)}</option>`);
    });
    sel.innerHTML = opts.join("");
  }

  function renderTeachers() {
    const grid = document.getElementById("teachers-grid");
    const list = dashboard.teachers.filter((t) => t.role === "teacher");
    if (list.length === 0) {
      grid.innerHTML = `<div class="empty-state"><h3>No teachers added yet</h3><p>Click <strong>+ Add Teacher</strong> to invite a teacher.</p></div>`;
      return;
    }
    grid.innerHTML = list.map((t) => {
      const myStudents = dashboard.students.filter((s) => s.teacher_email === t.email);
      const myAudios = dashboard.audios.filter((a) => a.owner_teacher_email === t.email);
      return `<article class="student-card ${t.active ? "" : "is-paused"}">
        <div class="student-card__head">
          <div class="student-card__id">
            <div class="student-avatar" aria-hidden="true">${escapeHtml((t.name || t.email).slice(0, 1).toUpperCase())}</div>
            <div class="student-meta"><h3>${escapeHtml(t.name || t.email.split("@")[0])}</h3><p class="student-email">${escapeHtml(t.email)}</p></div>
          </div>
          <div class="student-badges">
            <span class="role-chip role-chip--teacher">Teacher</span>
            <span class="role-chip ${t.active ? "role-chip--active" : "role-chip--paused"}">${t.active ? "Active" : "Paused"}</span>
          </div>
        </div>
        <div class="student-stats-row">
          <div><strong>${myStudents.length}</strong><span>Students</span></div>
          <div><strong>${myStudents.filter((s) => s.active).length}</strong><span>Active</span></div>
          <div><strong>${myAudios.length}</strong><span>Recordings</span></div>
          <div><strong>${t.batch ? escapeHtml(t.batch) : "—"}</strong><span>Batch</span></div>
        </div>
        ${t.notes ? `<p class="student-notes">${escapeHtml(t.notes)}</p>` : ""}
        <div class="student-meta-line"><span>Last login: ${formatDate(t.last_login)}</span></div>
        <div class="student-card__actions">
          <button type="button" class="studio-btn" data-action="toggle-teacher-active" data-email="${escapeHtml(t.email)}">${t.active ? "Pause Teacher" : "Resume Teacher"}</button>
          <button type="button" class="studio-btn" data-action="edit-teacher" data-email="${escapeHtml(t.email)}">Edit</button>
          <button type="button" class="studio-btn studio-btn--ghost" data-action="delete-teacher" data-email="${escapeHtml(t.email)}">Remove</button>
        </div>
      </article>`;
    }).join("");
  }

  function renderStudents() {
    const grid = document.getElementById("students-grid");
    const q = studentQuery.trim().toLowerCase();
    const filtered = dashboard.students.filter((u) => {
      const userReqs = dashboard.requests.filter((r) => r.student_email === u.email);
      if (teacherEmailFilter && u.teacher_email !== teacherEmailFilter) return false;
      if (studentFilter === "active" && !u.active) return false;
      if (studentFilter === "paused" && u.active) return false;
      if (studentFilter === "unassigned" && u.teacher_email) return false;
      if (studentFilter === "review" && !userReqs.some((r) => r.status === "submitted")) return false;
      if (q) return `${u.name} ${u.email} ${u.batch} ${u.teacher_email} ${u.notes}`.toLowerCase().includes(q);
      return true;
    });

    if (filtered.length === 0) {
      grid.innerHTML = `<div class="empty-state"><h3>No students match this view</h3><p>Click <strong>+ Add Student</strong> to grant access to a student Gmail.</p></div>`;
      return;
    }

    grid.innerHTML = filtered.map((u) => {
      const prog = dashboard.progressByEmail[u.email] || { memorized: 0, practicing: 0 };
      const pct = Math.round((prog.memorized / dashboard.total_slokas) * 100);
      const userReqs = dashboard.requests.filter((r) => r.student_email === u.email);
      const pendingReview = userReqs.filter((r) => r.status === "submitted");
      const teacherObj = dashboard.teachers.find((t) => t.email === u.teacher_email);

      return `<article class="student-card ${u.active ? "" : "is-paused"}" data-user-email="${escapeHtml(u.email)}">
        <div class="student-card__head">
          <div class="student-card__id">
            <div class="student-avatar" aria-hidden="true">${escapeHtml((u.name || u.email).slice(0, 1).toUpperCase())}</div>
            <div class="student-meta"><h3>${escapeHtml(u.name || u.email.split("@")[0])}</h3><p class="student-email">${escapeHtml(u.email)}</p></div>
          </div>
          <div class="student-badges">
            ${u.batch ? `<span class="role-chip">${escapeHtml(u.batch)}</span>` : ""}
            <span class="role-chip ${u.active ? "role-chip--active" : "role-chip--paused"}">${u.active ? "Active" : "Paused"}</span>
          </div>
        </div>
        ${isAdmin() ? `<div class="student-meta-line"><span><strong>Teacher:</strong> ${u.teacher_email ? escapeHtml(teacherObj ? teacherObj.name : u.teacher_email) : "<em style='color:#c13515'>Unassigned</em>"}</span></div>` : ""}
        <div class="student-stats-row">
          <div><strong>${prog.memorized}</strong><span>Memorized (${pct}%)</span></div>
          <div><strong>${prog.practicing}</strong><span>Practicing</span></div>
          <div><strong>${u.unlocked_up_to}</strong><span>Unlocked</span></div>
          <div><strong>${pendingReview.length}</strong><span>To Review</span></div>
        </div>
        <div class="progress-bar-track" aria-hidden="true"><div class="progress-bar-fill" style="width:${pct}%"></div></div>
        <div class="unlock-control">
          <span class="unlock-lbl">Unlocked up to Śloka #</span>
          <div class="unlock-stepper">
            <button type="button" class="studio-btn studio-btn--ghost" data-action="step-unlock" data-delta="-5" data-email="${escapeHtml(u.email)}">−5</button>
            <input type="number" class="unlock-input" min="1" max="315" value="${u.unlocked_up_to}" aria-label="Unlocked limit" />
            <button type="button" class="studio-btn studio-btn--ghost" data-action="step-unlock" data-delta="5" data-email="${escapeHtml(u.email)}">+5</button>
            <button type="button" class="studio-btn studio-btn--play" data-action="save-unlock" data-email="${escapeHtml(u.email)}">Save</button>
          </div>
        </div>
        ${u.notes ? `<p class="student-notes">${escapeHtml(u.notes)}</p>` : ""}
        <div class="student-meta-line"><span>Last login: ${formatDate(u.last_login)}</span>${pendingReview.length > 0 ? `<span class="badge-review">${pendingReview.length} audio to review</span>` : ""}</div>
        ${userReqs.length > 0 ? `<div class="student-reqs"><p class="mini-heading">Requests &amp; Submissions</p>
          ${userReqs.slice(0, 4).map((r) => `<div class="mini-req-row">
            <div><strong>Śloka ${r.sloka_n}</strong><span class="sub-badge sub-badge--${safeStatus(r.status)}">${statusLabel(r.status)}</span></div>
            <div class="mini-req-actions">
              ${r.has_submission ? `<button type="button" class="studio-btn studio-btn--ghost" data-action="play-sub" data-req-id="${escapeHtml(r.req_id)}">Play</button>` : ""}
              ${r.status === "submitted" ? `<button type="button" class="studio-btn studio-btn--ghost" data-action="jump-review" data-req-id="${escapeHtml(r.req_id)}">Review</button>` : ""}
            </div>
          </div>`).join("")}
        </div>` : ""}
        <div class="student-card__actions">
          <button type="button" class="studio-btn studio-btn--play" data-action="open-request" data-email="${escapeHtml(u.email)}">Ask Practice Audio</button>
          <button type="button" class="studio-btn" data-action="toggle-active" data-email="${escapeHtml(u.email)}">${u.active ? "Pause" : "Resume"}</button>
          <button type="button" class="studio-btn" data-action="edit-student" data-email="${escapeHtml(u.email)}">Edit</button>
          <button type="button" class="studio-btn studio-btn--ghost" data-action="delete-student" data-email="${escapeHtml(u.email)}">Remove</button>
        </div>
      </article>`;
    }).join("");
  }

  function renderMasterStudentPicker(containerId, selectedEmails) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (dashboard.students.length === 0) { el.innerHTML = `<p class="rec-note">No students added yet.</p>`; return; }
    el.innerHTML = dashboard.students.map((st) => `
      <label class="checkbox-pill"><input type="checkbox" value="${escapeHtml(st.email)}" ${selectedEmails.includes(st.email) ? "checked" : ""} />
      <span><strong>${escapeHtml(st.name || st.email.split("@")[0])}</strong><small>${escapeHtml(st.email)}</small></span></label>`).join("");
  }

  function renderMasterAudios() {
    const list = document.getElementById("master-audio-list");
    if (dashboard.audios.length === 0) {
      list.innerHTML = `<div class="empty-state"><h3>No master audios published yet</h3><p>Connect your Google Drive above and publish your first chanting audio.</p></div>`;
      return;
    }
    const sorted = [...dashboard.audios].sort((a, b) => a.sloka_n - b.sloka_n);
    list.innerHTML = sorted.map((a) => `
      <article class="audio-item-card">
        <div class="audio-item-head">
          <div>
            <span class="wax-seal-mini">${a.sloka_n === 0 ? "Invocation" : `Śloka ${String(a.sloka_n).padStart(3, "0")}`}</span>
            <h4>${escapeHtml(a.title || `Śloka ${a.sloka_n}`)}</h4>
            <p class="student-email">${a.visibility === "all" ? "All approved students" : `${a.assigned_emails.length} selected`} · ${a.storage_mode === "teacher_drive" ? `Owner Drive (${escapeHtml(a.owner_teacher_email)})` : "Admin Drive"} · ${formatTime(a.duration)} · ${formatDate(a.created_at)}</p>
          </div>
          <div class="audio-item-actions">
            <button type="button" class="studio-btn studio-btn--play" data-action="play-master" data-audio-id="${escapeHtml(a.audio_id)}">Play</button>
            <button type="button" class="studio-btn" data-action="edit-audio" data-audio-id="${escapeHtml(a.audio_id)}">Access</button>
            <button type="button" class="studio-btn studio-btn--ghost" data-action="delete-audio" data-audio-id="${escapeHtml(a.audio_id)}">Delete</button>
          </div>
        </div>
        <div class="inline-player-mount" id="master-player-${escapeHtml(a.audio_id)}"></div>
      </article>`).join("");
  }

  function renderSubmissionsQueue() {
    const list = document.getElementById("submissions-list");
    const filtered = dashboard.requests
      .filter((r) => subFilter === "all" || r.status === subFilter)
      .sort((a, b) => (b.submitted_at || b.requested_at || "").localeCompare(a.submitted_at || a.requested_at || ""));

    if (filtered.length === 0) {
      list.innerHTML = `<div class="empty-state"><h3>No items in this queue</h3><p>Use <strong>Ask Practice Audio</strong> on any student's card.</p></div>`;
      return;
    }

    list.innerHTML = filtered.map((r) => {
      const stu = dashboard.students.find((u) => u.email === r.student_email);
      const st = safeStatus(r.status);
      return `<article class="sub-card" id="sub-${escapeHtml(r.req_id)}">
        <div class="sub-card__head">
          <div>
            <span class="sub-badge sub-badge--${st}">${statusLabel(st)}</span>
            <h3>${escapeHtml(stu ? stu.name : r.student_email)} · Śloka ${r.sloka_n}</h3>
            <p class="student-email">${escapeHtml(r.student_email)} · Requested ${formatDate(r.requested_at)}${r.submitted_at ? ` · Submitted ${formatDate(r.submitted_at)}` : ""}</p>
          </div>
          <button type="button" class="studio-btn studio-btn--ghost" data-action="delete-req" data-req-id="${escapeHtml(r.req_id)}">Delete</button>
        </div>
        ${r.teacher_note ? `<p class="student-notes">Prompt: ${escapeHtml(r.teacher_note)}</p>` : ""}
        ${r.has_submission ? `
          <div class="sub-audio-row">
            <button type="button" class="studio-btn studio-btn--play" data-action="play-sub" data-req-id="${escapeHtml(r.req_id)}">Play Student Audio (${formatTime(r.submission_duration)})</button>
            <div class="inline-player-mount" id="sub-player-${escapeHtml(r.req_id)}"></div>
          </div>
          <div class="review-box">
            <textarea class="feedback-input" rows="2" placeholder="Write feedback for the student…">${escapeHtml(r.teacher_feedback || "")}</textarea>
            <div class="review-actions">
              <button type="button" class="studio-btn studio-btn--approve" data-action="review-sub" data-status="approved" data-req-id="${escapeHtml(r.req_id)}">Approve ✓</button>
              <button type="button" class="studio-btn studio-btn--record" data-action="review-sub" data-status="rerecord" data-req-id="${escapeHtml(r.req_id)}">Ask Re-record</button>
            </div>
          </div>` : `<p class="rec-note">Waiting for student to record and send audio for Śloka ${r.sloka_n}.</p>`}
      </article>`;
    }).join("");
  }

  function renderProofreadPanel() {
    const mount = document.getElementById("proofread-mount");
    if (!proofreadData) return;
    const meta = proofreadData.proofread_meta || {};

    if (prFilter === "history") {
      const logs = proofreadData.logs || [];
      if (logs.length === 0) {
        mount.innerHTML = `<div class="empty-state"><h3>No proofreading edits logged yet</h3><p>Edit any śloka to start building your revision history.</p></div>`;
        return;
      }
      mount.innerHTML = `<div class="submissions-grid">${logs.map((l) => `
        <article class="proofread-card">
          <div class="proofread-card__head">
            <div><strong>${l.sloka_n === 0 ? "Invocation" : l.sloka_n === 316 ? "Colophon" : `Śloka ${l.sloka_n}`}</strong> · <span class="role-chip">${escapeHtml(l.mode === "all4" ? "All 4 Scripts" : `Only ${l.source_script}`)}</span> ${l.verified ? `<span class="verified-chip">Verified ✓</span>` : ""}</div>
            <button type="button" class="studio-btn studio-btn--ghost" data-action="revert-sloka" data-log-id="${escapeHtml(l.log_id)}">Revert</button>
          </div>
          <p class="student-email">${escapeHtml(l.edited_by)} · ${formatDate(l.edited_at)}${l.note ? ` · ${escapeHtml(l.note)}` : ""}</p>
        </article>`).join("")}</div>`;
      return;
    }

    const q = prQuery.trim().toLowerCase();
    const allItems = [
      { n: 0, label: "Opening Invocation", ...proofreadData.invocation },
      ...proofreadData.verses.map((v) => ({ ...v, label: `Śloka ${v.n}` })),
      { n: 316, label: "Closing Colophon", ...proofreadData.colophon },
    ];

    const filtered = allItems.filter((item) => {
      const m = meta[String(item.n)];
      const isVerified = Boolean(m && m.verified);
      if (prFilter === "verified" && !isVerified) return false;
      if (prFilter === "unverified" && isVerified) return false;
      if (q) {
        if (String(item.n) === q) return true;
        return `${item.label} ${item.deva.join(" ")} ${item.iast.join(" ")} ${item.tamil.join(" ")}`.toLowerCase().includes(q);
      }
      return true;
    }).slice(0, 60);

    if (filtered.length === 0) {
      mount.innerHTML = `<div class="empty-state"><h3>No ślokas match</h3><p>Try a different number or clear the filter.</p></div>`;
      return;
    }

    mount.innerHTML = `<div class="proofread-list">${filtered.map((item) => {
      const m = meta[String(item.n)];
      const isVerified = Boolean(m && m.verified);
      return `<article class="proofread-card">
        <div class="proofread-card__head">
          <div><strong>${escapeHtml(item.label)}</strong> ${isVerified ? `<span class="verified-chip">Verified ✓</span>` : `<span class="unverified-chip">Unverified</span>`}</div>
          <button type="button" class="studio-btn studio-btn--play" data-action="pr-edit" data-sloka-n="${item.n}">✎ Edit / Proofread</button>
        </div>
        <p class="proofread-card__text" lang="sa">${escapeHtml(item.deva.join("\n"))}</p>
        ${m ? `<p class="student-email">Last edited by ${escapeHtml(m.edited_by)} · ${formatDate(m.edited_at)}${m.note ? ` · ${escapeHtml(m.note)}` : ""}</p>` : ""}
      </article>`;
    }).join("")}</div>`;
  }

  /* ------------------------------------------------------------------------
     Audio Streaming (Versioned Cache!) + Teacher Drive Upload
     ------------------------------------------------------------------------ */
  async function fetchAndPlayDriveAudio(action, idPayload, mountId, cacheKey) {
    const mount = document.getElementById(mountId);
    if (audioUrlCache.has(cacheKey)) {
      if (mount) mount.innerHTML = `<audio controls autoplay src="${audioUrlCache.get(cacheKey)}" class="full-audio"></audio>`;
      return;
    }
    if (mount) mount.innerHTML = `<p class="rec-note">Loading private audio from Google Drive…</p>`;
    try {
      const res = await apiCall(action, idPayload);
      if (!res.ok) { if (mount) mount.innerHTML = `<p class="rec-note rec-note--err">${escapeHtml(res.message)}</p>`; return; }
      const { url } = base64ToBlobUrl(res.audio_base64, res.mime_type);
      audioUrlCache.set(cacheKey, url);
      if (mount) mount.innerHTML = `<audio controls autoplay src="${url}" class="full-audio"></audio>`;
    } catch (err) {
      if (mount) mount.innerHTML = `<p class="rec-note rec-note--err">Failed to load audio: ${escapeHtml(err.message)}</p>`;
    }
  }

  document.getElementById("connect-drive-btn").addEventListener("click", async () => {
    try { await requestTeacherDriveToken(dashboard.me ? dashboard.me.email : ""); updateDriveStatusUI(); showToast("Google Drive connected ✓"); }
    catch (err) { showToast(`Drive connect failed: ${err.message}`); }
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) updateDriveStatusUI(); });

  const elMasterRecBtn = document.getElementById("master-rec-btn");
  const elMasterRecLabel = document.getElementById("master-rec-label");
  const elMasterDraftInfo = document.getElementById("master-draft-info");
  const elMasterWaveWrap = document.getElementById("master-waveform-wrap");
  const elMasterPreviewWrap = document.getElementById("master-preview-wrap");
  const elMasterPreviewAudio = document.getElementById("master-preview-audio");
  const elMasterPublishBtn = document.getElementById("master-publish-btn");
  const elMasterFileInput = document.getElementById("master-file-input");

  function setDraftMaster(blob, mime, duration, name) {
    if (draftMasterUrl) URL.revokeObjectURL(draftMasterUrl);
    draftMasterUrl = URL.createObjectURL(blob);
    draftMasterBlob = { blob, mime, duration, name };
    elMasterPreviewAudio.src = draftMasterUrl;
    elMasterPreviewWrap.classList.remove("hidden");
    elMasterDraftInfo.textContent = `${name} (${formatTime(duration)})`;
    elMasterPublishBtn.disabled = false;
  }

  elMasterRecBtn.addEventListener("click", async () => {
    if (activeRecorder) {
      const rec = activeRecorder;
      clearInterval(rec.timerId);
      cancelAnimationFrame(rec.rafId);
      if (rec.mediaRecorder.state !== "inactive") rec.mediaRecorder.stop();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      showToast("Microphone unavailable in this browser"); return;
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

      const recObj = { mediaRecorder, stream, audioCtx, timerId: 0, rafId: 0 };
      activeRecorder = recObj;
      elMasterRecBtn.classList.add("is-recording");
      elMasterRecLabel.textContent = "Stop Recording";
      elMasterWaveWrap.classList.remove("hidden");

      mediaRecorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
      mediaRecorder.onstop = () => {
        clearInterval(recObj.timerId);
        cancelAnimationFrame(recObj.rafId);
        stream.getTracks().forEach((t) => t.stop());
        if (audioCtx) audioCtx.close().catch(() => {});
        if (activeRecorder === recObj) activeRecorder = null;
        elMasterRecBtn.classList.remove("is-recording");
        elMasterRecLabel.textContent = "Record Live";
        elMasterWaveWrap.classList.add("hidden");
        const blob = new Blob(chunks, { type: mediaRecorder.mimeType || mime || "audio/webm" });
        if (blob.size === 0) { showToast("Empty recording discarded"); return; }
        setDraftMaster(blob, blob.type, Math.max(0.5, (Date.now() - startAt) / 1000), "Live recording");
      };
      mediaRecorder.start();

      recObj.timerId = setInterval(() => { document.getElementById("master-rec-timer").textContent = formatTime((Date.now() - startAt) / 1000); }, 250);
      const draw = () => {
        if (activeRecorder !== recObj) return;
        if (analyser && freqData) {
          analyser.getByteFrequencyData(freqData);
          document.querySelectorAll("#master-wave-bars span").forEach((sp, i) => {
            sp.style.height = `${Math.max(4, Math.round(((freqData[i % freqData.length] || 0) / 255) * 22))}px`;
          });
        }
        recObj.rafId = requestAnimationFrame(draw);
      };
      recObj.rafId = requestAnimationFrame(draw);
    } catch (err) { showToast(`Mic error: ${err.message}`); }
  });

  document.getElementById("master-upload-btn").addEventListener("click", () => { elMasterFileInput.value = ""; elMasterFileInput.click(); });
  elMasterFileInput.addEventListener("change", (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    if (file.size > MAX_AUDIO_BYTES) { showToast("File exceeds 8 MB limit. Please compress to MP3/M4A."); elMasterFileInput.value = ""; return; }
    elMasterPublishBtn.disabled = true;
    const tmpUrl = URL.createObjectURL(file);
    const tmpAudio = new Audio(tmpUrl);
    tmpAudio.onloadedmetadata = () => { URL.revokeObjectURL(tmpUrl); setDraftMaster(file, file.type || "audio/mpeg", tmpAudio.duration || 0, file.name); };
    tmpAudio.onerror = () => { URL.revokeObjectURL(tmpUrl); setDraftMaster(file, file.type || "audio/mpeg", 0, file.name); };
  });

  document.querySelectorAll("input[name='master-vis']").forEach((r) => {
    r.addEventListener("change", () => document.getElementById("master-student-picker").classList.toggle("hidden", r.value !== "selected" || !r.checked));
  });
  document.querySelectorAll("input[name='edit-audio-vis']").forEach((r) => {
    r.addEventListener("change", () => document.getElementById("edit-audio-student-picker").classList.toggle("hidden", r.value !== "selected" || !r.checked));
  });

  elMasterPublishBtn.addEventListener("click", async () => {
    if (!draftMasterBlob) return;
    const slokaN = parseInt(document.getElementById("master-sloka-n").value, 10);
    if (isNaN(slokaN) || slokaN < 0 || slokaN > 315) { showToast("Enter śloka 0 to 315."); return; }
    const vis = (document.querySelector("input[name='master-vis']:checked") || {}).value || "all";
    const assigned = Array.from(document.querySelectorAll("#master-student-picker input:checked")).map((c) => c.value);
    if (vis === "selected" && assigned.length === 0) { showToast("Select at least one student."); return; }

    await withBusy(elMasterPublishBtn, "Publishing…", async () => {
      try {
        let driveToken = getSavedDriveToken();
        if (!driveToken) {
          driveToken = await requestTeacherDriveToken(dashboard.me ? dashboard.me.email : "");
          updateDriveStatusUI();
        }
        const ext = draftMasterBlob.mime.includes("mp3") || draftMasterBlob.mime.includes("mpeg") ? "mp3"
          : draftMasterBlob.mime.includes("wav") ? "wav"
          : draftMasterBlob.mime.includes("mp4") || draftMasterBlob.mime.includes("m4a") ? "m4a" : "webm";
        const fileName = `master_sloka${String(slokaN).padStart(3, "0")}_${Date.now()}.${ext}`;
        const shareTarget = (dashboard.me && dashboard.me.email === dashboard.admin_email) ? "" : dashboard.admin_email;
        const driveFileId = await uploadAudioToTeacherDrive({
          accessToken: driveToken, blob: draftMasterBlob.blob, fileName, mimeType: draftMasterBlob.mime, shareWithEmail: shareTarget,
        });
        const res = await apiCall("teacherRegisterDriveAudio", {
          sloka_n: slokaN,
          title: document.getElementById("master-title").value.trim() || `Śloka ${slokaN} Master`,
          drive_file_id: driveFileId,
          mime_type: draftMasterBlob.mime,
          duration: draftMasterBlob.duration,
          visibility: vis,
          assigned_emails: assigned,
        });
        if (!res.ok) {
          await trashTeacherDriveFile(driveToken, driveFileId).catch(() => {});
          showToast(res.message || "Registration failed");
        } else {
          showToast(`Saved to your Drive & published for Śloka ${slokaN}!`);
          if (draftMasterUrl) { URL.revokeObjectURL(draftMasterUrl); draftMasterUrl = ""; }
          draftMasterBlob = null;
          elMasterFileInput.value = "";
          elMasterPreviewWrap.classList.add("hidden");
          elMasterDraftInfo.textContent = "Published ✓";
          document.getElementById("master-title").value = "";
          await loadDashboard();
        }
      } catch (err) {
        updateDriveStatusUI();
        showToast(`Upload error: ${err.message}`);
      }
    });
    elMasterPublishBtn.disabled = !draftMasterBlob;
  });

  /* ------------------------------------------------------------------------
     Proofreading Modal Wiring
     ------------------------------------------------------------------------ */
  proofreadModal = createProofreadModal(async () => {
    await loadProofreadTabData();
  });

  /* ------------------------------------------------------------------------
     Switch Tabs helper (scrolls to top & wires ARIA cleanly)
     ------------------------------------------------------------------------ */
  function switchTab(tabName) {
    activeTab = tabName;
    document.querySelectorAll("[data-tab]").forEach((b) => {
      const on = b.dataset.tab === activeTab;
      b.setAttribute("aria-pressed", String(on));
      b.setAttribute("aria-selected", String(on));
    });
    document.getElementById("panel-teachers").classList.toggle("hidden", activeTab !== "teachers");
    document.getElementById("panel-students").classList.toggle("hidden", activeTab !== "students");
    document.getElementById("panel-audio").classList.toggle("hidden", activeTab !== "audio");
    document.getElementById("panel-submissions").classList.toggle("hidden", activeTab !== "submissions");
    document.getElementById("panel-proofread").classList.toggle("hidden", activeTab !== "proofread");
    window.scrollTo({ top: 0, behavior: "smooth" });
    if (activeTab === "proofread" && !proofreadData) loadProofreadTabData();
  }

  /* ------------------------------------------------------------------------
     Backdrop Close for All Modals
     ------------------------------------------------------------------------ */
  document.querySelectorAll(".modal-dialog").forEach((dlg) => {
    dlg.addEventListener("click", (ev) => { if (ev.target === dlg) dlg.close(); });
  });

  /* ------------------------------------------------------------------------
     Delegated Events
     ------------------------------------------------------------------------ */
  document.addEventListener("click", async (ev) => {
    const closeBtn = ev.target.closest("[data-close-dialog]");
    if (closeBtn) { document.getElementById(closeBtn.dataset.closeDialog).close(); return; }

    const tabBtn = ev.target.closest("[data-tab]");
    if (tabBtn) { switchTab(tabBtn.dataset.tab); return; }

    const sfBtn = ev.target.closest("[data-student-filter]");
    if (sfBtn) {
      studentFilter = sfBtn.dataset.studentFilter;
      document.querySelectorAll("[data-student-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.studentFilter === studentFilter)));
      renderStudents(); return;
    }

    const subBtn = ev.target.closest("[data-sub-filter]");
    if (subBtn) {
      subFilter = subBtn.dataset.subFilter;
      document.querySelectorAll("[data-sub-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.subFilter === subFilter)));
      renderSubmissionsQueue(); return;
    }

    const prBtn = ev.target.closest("[data-pr-filter]");
    if (prBtn) {
      prFilter = prBtn.dataset.prFilter;
      document.querySelectorAll("[data-pr-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.prFilter === prFilter)));
      renderProofreadPanel(); return;
    }

    const btn = ev.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === "pr-edit" && proofreadData) {
      const n = Number(btn.dataset.slokaN);
      const src = n === 0 ? proofreadData.invocation : n === 316 ? proofreadData.colophon : proofreadData.verses.find((v) => v.n === n);
      if (!src) return;
      const meta = (proofreadData.proofread_meta || {})[String(n)];
      proofreadModal.open({
        slokaN: n,
        scripts: { deva: src.deva, grantha: src.grantha, tamil: src.tamil, iast: src.iast },
        initialScript: "deva",
        verified: Boolean(meta && meta.verified),
      });
      return;
    }

    if (action === "revert-sloka") {
      if (!confirm("Revert this śloka to its previous text across all 4 scripts?")) return;
      await withBusy(btn, "Reverting…", async () => {
        const res = await apiCall("revertSlokaEdit", { log_id: btn.dataset.logId });
        if (res.ok) { showToast(`Reverted Śloka ${res.sloka_n}`); await loadProofreadTabData(); }
        else showToast(res.message);
      });
      return;
    }

    if (action === "toggle-teacher-active") {
      const t = dashboard.teachers.find((x) => x.email === btn.dataset.email);
      if (!t) return;
      await withBusy(btn, "Updating…", async () => {
        const res = await apiCall("adminSaveTeacher", { ...t, active: !t.active });
        if (res.ok) {
          showToast(`${t.name || t.email} ${!t.active ? "resumed" : "paused"}${res.affected_students ? ` (${res.affected_students} student(s) paused)` : ""}`);
          await loadDashboard();
        } else showToast(res.message);
      });
      return;
    }
    if (action === "edit-teacher") {
      const t = dashboard.teachers.find((x) => x.email === btn.dataset.email);
      if (!t) return;
      const dlg = document.getElementById("teacher-dialog");
      showModalError(dlg, "");
      document.getElementById("teacher-dialog-title").textContent = "Edit Teacher";
      document.getElementById("tch-email").value = t.email;
      document.getElementById("tch-email").readOnly = true;
      document.getElementById("tch-name").value = t.name;
      document.getElementById("tch-batch").value = t.batch;
      document.getElementById("tch-active").checked = t.active;
      document.getElementById("tch-notes").value = t.notes;
      dlg.showModal();
      return;
    }
    if (action === "delete-teacher") {
      if (!confirm(`Remove teacher ${btn.dataset.email}? Their students will be safely paused & unassigned.`)) return;
      await withBusy(btn, "Removing…", async () => {
        const res = await apiCall("adminDeleteTeacher", { email: btn.dataset.email });
        if (res.ok) { showToast(`Removed teacher. ${res.unassigned_and_paused_students} student(s) paused & unassigned.`); await loadDashboard(); }
        else showToast(res.message);
      });
      return;
    }

    if (action === "step-unlock") {
      const input = btn.closest(".student-card")?.querySelector(".unlock-input");
      if (input) input.value = String(Math.max(1, Math.min(315, (parseInt(input.value, 10) || 1) + Number(btn.dataset.delta))));
      return;
    }
    if (action === "save-unlock") {
      const u = dashboard.students.find((x) => x.email === btn.dataset.email);
      const input = btn.closest(".student-card")?.querySelector(".unlock-input");
      if (!u || !input) return;
      const val = Math.max(1, Math.min(315, parseInt(input.value, 10) || 1));
      await withBusy(btn, "Saving…", async () => {
        const res = await apiCall("teacherSaveStudent", { ...u, unlocked_up_to: val });
        if (res.ok) { showToast(`${u.name || u.email} unlocked up to Śloka ${val}`); await loadDashboard(); }
        else showToast(res.message);
      });
      return;
    }
    if (action === "toggle-active") {
      const u = dashboard.students.find((x) => x.email === btn.dataset.email);
      if (!u) return;
      await withBusy(btn, "Updating…", async () => {
        const res = await apiCall("teacherSaveStudent", { ...u, active: !u.active });
        if (res.ok) { showToast(`${u.name || u.email} ${!u.active ? "resumed" : "paused"}`); await loadDashboard(); }
        else showToast(res.message);
      });
      return;
    }
    if (action === "edit-student") {
      const u = dashboard.students.find((x) => x.email === btn.dataset.email);
      if (!u) return;
      const dlg = document.getElementById("student-dialog");
      showModalError(dlg, "");
      document.getElementById("student-dialog-title").textContent = "Edit Student";
      document.getElementById("stu-email").value = u.email;
      document.getElementById("stu-email").readOnly = true;
      document.getElementById("stu-name").value = u.name;
      renderTeacherOptionsSelect(u.teacher_email);
      document.getElementById("stu-batch").value = u.batch;
      document.getElementById("stu-unlocked").value = u.unlocked_up_to;
      document.getElementById("stu-active").checked = u.active;
      document.getElementById("stu-notes").value = u.notes;
      dlg.showModal();
      return;
    }
    if (action === "delete-student") {
      if (!confirm(`Remove student ${btn.dataset.email}?`)) return;
      await withBusy(btn, "Removing…", async () => {
        const res = await apiCall("teacherDeleteStudent", { email: btn.dataset.email });
        if (res.ok) { showToast(`Removed ${btn.dataset.email}`); await loadDashboard(); }
        else showToast(res.message);
      });
      return;
    }
    if (action === "open-request") {
      const u = dashboard.students.find((x) => x.email === btn.dataset.email);
      if (!u) return;
      const dlg = document.getElementById("request-dialog");
      showModalError(dlg, "");
      document.getElementById("req-student-email").value = u.email;
      document.getElementById("req-target-label").textContent = `Ask ${u.name || u.email} to record & send a śloka recitation (Unlocked: 1–${u.unlocked_up_to}).`;
      const slokaInput = document.getElementById("req-sloka-n");
      slokaInput.max = String(u.unlocked_up_to);
      slokaInput.value = "1";
      document.getElementById("req-note").value = "";
      dlg.showModal();
      return;
    }

    if (action === "play-master") {
      await fetchAndPlayDriveAudio("getTeacherAudio", { audio_id: btn.dataset.audioId }, `master-player-${btn.dataset.audioId}`, `master:${btn.dataset.audioId}`);
      return;
    }
    if (action === "edit-audio") {
      const a = dashboard.audios.find((x) => x.audio_id === btn.dataset.audioId);
      if (!a) return;
      const dlg = document.getElementById("audio-vis-dialog");
      showModalError(dlg, "");
      document.getElementById("edit-audio-id").value = a.audio_id;
      document.getElementById("edit-audio-title").value = a.title;
      document.querySelectorAll("input[name='edit-audio-vis']").forEach((r) => { r.checked = r.value === a.visibility; });
      renderMasterStudentPicker("edit-audio-student-picker", a.assigned_emails || []);
      document.getElementById("edit-audio-student-picker").classList.toggle("hidden", a.visibility !== "selected");
      dlg.showModal();
      return;
    }
    if (action === "delete-audio") {
      if (!confirm("Delete this master audio record?")) return;
      await withBusy(btn, "Deleting…", async () => {
        const res = await apiCall("teacherDeleteAudio", { audio_id: btn.dataset.audioId });
        if (res.ok) {
          if (audioUrlCache.has(`master:${btn.dataset.audioId}`)) {
            URL.revokeObjectURL(audioUrlCache.get(`master:${btn.dataset.audioId}`));
            audioUrlCache.delete(`master:${btn.dataset.audioId}`);
          }
          if (res.storage_mode === "teacher_drive" && res.drive_file_id) {
            const dt = getSavedDriveToken();
            if (dt) await trashTeacherDriveFile(dt, res.drive_file_id).catch(() => {});
          }
          showToast("Master audio deleted");
          await loadDashboard();
        } else showToast(res.message);
      });
      return;
    }
    if (action === "play-sub" || action === "jump-review") {
      const id = btn.dataset.reqId;
      const req = dashboard.requests.find((r) => r.req_id === id);
      const cacheKey = `sub:${id}:${req ? (req.submitted_at || "") : ""}`;
      if (activeTab !== "submissions" || !document.getElementById(`sub-${id}`)) {
        subFilter = "all";
        document.querySelectorAll("[data-sub-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.subFilter === "all")));
        renderSubmissionsQueue();
        switchTab("submissions");
      }
      requestAnimationFrame(() => {
        const el = document.getElementById(`sub-${id}`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
        if (action === "play-sub") fetchAndPlayDriveAudio("getSubmissionAudio", { req_id: id }, `sub-player-${id}`, cacheKey);
      });
      return;
    }
    if (action === "review-sub") {
      const id = btn.dataset.reqId;
      const fbEl = btn.closest(".sub-card")?.querySelector(".feedback-input");
      await withBusy(btn, "Saving…", async () => {
        const res = await apiCall("teacherReviewSubmission", { req_id: id, status: btn.dataset.status, teacher_feedback: fbEl ? fbEl.value.trim() : "" });
        if (res.ok) { showToast(btn.dataset.status === "approved" ? "Approved ✓" : "Re-record requested"); await loadDashboard(); }
        else showToast(res.message);
      });
      return;
    }
    if (action === "delete-req") {
      if (!confirm("Delete this request and any attached submission audio?")) return;
      await withBusy(btn, "Deleting…", async () => {
        const res = await apiCall("teacherDeleteRequest", { req_id: btn.dataset.reqId });
        if (res.ok) { showToast("Deleted request"); await loadDashboard(); }
        else showToast(res.message);
      });
      return;
    }
  });

  // Arrow-key navigation for tabs
  document.querySelector("[role='tablist']").addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft") return;
    const tabs = Array.from(document.querySelectorAll("[role='tab']:not(.hidden)"));
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    const next = tabs[(idx + (ev.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
    next.focus();
    switchTab(next.dataset.tab);
  });

  document.getElementById("student-search").addEventListener("input", (ev) => { studentQuery = ev.target.value; renderStudents(); });
  document.getElementById("admin-teacher-filter").addEventListener("change", (ev) => { teacherEmailFilter = ev.target.value; renderStudents(); });
  document.getElementById("proofread-search").addEventListener("input", (ev) => { prQuery = ev.target.value; renderProofreadPanel(); });

  document.getElementById("open-add-teacher-btn").addEventListener("click", () => {
    const dlg = document.getElementById("teacher-dialog");
    showModalError(dlg, "");
    document.getElementById("teacher-dialog-title").textContent = "Add Teacher";
    document.getElementById("tch-email").value = "";
    document.getElementById("tch-email").readOnly = false;
    document.getElementById("tch-name").value = "";
    document.getElementById("tch-batch").value = "";
    document.getElementById("tch-active").checked = true;
    document.getElementById("tch-notes").value = "";
    dlg.showModal();
  });

  document.getElementById("teacher-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const dlg = document.getElementById("teacher-dialog");
    await withBusy(document.getElementById("tch-save-btn"), "Saving…", async () => {
      const res = await apiCall("adminSaveTeacher", {
        email: document.getElementById("tch-email").value.trim(),
        name: document.getElementById("tch-name").value.trim(),
        batch: document.getElementById("tch-batch").value.trim(),
        active: document.getElementById("tch-active").checked,
        notes: document.getElementById("tch-notes").value.trim(),
      });
      if (res.ok) { dlg.close(); showToast(res.mode === "added" ? `Added teacher ${res.email}!` : `Updated teacher ${res.email}!`); await loadDashboard(); }
      else showModalError(dlg, res.message || "Save failed");
    });
  });

  document.getElementById("open-add-student-btn").addEventListener("click", () => {
    const dlg = document.getElementById("student-dialog");
    showModalError(dlg, "");
    document.getElementById("student-dialog-title").textContent = "Add Student";
    document.getElementById("stu-email").value = "";
    document.getElementById("stu-email").readOnly = false;
    document.getElementById("stu-name").value = "";
    renderTeacherOptionsSelect(dashboard.me ? dashboard.me.email : "");
    document.getElementById("stu-batch").value = "";
    document.getElementById("stu-unlocked").value = "10";
    document.getElementById("stu-active").checked = true;
    document.getElementById("stu-notes").value = "";
    dlg.showModal();
  });

  document.getElementById("student-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const dlg = document.getElementById("student-dialog");
    await withBusy(document.getElementById("stu-save-btn"), "Saving…", async () => {
      const payload = {
        email: document.getElementById("stu-email").value.trim(),
        name: document.getElementById("stu-name").value.trim(),
        batch: document.getElementById("stu-batch").value.trim(),
        unlocked_up_to: parseInt(document.getElementById("stu-unlocked").value, 10) || 10,
        active: document.getElementById("stu-active").checked,
        notes: document.getElementById("stu-notes").value.trim(),
      };
      if (isAdmin()) payload.teacher_email = document.getElementById("stu-teacher").value;
      const res = await apiCall("teacherSaveStudent", payload);
      if (res.ok) { dlg.close(); showToast(res.mode === "added" ? `Added ${res.email}!` : `Updated ${res.email}!`); await loadDashboard(); }
      else showModalError(dlg, res.message || "Save failed");
    });
  });

  document.getElementById("request-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const dlg = document.getElementById("request-dialog");
    await withBusy(document.getElementById("req-submit-btn"), "Sending…", async () => {
      const res = await apiCall("teacherRequestAudio", {
        student_email: document.getElementById("req-student-email").value,
        sloka_n: parseInt(document.getElementById("req-sloka-n").value, 10),
        teacher_note: document.getElementById("req-note").value.trim(),
      });
      if (res.ok) { dlg.close(); showToast("Practice audio request sent!"); await loadDashboard(); }
      else showModalError(dlg, res.message || "Failed to send request");
    });
  });

  document.getElementById("audio-vis-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const dlg = document.getElementById("audio-vis-dialog");
    await withBusy(document.getElementById("edit-audio-save-btn"), "Saving…", async () => {
      const vis = (document.querySelector("input[name='edit-audio-vis']:checked") || {}).value || "all";
      const assigned = Array.from(document.querySelectorAll("#edit-audio-student-picker input:checked")).map((c) => c.value);
      const res = await apiCall("teacherUpdateAudio", {
        audio_id: document.getElementById("edit-audio-id").value,
        title: document.getElementById("edit-audio-title").value.trim(),
        visibility: vis,
        assigned_emails: assigned,
      });
      if (res.ok) { dlg.close(); showToast("Audio access updated!"); await loadDashboard(); }
      else showModalError(dlg, res.message || "Update failed");
    });
  });

  document.getElementById("copy-auth-email-btn").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(elAuthEmailVal.textContent); showToast("Copied email address!"); } catch {}
  });
  document.getElementById("teacher-refresh-btn").addEventListener("click", () => {
    audioUrlCache.forEach((u) => URL.revokeObjectURL(u));
    audioUrlCache.clear();
    loadDashboard();
    if (proofreadData) loadProofreadTabData();
  });
  document.getElementById("teacher-signout-btn").addEventListener("click", () => S.signOutGoogle("index.html"));
  document.getElementById("auth-signout-btn").addEventListener("click", () => S.signOutGoogle("teacher.html"));

  initBackToTop();
  S.initPWA();
  boot();
})();
