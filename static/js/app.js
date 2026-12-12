/*Lost & Found Portal - App Frontend (Python + SQLite API backend)*/

(() => {
  "use strict";

  const CATEGORIES = [
    "Bags & Backpacks",
    "Wallets & IDs",
    "Phones & Gadgets",
    "Keys",
    "Clothing & Accessories",
    "Books & School Supplies",
    "Water Bottles & Lunch Boxes",
    "Documents",
    "Other"
  ];

  const LOCATIONS = [
    "Main Gate / Security",
    "Lobby / Reception",
    "Library",
    "Cafeteria",
    "Gym / Sports Area",
    "Classroom Building",
    "Laboratory",
    "Restroom",
    "Parking Area",
    "Hallway / Corridor",
    "Other (specify)"
  ];

  const COLORS = [
    "Black", "White", "Gray", "Blue", "Red", "Green", "Yellow", "Brown", "Pink", "Purple", "Orange", "Silver", "Gold", "Multicolor", "Other"
  ];

  const REMEMBER_KEY = "lf_remember_sn";
  const MAX_PHOTO_BYTES = 3 * 1024 * 1024; // 3MB upload limit (server validates too)
  const PHOTO_MAX_DIM = 1600;
  const PHOTO_QUALITY = 0.82;
  const API_BASE = "api";

  // ---------- State ----------
  let currentUser = null; // {id, student_no, full_name, role, program}
  let tries = 0;
  let lockedUntil = 0;
  let lastSubmit = { kind: null, ref: null, title: "", next: "" };
  let adminFilters = { q: "", kind: "all", status: "all", category: "all", location: "all", sort: "newest", from: "", to: "" };
  let adminSearchTimer = null;
  let toastTimer = null;
  let undoState = null; // { timeoutId }
  let myReportsCache = [];
  let myClaimsCache = [];
  let adminReportsCache = [];
  let publicReportsCache = [];
  let pendingAction = null; // e.g. { type: 'report', kind: 'lost' }
  let carouselSyncLock = 0;
  let carouselScrollTimer = null;
  let studentPage = "dashboard"; // dashboard (Home) | browse | notifications | myreports | settings | profile
  let myReportsFilter = "all"; // all | open | matched | resolved
  let browseFilters = { q: "", kind: "all", category: "all", location: "all", sort: "newest" };
  let reportReturnPage = "dashboard";
  let csrfToken = "";
  let adminPage = "dashboard";
  let adminData = { dashboard: null, reports: null, matches: null, claims: null, students: null, notifications: null, analytics: null, settings: null };
  let adminFiltersState = {
    reports: { kind: "all", status: "all", q: "", category: "all", location: "all", from: "", to: "", sort: "newest", page: 1 },
    matches: { status: "all", q: "", page: 1 },
    claims: { status: "all", q: "", page: 1 },
    students: { status: "all", q: "", sort: "newest", page: 1 },
    analytics: { period: "month", from: "", to: "" }
  };
  let adminTab = "lost";
  let adminSearchTimers = {};
  let adminModalOpen = false;
  let adminSidebarBound = false;

  // ---------- DOM ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ---------- Utilities ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const todayISO = () => {
    const d = new Date();
    const off = d.getTimezoneOffset();
    const local = new Date(d.getTime() - off * 60000);
    return local.toISOString().slice(0, 10);
  };
  const fmtDate = (isoDate) => {
    if (!isoDate) return "Unknown date";
    const d = new Date(String(isoDate).slice(0, 10) + "T00:00:00");
    if (Number.isNaN(d.getTime())) return esc(isoDate);
    return d.toLocaleDateString("en-PH", { month: "short", day: "numeric", year: "numeric" });
  };
  const fmtDateTime = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("en-PH", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  };
  const clampText = (v, max) => String(v || "").trim().slice(0, max);
  const normalize = (v) => String(v || "").toLowerCase().trim().replace(/\s+/g, " ");
  const debounce = (fn, ms) => {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  };
  const statusLabel = (r) => {
    if (r.status === "matched") return "Matched";
    if (r.status === "closed") return "Closed";
    if (r.status === "returned") return "Returned";
    if (r.status === "recovered") return "Recovered";
    if (r.status === "resolved" || r.done) return r.kind === "found" ? "Returned" : "Recovered";
    return "Open";
  };
  const statusClass = (r) => {
    if (r.status === "matched") return "matched";
    if (r.status === "closed") return "closed";
    if (r.status === "returned") return "returned";
    if (r.status === "recovered") return "recovered";
    if (r.status === "resolved" || r.done) return r.kind === "found" ? "returned" : "recovered";
    return "open";
  };
  const isResolved = (r) => ["resolved","closed","returned","recovered"].includes(r.status) || r.done === true;
  const displayLocation = (r) => {
    const area = r.location_area || r.location || "";
    const detail = r.location_detail || r.locationDetail || "";
    if (area === "Other (specify)") return detail || "Other";
    return area || detail || "";
  };
  const reportItemName = (r) => r.item_name || r.item || "Item";
  const reportDate = (r) => r.event_date || r.date || "";
  const reportContact = (r) => r.contact_info || r.contact || "";
  const reportOwnerName = (r) => r.owner_name || (r.owner && r.owner.full_name) || "";
  const reportOwnerIdLabel = (r) => r.owner_student_no || r.ownerId || "";
  const reportPhoto = (r) => r.photo_url || r.photoData || r.photo || "";
  const toLocalIso = (sqlDateTime) => {
    if (!sqlDateTime) return "";
    const s = String(sqlDateTime).replace(" ", "T");
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
  };

  function announce(message) {
    let sr = $("#sr-announce");
    if (!sr) {
      sr = document.createElement("div");
      sr.id = "sr-announce";
      sr.className = "sr-only";
      sr.setAttribute("aria-live", "polite");
      sr.setAttribute("aria-atomic", "true");
      document.body.appendChild(sr);
    }
    sr.textContent = "";
    window.setTimeout(() => { sr.textContent = message; }, 30);
  }

  function focusHeading() {
    const h = $("#page-title");
    if (h) {
      h.setAttribute("tabindex", "-1");
      h.focus({ preventScroll: false });
    } else {
      const main = (currentUser && currentUser.role !== "admin") ? $("#student-view") : $("#view");
      if (main) main.focus({ preventScroll: false });
    }
  }

  function scrollTop() {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ---------- Local UI prefs (non-record data) ----------
  const storage = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); return { ok: true }; } catch (e) { return { ok: false, error: e }; } },
    remove(key) { try { localStorage.removeItem(key); } catch (e) {} }
  };

  // ---------- API (Python + SQLite) ----------
  async function apiRequest(path, { method = "GET", body, formData } = {}) {
    const opts = { method, headers: { "Accept": "application/json" }, credentials: "same-origin" };
    if (method !== "GET" && method !== "HEAD" && csrfToken) {
      opts.headers["X-CSRF-Token"] = csrfToken;
    }
    if (formData) {
      opts.body = formData;
    } else if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    let res, text, data;
    try {
      res = await fetch(`${API_BASE}/${path}`, opts);
      text = await res.text();
    } catch (e) {
      const err = new Error("Cannot reach the server. Start it with \"python server.py\" and open http://127.0.0.1:8000/ (not by double-clicking the HTML file).");
      err.cause = e;
      throw err;
    }
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { ok: false, error: "Server returned an invalid response." }; }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function queryString(params = {}) {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== "" && !(typeof v === "number" && Number.isNaN(v))) q.set(k, String(v));
    });
    const qs = q.toString();
    return qs ? `?${qs}` : "";
  }

  const api = {
    me: () => apiRequest("me"),
    login: (student_no, password) => apiRequest("login", { method: "POST", body: { student_no, password } }),
    register: (student_no, full_name, password) => apiRequest("register", { method: "POST", body: { student_no, full_name, password } }),
    logout: () => apiRequest("logout", { method: "POST", body: {} }),
    myReports: () => apiRequest("reports/mine"),
    adminReports: (params = {}) => apiRequest("admin/reports" + queryString(params)),
    adminReport: (id) => apiRequest(`admin/reports/${id}`),
    adminModerateReport: (id, payload) => apiRequest(`admin/reports/${id}/moderate`, { method: "POST", body: payload }),
    adminUpdateReport: (id, payload) => apiRequest(`admin/reports/${id}/update`, { method: "POST", body: payload }),
    adminDashboard: () => apiRequest("admin/dashboard"),
    adminMatches: (params = {}) => apiRequest("admin/matches" + queryString(params)),
    adminMatch: (id) => apiRequest(`admin/matches/${id}`),
    adminMatchDecision: (id, payload) => apiRequest(`admin/matches/${id}/decision`, { method: "POST", body: payload }),
    adminClaims: (params = {}) => apiRequest("admin/claims" + queryString(params)),
    adminClaim: (id) => apiRequest(`admin/claims/${id}`),
    adminClaimStatus: (id, payload) => apiRequest(`admin/claims/${id}/status`, { method: "POST", body: payload }),
    adminStudents: (params = {}) => apiRequest("admin/students" + queryString(params)),
    adminStudent: (id) => apiRequest(`admin/students/${id}`),
    adminStudentCreate: (payload) => apiRequest("admin/students", { method: "POST", body: payload }),
    adminStudentUpdate: (id, payload) => apiRequest(`admin/students/${id}/update`, { method: "POST", body: payload }),
    adminStudentReset: (id, password) => apiRequest(`admin/students/${id}/reset-password`, { method: "POST", body: { new_password: password } }),
    adminNotifications: (params = {}) => apiRequest("admin/notifications" + queryString(params)),
    adminAnnounce: (payload) => apiRequest("admin/notifications/announce", { method: "POST", body: payload }),
    adminSettings: () => apiRequest("admin/settings"),
    adminSaveSettings: (payload) => apiRequest("admin/settings", { method: "POST", body: payload }),
    adminLookups: () => apiRequest("admin/lookups"),
    adminLookupAction: (payload) => apiRequest("admin/lookups", { method: "POST", body: payload }),
    adminAuditLogs: (params = {}) => apiRequest("admin/audit-logs" + queryString(params)),
    adminAnalytics: (params = {}) => apiRequest("admin/analytics" + queryString(params)),
    publicReports: (params = {}) => apiRequest("reports/public" + queryString(params)),
    createReport: (formData) => apiRequest("reports/create", { method: "POST", formData }),
    updateReport: (formData) => apiRequest("reports/update", { method: "POST", formData }),
    deleteReport: (id) => apiRequest("reports/delete", { method: "POST", body: { id } }),
    setStatus: (id, status) => apiRequest("reports/update", { method: "POST", body: { id, status } }),
    notifications: () => apiRequest("notifications"),
    notificationRead: (id) => apiRequest("notifications/read", { method: "POST", body: { id } }),
    notificationReadAll: () => apiRequest("notifications/read-all", { method: "POST" }),
    match: (id) => apiRequest(`matches/${id}`),
    createClaim: (payload) => apiRequest("claims/create", { method: "POST", body: payload }),
    myClaims: () => apiRequest("claims/mine"),
    updateProfile: (payload) => apiRequest("profile/update", { method: "POST", body: payload }),
    changePassword: (payload) => apiRequest("profile/password", { method: "POST", body: payload }),
    uploadAvatar: (formData) => apiRequest("profile/avatar", { method: "POST", formData })
  };

  function normalizeReport(r) {
    const createdAt = toLocalIso(r.created_at) || r.created_at || "";
    const updatedAt = toLocalIso(r.updated_at) || r.updated_at || "";
    const statusUpdatedAt = toLocalIso(r.status_updated_at) || r.status_updated_at || "";
    const photoUrl = r.photo_url ? String(r.photo_url) : (r.photo_path ? `uploads/${r.photo_path}` : "");
    return {
      id: r.id,
      ref: r.ref || "",
      user_id: r.user_id,
      kind: r.kind,
      status: r.status || "open",
      item_name: r.item_name || "",
      category: r.category || "Other",
      brand: r.brand || "",
      color: r.color || "",
      location_area: r.location_area || "",
      location_detail: r.location_detail || "",
      event_date: r.event_date || "",
      description: r.description || "",
      unique_mark: r.unique_mark || "",
      contact_info: r.contact_info || "",
      photo_path: r.photo_path || "",
      photo_url: photoUrl,
      created_at: r.created_at || "",
      updated_at: r.updated_at || "",
      status_updated_at: r.status_updated_at || "",
      owner_name: r.owner_name || "",
      owner_student_no: r.owner_student_no || "",
      // aliases for existing UI code
      item: r.item_name || "",
      location: r.location_area || "",
      locationDetail: r.location_detail || "",
      date: r.event_date || "",
      uniqueMark: r.unique_mark || "",
      contact: r.contact_info || "",
      photoData: photoUrl,
      ownerId: r.owner_student_no || String(r.user_id || ""),
      createdAt: createdAt || (r.event_date ? r.event_date + "T00:00:00.000Z" : ""),
      updatedAt,
      statusUpdatedAt,
      done: ["resolved","closed","returned","recovered"].includes(r.status)
    };
  }
  function normalizeReports(list) { return Array.isArray(list) ? list.map(normalizeReport) : []; }
  function getCurrentUser() { return currentUser; }
  function isAdmin() { return !!(currentUser && currentUser.role === "admin"); }

  async function refreshMyReports() {
    const data = await api.myReports();
    myReportsCache = normalizeReports(data.reports || []);
    return myReportsCache;
  }

  async function refreshMyClaims() {
    const data = await api.myClaims();
    myClaimsCache = Array.isArray(data.claims) ? data.claims : [];
    return myClaimsCache;
  }
  async function refreshAdminReports() {
    const data = await api.adminReports();
    adminReportsCache = normalizeReports(data.reports || []);
    return adminReportsCache;
  }
  async function refreshPublicReports() {
    const data = await api.publicReports({ status: "all" });
    publicReportsCache = normalizeReports(data.reports || []);
    return publicReportsCache;
  }
  function getReportById(reportId) {
    const idNum = Number(reportId);
    // Demo showcase reports are client-only, but browse/recent cards must still
    // be able to open their details modal.
    for (const pool of [myReportsCache, adminReportsCache, publicReportsCache, DEMO_REPORTS]) {
      const found = pool.find((r) => Number(r.id) === idNum || String(r.id) === String(reportId));
      if (found) return found;
    }
    return null;
  }


  // ---------- Toasts ----------
  function ensureToastRegion() {
    let region = $("#toast-region");
    if (!region) {
      region = document.createElement("div");
      region.id = "toast-region";
      region.className = "toast-region";
      region.setAttribute("aria-live", "polite");
      region.setAttribute("aria-atomic", "true");
      document.body.appendChild(region);
    }
    return region;
  }
  function clearUndoTimer() { if (undoState && undoState.timeoutId) window.clearTimeout(undoState.timeoutId); }
  function dismissToast() { const region = ensureToastRegion(); region.innerHTML = ""; clearUndoTimer(); undoState = null; }
  function showToast(message, type = "info", duration = 3500, opts = {}) {
    const region = ensureToastRegion();
    clearUndoTimer();
    undoState = null;
    region.innerHTML = `
      <div class="toast ${esc(type)}" role="status">
        <p>${esc(message)}</p>
        <div class="toast-actions">
          ${opts.actionLabel ? `<button type="button" class="toast-btn" id="toast-action">${esc(opts.actionLabel)}</button>` : ""}
          <button type="button" class="toast-close" id="toast-close" aria-label="Dismiss notification">&times;</button>
        </div>
      </div>`;
    $("#toast-close").onclick = dismissToast;
    if (opts.actionLabel && typeof opts.onAction === "function") {
      $("#toast-action").onclick = () => { try { opts.onAction(); } finally { dismissToast(); } };
    }
    if (duration > 0) {
      toastTimer = window.setTimeout(dismissToast, duration);
      if (opts.actionLabel) undoState = { timeoutId: toastTimer };
    }
  }

  // ---------- Photo (client-side compression before upload) ----------
  function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read the selected file."));
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(file);
    });
  }
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onerror = () => reject(new Error("The selected file is not a supported image."));
      img.onload = () => resolve(img);
      img.src = src;
    });
  }
  function estimateDataUrlBytes(dataUrl) {
    if (!dataUrl) return 0;
    const comma = dataUrl.indexOf(",");
    const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    return Math.floor((b64.length * 3) / 4);
  }
  async function compressImageFile(file, { maxDim = PHOTO_MAX_DIM, quality = PHOTO_QUALITY, maxBytes = 1200000 } = {}) {
    if (!file) return { ok: false, error: "No photo selected." };
    if (!file.type.startsWith("image/")) return { ok: false, error: "Please choose an image file (JPG, PNG, or WebP)." };
    if (file.size > MAX_PHOTO_BYTES * 4) return { ok: false, error: "This image is very large. Please choose a smaller photo." };
    const dataUrl = await readFileAsDataURL(file);
    const img = await loadImage(dataUrl);
    let width = img.width, height = img.height;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, width, height); ctx.drawImage(img, 0, 0, width, height);
    let q = quality;
    let out = canvas.toDataURL("image/jpeg", q);
    let attempts = 0;
    while (out.length > maxBytes * 1.37 && attempts < 6) {
      attempts++;
      if (q > 0.55) { q -= 0.1; }
      else {
        width = Math.max(320, Math.round(width * 0.85));
        height = Math.max(320, Math.round(height * 0.85));
        canvas.width = width; canvas.height = height;
        const ctx2 = canvas.getContext("2d");
        ctx2.fillStyle = "#ffffff"; ctx2.fillRect(0, 0, width, height); ctx2.drawImage(img, 0, 0, width, height);
        q = 0.72;
      }
      out = canvas.toDataURL("image/jpeg", q);
    }
    return { ok: true, dataUrl: out, width, height };
  }
  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl).split(",");
    const m = parts[0].match(/data:(.*?);base64/);
    const mime = m ? m[1] : "image/jpeg";
    const bin = atob(parts[1] || "");
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  // ---------- Auth ----------
  function formatStudentIdInput(value) {
    let v = String(value || "");
    if (/^[a-z]/i.test(v)) return v.toLowerCase().replace(/[^a-z]/g, "").slice(0, 10);
    v = v.replace(/\D/g, "").slice(0, 9);
    if (v.length > 4) v = v.slice(0, 4) + "-" + v.slice(4);
    return v;
  }
  function showLoginError(message) { const err = $("#err"); if (err) err.textContent = message || ""; }
  function openAuthModal(tab = "signin") {
    const modal = $("#auth-modal");
    if (!modal) return;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    switchAuthTab(tab);
    window.setTimeout(() => { const target = tab === "signup" ? $("#su-name") : $("#sn"); if (target) target.focus(); }, 50);
  }
  function closeAuthModal() {
    const modal = $("#auth-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    if (!document.querySelector(".modal.open")) document.body.style.overflow = "";
    showLoginError("");
    const signupErr = $("#signup-err"); if (signupErr) signupErr.textContent = "";
  }
  function switchAuthTab(tab) {
    const isSignin = tab !== "signup";
    $$("#auth-modal .auth-tab").forEach((btn) => {
      const active = btn.dataset.authTab === (isSignin ? "signin" : "signup");
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    const signin = $("#auth-panel-signin");
    const signup = $("#auth-panel-signup");
    if (signin) signin.hidden = !isSignin;
    if (signup) signup.hidden = isSignin;
  }
  async function handleLoginSubmit(e) {
    e.preventDefault();
    const idInput = $("#sn");
    const pwInput = $("#pw");
    const remember = $("#rm");
    const id = (idInput.value || "").trim();
    const pw = pwInput.value || "";
    if (Date.now() < lockedUntil) {
      const secs = Math.ceil((lockedUntil - Date.now()) / 1000);
      showLoginError(`Too many attempts. Try again in ${secs} second${secs === 1 ? "" : "s"}.`);
      return;
    }
    if (id !== "admin" && !/^\d{4}-\d{5}$/.test(id)) {
      showLoginError("Enter your student number as 4 digits, a dash, then 5 digits (example: 2024-00123).");
      idInput.focus(); return;
    }
    if (!pw) { showLoginError("Enter your password."); pwInput.focus(); return; }
    const loginBtn = $("#login-btn");
    if (loginBtn) { loginBtn.disabled = true; loginBtn.textContent = "Signing in..."; }
    try {
      const data = await api.login(id, pw);
      currentUser = data.user;
      if (data.csrf_token) csrfToken = data.csrf_token;
      tries = 0; lockedUntil = 0; showLoginError("");
      if (remember && remember.checked) storage.set(REMEMBER_KEY, id); else storage.remove(REMEMBER_KEY);
      pwInput.value = "";
      closeAuthModal();
      await showPortalAfterLogin();
    } catch (err) {
      tries += 1;
      if (tries >= 5) { lockedUntil = Date.now() + 30000; tries = 0; showLoginError("Too many attempts. Please wait 30 seconds before trying again."); }
      else {
        const left = 5 - tries;
        showLoginError((err.message || "Student number or password is incorrect.") + ` ${left} attempt${left === 1 ? "" : "s"} left.`);
      }
      pwInput.value = ""; pwInput.focus();
    } finally {
      if (loginBtn) { loginBtn.disabled = false; loginBtn.textContent = "Sign In"; }
    }
  }
  async function handleSignupSubmit(e) {
    e.preventDefault();
    const errBox = $("#signup-err");
    if (errBox) errBox.textContent = "";

    const nameInput = $("#su-name");
    const idInput = $("#su-id");
    const pwInput = $("#su-pw");
    const fullName = (nameInput.value || "").trim();
    const studentNo = (idInput.value || "").trim();
    const password = pwInput.value || "";
    const showError = (msg, focusEl) => { if (errBox) errBox.textContent = msg; if (focusEl) focusEl.focus(); };

    if (fullName.length < 2) return showError("Please enter your full name.", nameInput);
    if (!/^\d{4}-\d{5}$/.test(studentNo)) return showError("Enter your student number as 4 digits, a dash, then 5 digits (example: 2024-00123).", idInput);
    if (password.length < 6) return showError("Password must be at least 6 characters.", pwInput);

    const btn = $("#signup-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Creating account..."; }
    try {
      const data = await api.register(studentNo, fullName, password);
      currentUser = data.user;
      if (data.csrf_token) csrfToken = data.csrf_token;
      if (pwInput) pwInput.value = "";
      closeAuthModal();
      await showPortalAfterLogin();
      updateNavAuth();
      showToast(`Welcome, ${data.user.full_name}! Your account is ready.`, "success", 3500);
    } catch (err) {
      const fields = err.data && err.data.fields;
      const msg = fields ? Object.values(fields)[0] : (err.message || "Could not create your account. Please try again.");
      if (errBox) errBox.textContent = msg;
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "Create Account"; }
    }
  }
  let logoutTrigger = null;
  function openLogoutModal(trigger) {
    const modal = $("#logout-modal");
    if (!modal) return;
    logoutTrigger = trigger instanceof HTMLElement ? trigger : document.activeElement;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    window.setTimeout(() => { const cancel = $("#logout-cancel"); if (cancel) cancel.focus(); }, 50);
  }
  function closeLogoutModal({ restoreFocus = true } = {}) {
    const modal = $("#logout-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    if (!document.querySelector(".modal.open")) document.body.style.overflow = "";
    if (restoreFocus && logoutTrigger && document.contains(logoutTrigger)) {
      try { logoutTrigger.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
    logoutTrigger = null;
  }
  async function logout() {
    closeLogoutModal({ restoreFocus: false });
    closeMobileNav();
    closeNotificationsPanel();
    closeReportModal();
    closeMatchModal();
    try { await api.logout(); } catch (e) { /* ignore */ }
    currentUser = null; pendingAction = null; myReportsCache = []; myClaimsCache = []; adminReportsCache = [];
    csrfToken = ""; adminPage = "dashboard";
    studentPage = "dashboard"; lastSubmit = { kind: null, ref: null, title: "", next: "" };
    const portal = $("#portal"); if (portal) portal.hidden = true;
    const studentPortal = $("#student-portal"); if (studentPortal) studentPortal.hidden = true;
    const home = $("#site-home"); if (home) home.hidden = false;
    closeStudentProfileMenu();
    dismissToast(); showLoginError(""); updateNavAuth();
    await renderHomepageResults();
    window.scrollTo({ top: 0, behavior: "smooth" });
    showToast("You've been signed out.", "info", 2600);
  }

  // ---------- Notifications / Matches ----------
  let notificationsCache = [];
  let notificationInFlight = null;

  function closeNotificationsPanel() {
    const panel = $("#nav-notif-panel");
    const btn = $("#nav-notif-btn");
    if (panel) panel.hidden = true;
    if (btn) btn.setAttribute("aria-expanded", "false");
    closePortalNotificationsPanel();
    closeStudentNotificationsPanel();
  }

  function closeStudentNotificationsPanel() {
    const panel = $("#s-notif-panel");
    const btn = $("#s-notif-btn");
    if (panel) panel.hidden = true;
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function closePortalNotificationsPanel() {
    const panel = $("#portal-notif-panel");
    const btn = $("#portal-notif-btn");
    if (panel) panel.hidden = true;
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function toggleStudentNotificationsPanel() {
    const panel = $("#s-notif-panel");
    const btn = $("#s-notif-btn");
    if (!panel || !btn) return;
    const willOpen = panel.hidden;
    closeNotificationsPanel();
    panel.hidden = !willOpen;
    btn.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) refreshNotifications();
  }

  function closeStudentProfileMenu() {
    const menu = $("#s-profile-menu");
    const btn = $("#s-profile-btn");
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function toggleStudentProfileMenu() {
    const menu = $("#s-profile-menu");
    const btn = $("#s-profile-btn");
    if (!menu || !btn) return;
    const willOpen = menu.hidden;
    closeStudentNotificationsPanel();
    closeNotificationsPanel();
    menu.hidden = !willOpen;
    btn.setAttribute("aria-expanded", String(willOpen));
  }

  function togglePortalNotificationsPanel() {
    const panel = $("#portal-notif-panel");
    const btn = $("#portal-notif-btn");
    if (!panel || !btn) return;
    const willOpen = panel.hidden;
    closeNotificationsPanel();
    panel.hidden = !willOpen;
    btn.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) refreshNotifications();
  }

  function notificationMarkup(n) {
    const unread = !n.is_read;
    const invalid = n.match_status === "invalidated";
    const hint = invalid ? "No longer a valid match" : (n.match_id ? "View Match" : "");
    const itemLine = !invalid && n.other_item_name
      ? `<span class="notif-page-item-name">${esc(n.other_item_name)}${n.other_kind ? ` · ${esc(n.other_kind === "found" ? "Found item" : "Lost item")}` : ""}</span>`
      : "";
    const chip = n.match_id
      ? `<span class="notif-status-chip ${invalid ? "invalid" : (n.match_status === "confirmed" ? "confirmed" : "pending")}">${esc(matchStatusLabel(n.match_status))}</span>`
      : "";
    return `
      <button type="button" class="nav-notif-item${unread ? " unread" : ""}" data-notif-id="${n.id}" data-match-id="${invalid ? "" : (n.match_id || "")}" role="listitem">
        <span class="nav-notif-item-title">${esc(n.title || "Notification")}${unread ? " â€¢" : ""}</span>
        ${itemLine}
        <span class="nav-notif-item-msg">${esc(n.message || "")}</span>
        <span class="nav-notif-item-time">${chip}${chip ? " " : ""}${esc(fmtDateTime(n.created_at) || "")}${hint ? " · " + hint : ""}</span>
      </button>`;
  }

  function renderNotifications() {
    const unread = notificationsCache.filter((n) => !n.is_read).length;
    const listHtml = notificationsCache.map(notificationMarkup).join("");
    [["#nav-notif-list", "#nav-notif-empty", "#nav-notif-badge"], ["#portal-notif-list", "#portal-notif-empty", "#portal-notif-badge"], ["#s-notif-list", "#s-notif-empty", "#s-notif-badge"]].forEach(([listSel, emptySel, badgeSel]) => {
      const list = $(listSel);
      const empty = $(emptySel);
      const badge = $(badgeSel);
      if (list) list.innerHTML = listHtml;
      if (empty) empty.hidden = notificationsCache.length > 0;
      if (badge) {
        badge.textContent = String(unread);
        badge.hidden = unread === 0;
      }
    });
  }

  async function refreshNotifications({ silent = true } = {}) {
    if (!getCurrentUser()) return;
    if (notificationInFlight) return notificationInFlight;
    notificationInFlight = (async () => {
      try {
        const data = await api.notifications();
        notificationsCache = Array.isArray(data.notifications) ? data.notifications : [];
        renderNotifications();
      } catch (e) {
        if (!silent) showToast(e.message || "Could not load notifications.", "error", 3500);
      } finally {
        notificationInFlight = null;
      }
    })();
    return notificationInFlight;
  }

  function toggleNotificationsPanel() {
    const panel = $("#nav-notif-panel");
    const btn = $("#nav-notif-btn");
    if (!panel || !btn) return;
    const willOpen = panel.hidden;
    panel.hidden = !willOpen;
    btn.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) refreshNotifications();
  }

  function matchColumnMarkup(report, label) {
    if (!report) return `<div class="match-col"><div class="match-col-head">${esc(label)}</div><div class="match-col-body"><p class="match-empty">Report no longer available.</p></div></div>`;
    const img = reportPhoto(report)
      ? `<img class="match-col-img" src="${esc(reportPhoto(report))}" alt="${esc("Photo of " + (reportItemName(report) || "item"))}">`
      : `<div class="match-col-img placeholder">No photo available</div>`;
    const details = [
      report.category ? `Category: ${esc(report.category)}` : "",
      report.color ? `Color: ${esc(report.color)}` : "",
      report.brand ? `Brand / model: ${esc(report.brand)}` : "",
      `Location: ${esc(displayLocation(report) || "Not specified")}`,
      `Date: ${esc(fmtDate(reportDate(report)))}`,
      report.description ? `Description: ${esc(report.description)}` : "",
    ].filter(Boolean).map((t) => `<li>${t}</li>`).join("");
    return `
      <div class="match-col">
        <div class="match-col-head">${esc(label)} · ${esc(statusLabel(report))}</div>
        <div class="match-col-body">
          ${img}
          <h3 class="match-col-item">${esc(reportItemName(report))}</h3>
          <p class="match-col-ref">${esc(report.ref || "")}</p>
          <ul class="match-col-list">${details}</ul>
        </div>
      </div>`;
  }

  function openReportModal() {
    const modal = $("#report-modal");
    if (!modal) return;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    window.setTimeout(() => { const close = $("#report-modal-close"); if (close) close.focus(); }, 50);
  }

  function closeReportModal() {
    const modal = $("#report-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    if (!document.querySelector(".modal.open")) document.body.style.overflow = "";
  }

  async function openReportDetails(reportId) {
    const body = $("#report-modal-body");
    if (!body) return;
    let report = getReportById(reportId);
    if (!report) {
      try { await refreshPublicReports(); } catch (e) { /* ignore */ }
      report = getReportById(reportId);
    }
    if (!report) {
      body.innerHTML = `<p class="eyebrow auth-eyebrow">Report details</p><h2 class="modal-title" id="report-modal-title">Report unavailable</h2><p class="match-empty">This report may have been removed or is no longer visible.</p>`;
      openReportModal();
      return;
    }
    const isOwner = currentUser && Number(report.user_id) === Number(currentUser.id);
    const canSeeContact = isOwner || isAdmin();
    const resolved = isResolved(report);
    const photo = reportPhoto(report);
    const img = photo
      ? `<img class="report-detail-photo" src="${esc(photo)}" alt="${esc(reportItemName(report))}">`
      : `<div class="report-detail-photo placeholder"><span>No photo available</span></div>`;
    const contact = reportContact(report);
    const toggleLabel = resolved ? "Reopen report" : (report.kind === "found" ? "Mark as returned" : "Mark as recovered");
    const canClaim = !!currentUser && !isAdmin() && !isOwner && report.kind === "found"
      && !resolved && report.claim_state !== "returned" && report.moderation_status !== "pending" && report.moderation_status !== "rejected";
    let claimLostOptions = [];
    if (canClaim) {
      try { await refreshMyReports(); } catch (e) { /* keep the claim form usable without linked reports */ }
      claimLostOptions = myReportsCache.filter((r) => r.kind === "lost" && !isResolved(r));
    }
    body.innerHTML = `
      <p class="eyebrow auth-eyebrow">${report.kind === "found" ? "Found item" : "Lost item"} report</p>
      <h2 class="modal-title report-detail-title" id="report-modal-title">${esc(reportItemName(report))}</h2>
      <div class="report-detail-badges">
        ${renderKindBadge(report.kind)}
        ${renderStatusBadge(report)}
        <span class="report-detail-ref">${esc(report.ref || "No reference ID")}</span>
      </div>
      <div class="report-detail-grid">
        <div class="report-detail-media">${img}</div>
        <div>
          <dl class="report-detail-list">
            <div><dt>Category</dt><dd>${esc(report.category || "Uncategorized")}</dd></div>
            <div><dt>Color</dt><dd>${esc(report.color || "Not specified")}</dd></div>
            <div><dt>Brand / model</dt><dd>${esc(report.brand || "Not specified")}</dd></div>
            <div><dt>Location</dt><dd>${esc(displayLocation(report) || "Not specified")}</dd></div>
            <div><dt>Date ${report.kind === "found" ? "found" : "lost"}</dt><dd>${esc(fmtDate(reportDate(report)))}</dd></div>
            <div><dt>Reported on</dt><dd>${esc(fmtDate((report.createdAt || "").slice(0, 10) || reportDate(report)))}</dd></div>
            ${canSeeContact ? `<div><dt>Contact / location now</dt><dd>${esc(contact || "Not provided")}</dd></div>` : ""}
            ${report.owner_name ? `<div><dt>Reported by</dt><dd>${esc(report.owner_name)}${report.owner_student_no ? ` (${esc(report.owner_student_no)})` : ""}</dd></div>` : ""}
          </dl>
          <div class="report-detail-block">
            <h3>Description</h3>
            <p>${esc(report.description || "No additional description provided.")}</p>
          </div>
          ${report.unique_mark ? `<div class="report-detail-block"><h3>Distinct mark / identifier</h3><p>${esc(report.unique_mark)}</p></div>` : ""}
          ${!canSeeContact ? `<p class="report-detail-note">Contact details are kept private. If this looks like your item, coordinate with the Lost &amp; Found office or use the official claim process.</p>` : ""}
        </div>
      </div>
      ${isOwner ? `
        <div class="report-detail-actions">
          <button type="button" class="btn ghost small" data-report-modal-action="edit" data-id="${esc(String(report.id))}">Edit report</button>
          <button type="button" class="btn ghost small" data-report-modal-action="toggle" data-id="${esc(String(report.id))}">${toggleLabel}</button>
          <button type="button" class="btn ghost small danger" data-report-modal-action="delete" data-id="${esc(String(report.id))}">Delete report</button>
        </div>` : ""}
      ${canClaim ? `
        <div class="report-detail-actions">
          <button type="button" class="btn small" data-claim-start>Claim this item</button>
        </div>
        <section class="claim-form-panel" id="claim-form-panel" hidden>
          <h3>Claim this found item</h3>
          <p>Describe why the item belongs to you. The Lost &amp; Found office will review your claim and contact you with the next steps.</p>
          <form id="claim-form" novalidate>
            <label class="claim-field">
              <span>Why does this item belong to you?</span>
              <textarea name="explanation" rows="3" minlength="10" maxlength="2000" required placeholder="Explain when and where you lost the item and why you believe this is yours."></textarea>
            </label>
            <label class="claim-field">
              <span>Identifying details <em>(optional but helpful)</em></span>
              <textarea name="identifying_details" rows="2" maxlength="2000" placeholder="Marks, contents, serial numbers, or other details only the owner would know."></textarea>
            </label>
            <label class="claim-field">
              <span>Link one of your lost reports <em>(optional)</em></span>
              <select name="lost_report_id">
                <option value="">Do not link a lost report</option>
                ${claimLostOptions.map((r) => `<option value="${esc(String(r.id))}">${esc(reportItemName(r))} · ${esc(r.ref || "No reference")}</option>`).join("")}
              </select>
            </label>
            <div class="claim-form-actions">
              <button type="submit" class="btn small">Submit claim</button>
              <button type="button" class="btn ghost small" id="claim-form-cancel">Cancel</button>
            </div>
          </form>
        </section>` : ""}
    `;
    openReportModal();
    $$("[data-report-modal-action]", body).forEach((btn) => {
      btn.addEventListener("click", async () => {
        const action = btn.dataset.reportModalAction;
        const id = btn.dataset.id;
        closeReportModal();
        if (action === "edit") { reportReturnPage = studentPage; renderReportForm(null, id); }
        else if (action === "toggle") await toggleResolved(id, false);
        else if (action === "delete") await confirmDeleteReport(id, false);
      });
    });
    if (canClaim) {
      const panel = $("#claim-form-panel", body);
      const form = $("#claim-form", body);
      $("[data-claim-start]", body)?.addEventListener("click", () => {
        if (!panel) return;
        panel.hidden = !panel.hidden;
        if (!panel.hidden) form?.querySelector("textarea[name=explanation]")?.focus();
      });
      $("#claim-form-cancel", body)?.addEventListener("click", () => { if (panel) panel.hidden = true; });
      form?.addEventListener("submit", async (event) => {
        event.preventDefault();
        const submitBtn = form.querySelector("button[type=submit]");
        const payload = Object.fromEntries(new FormData(form).entries());
        payload.found_report_id = Number(report.id);
        if (payload.lost_report_id) payload.lost_report_id = Number(payload.lost_report_id);
        else delete payload.lost_report_id;
        if (String(payload.explanation || "").trim().length < 10) {
          showToast("Please explain why the item belongs to you (at least 10 characters).", "warn");
          form.querySelector("textarea[name=explanation]")?.focus();
          return;
        }
        if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "Submitting..."; }
        try {
          await api.createClaim(payload);
          myClaimsCache = [];
          closeReportModal();
          showToast("Claim submitted. The Lost & Found office will review it.", "success", 3600);
        } catch (err) {
          showToast(err.message || "Could not submit the claim.", "error");
          if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "Submit claim"; }
        }
      });
    }
  }

  function openMatchModal() {
    const modal = $("#match-modal");
    if (!modal) return;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    window.setTimeout(() => { const close = $("#match-close"); if (close) close.focus(); }, 50);
  }
  function closeMatchModal() {
    const modal = $("#match-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    if (!document.querySelector(".modal.open")) document.body.style.overflow = "";
  }

  async function openMatchDetails(matchId, notificationId) {
    if (!matchId) return;
    const grid = $("#match-grid");
    const chip = $("#match-score-chip");
    const reasons = $("#match-reasons");
    if (grid) grid.innerHTML = `<p class="match-empty">Loading match details...</p>`;
    if (chip) chip.textContent = "â€”";
    if (reasons) reasons.textContent = "";
    openMatchModal();
    closeNotificationsPanel();
    try {
      const data = await api.match(matchId);
      const score = Number(data.match && data.match.confidence_score || 0);
      if (chip) chip.textContent = `Confidence: ${Math.round(score)}%`;
      if (reasons) reasons.textContent = data.match && data.match.match_reasons ? `Based on: ${data.match.match_reasons}` : "";
      if (grid) grid.innerHTML = matchColumnMarkup(data.lost_report, "Lost Item") + matchColumnMarkup(data.found_report, "Found Item");
      const lost = data.lost_report || {};
      const found = data.found_report || {};
      const subtitle = $("#match-subtitle");
      if (subtitle) subtitle.textContent = `â€œ${reportItemName(lost)}â€ and â€œ${reportItemName(found)}â€ may refer to the same item.`;
      if (notificationId) {
        try { await api.notificationRead(notificationId); } catch (e) { /* ignore */ }
        notificationsCache = notificationsCache.map((n) => String(n.id) === String(notificationId) ? Object.assign({}, n, { is_read: true }) : n);
        renderNotifications();
        if (studentPage === "notifications") renderNotificationsPage(false);
      }
    } catch (e) {
      if (grid) grid.innerHTML = `<p class="match-empty">${esc(e.message || "Could not load match details.")}</p>`;
    }
  }
  function showHome() {
    const portal = $("#portal"); if (portal) portal.hidden = true;
    const studentPortal = $("#student-portal"); if (studentPortal) studentPortal.hidden = true;
    const home = $("#site-home"); if (home) home.hidden = false;
    closeAuthModal(); closeStudentProfileMenu(); updateNavAuth();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function updateNavAuth() {
    const loggedIn = !!currentUser;
    const navSignin = $("#nav-signin");
    const navSignup = $("#nav-signup");
    const navLogout = $("#nav-logout");
    const navNotifWrap = $("#nav-notif-wrap");
    const portalNotifWrap = $("#portal-notif-wrap");
    if (navSignin) navSignin.hidden = loggedIn;
    if (navSignup) navSignup.hidden = loggedIn;
    if (navLogout) navLogout.hidden = !loggedIn;
    if (navNotifWrap) navNotifWrap.hidden = !loggedIn;
    if (portalNotifWrap) portalNotifWrap.hidden = !loggedIn;
    if (loggedIn) refreshNotifications(); else { notificationsCache = []; renderNotifications(); closeNotificationsPanel(); closePortalNotificationsPanel(); closeStudentNotificationsPanel(); }
  }
  async function restoreSession() {
    try {
      const data = await api.me();
      if (data.authenticated && data.user) {
        currentUser = data.user;
        if (data.csrf_token) csrfToken = data.csrf_token;
        await showPortalAfterLogin(null, { restore: true });
        return true;
      }
    } catch (e) { /* no server session */ }
    return false;
  }


  // ---------- Rendering helpers ----------
  function userInitials(name) {
    return String(name || "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "U";
  }
  function getCurrentUser() { return currentUser; }
  function renderOptionList(values, selected, includeAllLabel) {
    const opts = [];
    if (includeAllLabel) opts.push(`<option value="all"${selected === "all" ? " selected" : ""}>${esc(includeAllLabel)}</option>`);
    for (const v of values) {
      const val = typeof v === "string" ? v : v.value;
      const label = typeof v === "string" ? v : v.label;
      opts.push(`<option value="${esc(val)}"${selected === val ? " selected" : ""}>${esc(label)}</option>`);
    }
    return opts.join("");
  }
  function renderStatusBadge(report) {
    const label = statusLabel(report);
    const cls = statusClass(report);
    return `<span class="status-badge ${cls}"><span class="status-dot" aria-hidden="true"></span>${esc(label)}</span>`;
  }
  function renderKindBadge(kind) { return `<span class="kind-badge ${kind}">${kind === "found" ? "Found" : "Lost"}</span>`; }
  function nextStepText(report) {
    if (report.kind === "found") return "Next step: Bring the item to the Security / Lost & Found Office as soon as possible. Keep this reference ID for follow-up.";
    return "Next step: Check back here for status updates. If someone reports a matching found item, the office may contact you using the details you provided.";
  }
  function photoMarkup(report, altPrefix = "Photo of") {
    const src = reportPhoto(report);
    if (src) return `<img class="thumb" src="${esc(src)}" alt="${esc(altPrefix + " " + (reportItemName(report) || "item"))}" loading="lazy">`;
    return `<div class="thumb placeholder" aria-hidden="true">No photo</div>`;
  }
  function reportDetailsMarkup(report, { showOwner = false } = {}) {
    const loc = displayLocation(report);
    const ownerName = reportOwnerName(report);
    const ownerId = reportOwnerIdLabel(report);
    const ownerLine = showOwner && (ownerName || ownerId)
      ? `<span><span class="meta-label">Reported by:</span> ${esc(ownerName || "Unknown")}${ownerId ? ` (${esc(ownerId)})` : ""}</span>` : "";
    const common = `
      <p><span class="meta-label">Reference:</span> <span class="ref">${esc(report.ref || "N/A")}</span></p>
      <p><span class="meta-label">${report.kind === "found" ? "Found at:" : "Last seen at:"}</span> ${esc(loc || "Not specified")}</p>
      <p><span class="meta-label">Date:</span> ${esc(fmtDate(reportDate(report)))}${report.category ? ` <span class="muted">·</span> <span class="meta-label">Category:</span> ${esc(report.category)}` : ""}</p>`;
    const detailsText = `
      ${(report.brand || report.color) ? `<p><span class="meta-label">Details:</span> ${esc([report.brand ? "Brand/Model: " + report.brand : "", report.color ? "Color: " + report.color : ""].filter(Boolean).join(" · "))}</p>` : ""}
      ${report.uniqueMark ? `<p><span class="meta-label">Distinct mark:</span> ${esc(report.uniqueMark)}</p>` : ""}
      ${report.description ? `<p><span class="meta-label">${report.kind === "found" ? "Notes" : "Description"}:</span> ${esc(report.description)}</p>` : ""}
      ${reportContact(report) ? `<p><span class="meta-label">${report.kind === "found" ? "Turnover / contact" : "Contact"}:</span> ${esc(reportContact(report))}</p>` : ""}`;
    const statusTime = report.statusUpdatedAt ? `<p class="muted-line"><span class="meta-label">Status updated:</span> ${esc(fmtDateTime(report.statusUpdatedAt))}</p>` : "";
    const edited = report.updatedAt && report.createdAt && report.updatedAt !== report.createdAt ? `<p class="muted-line"><span class="meta-label">Last edited:</span> ${esc(fmtDateTime(report.updatedAt))}</p>` : "";
    return { ownerLine, common, foundExtra: detailsText, statusTime, edited };
  }

  function avatarSource(user) {
    if (!user) return "";
    if (user.avatar_url) return user.avatar_url;
    if (user.avatar_path) return `uploads/${user.avatar_path}`;
    return "";
  }

  function renderUserChrome(user) {
    if (!user) return;
    const name = user.full_name || user.name || "User";
    const initials = userInitials(name);
    const metaText = (user.student_no || "") + (user.program ? " · " + user.program : "");
    const avatarUrl = avatarSource(user);

    // Admin / legacy portal chrome (kept for the admin dashboard).
    const av = document.getElementById("av");
    if (av) {
      if (avatarUrl) {
        av.innerHTML = `<img class="av-img" src="${esc(avatarUrl)}" alt="">`;
      } else {
        av.textContent = initials;
      }
    }
    const nm = document.getElementById("nm");
    if (nm) nm.textContent = name;
    const meta = document.getElementById("meta");
    if (meta) meta.textContent = metaText;
    const rolePill = document.getElementById("role-pill");
    if (rolePill) rolePill.textContent = user.role === "admin" ? "Staff / Admin" : "Student";

    // New student header chrome.
    const sName = document.getElementById("s-profile-name");
    if (sName) sName.textContent = (name.split(/\s+/).slice(0, 2).join(" ")) || "Student";
    const sMenuName = document.getElementById("s-profile-menu-name");
    if (sMenuName) sMenuName.textContent = name;
    const sMenuMeta = document.getElementById("s-profile-menu-meta");
    if (sMenuMeta) sMenuMeta.textContent = (user.student_no || "") + (user.program ? " · " + user.program : "");
    const sAvatar = document.getElementById("s-profile-avatar");
    if (sAvatar) {
      if (avatarUrl) sAvatar.innerHTML = `<img class="av-img" src="${esc(avatarUrl)}" alt="">`;
      else sAvatar.textContent = initials;
    }
  }

  // ---------- App shell ----------
  async function showPortalAfterLogin(requestedKind = null, opts = {}) {
    const user = getCurrentUser();
    if (!user) return;
    updateNavAuth();
    const home = document.getElementById('site-home');
    if (home) home.hidden = true;
    const legacyLogin = document.getElementById('login');
    if (legacyLogin) legacyLogin.hidden = true;
    const isAdminUser = user.role === 'admin';
    const adminPortal = document.getElementById('portal');
    const studentPortal = document.getElementById('student-portal');
    if (adminPortal) adminPortal.hidden = !isAdminUser;
    if (studentPortal) studentPortal.hidden = isAdminUser;
    renderUserChrome(user);

    const sidebar = document.getElementById('portal-sidebar');
    const adminSidebar = document.getElementById('admin-sidebar');
    const portalBody = $('.portal-body');
    const portal = document.getElementById('portal');
    if (sidebar) sidebar.hidden = isAdminUser;
    if (adminSidebar) adminSidebar.hidden = !isAdminUser;
    if (portalBody) {
      portalBody.classList.remove('portal-body-no-sidebar');
      portalBody.classList.toggle('admin-mode', isAdminUser);
    }
    if (portal) portal.classList.toggle('admin-mode', isAdminUser);
    const portalNotifWrap = $('#portal-notif-wrap');
    if (portalNotifWrap) portalNotifWrap.hidden = !isAdminUser;

    const action = pendingAction;
    pendingAction = null;
    const kind = requestedKind || (action && action.type === 'report' ? action.kind : null);

    try {
      if (isAdminUser) {
        bindAdminNav();
        if (kind) showToast('Admin accounts can review reports. Sign in with a student account to file a report.', 'warn', 4500);
        await renderAdmin();
      } else {
        await refreshMyReports();
        refreshNotifications({ silent: true }).catch(() => {});
        if (kind && (kind === 'lost' || kind === 'found')) {
          reportReturnPage = 'dashboard';
          studentPage = 'dashboard';
          updatePortalNav();
          renderReportForm(kind, null);
          window.scrollTo({ top: 0, behavior: 'smooth' });
          return;
        }
        setStudentPage(opts.restore ? 'dashboard' : (studentPage || 'dashboard'));
      }
      if (!opts.restore) renderHomepageResults();
    } catch (e) {
      showToast(e.message || 'Could not load your records from the server.', 'error', 5000);
      if (isAdminUser) renderAdmin(); else renderHome();
    }
  }

  function setPage(html) {
    const isAdmin = !!(currentUser && currentUser.role === "admin");
    const view = isAdmin ? $("#view") : ($("#student-view") || $("#view"));
    if (!view) return;
    view.innerHTML = isAdmin ? `<div class="admin-page">${html}</div>` : html;
    focusHeading();
  }
  function buildPageHead(title, lead, metaHtml = "") {
    return `
      <div class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">${title}</h1>
          <p class="lead">${lead}</p>
        </div>
        ${metaHtml ? `<div class="page-meta">${metaHtml}</div>` : ""}
      </div>`;
  }


  // ---------- Student portal navigation / pages ----------
  function updatePortalNav() {
    $$("[data-student-nav]").forEach((btn) => {
      const target = btn.dataset.studentNav;
      const active = target === studentPage || (target === "settings" && studentPage === "profile");
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
  }

  async function setStudentPage(page) {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;
    const allowed = ["dashboard", "browse", "myreports", "notifications", "settings", "profile"];
    studentPage = allowed.includes(page) ? page : "dashboard";
    updatePortalNav();
    closeNotificationsPanel();
    closePortalNotificationsPanel();
    closeStudentNotificationsPanel();
    closeStudentProfileMenu();
    if (studentPage === "browse") return renderBrowseItems();
    if (studentPage === "myreports") return renderMyReportsPage();
    if (studentPage === "notifications") return renderNotificationsPage();
    if (studentPage === "profile" || studentPage === "settings") return renderSettings();
    return renderDashboard();
  }

  // Backwards-compatible entry point used after report actions.
  async function renderHome() {
    return setStudentPage(studentPage || "dashboard");
  }

  function summaryCardMarkup(label, value, tone) {
    const icons = {
      lost: '<path d="M21 10c0 7-9 12-9 12S3 17 3 10a9 9 0 0 1 18 0Z"/><circle cx="12" cy="10" r="3"/>',
      found: '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78Z"/>',
      active: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    };
    const icon = icons[tone] || icons.active;
    return `
      <div class="summary-card ${tone || ""}">
        <span class="summary-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>
        </span>
        <div class="summary-body">
          <span class="summary-label">${esc(label)}</span>
          <strong class="summary-value">${esc(String(value))}</strong>
        </div>
      </div>`;
  }

  function wireStudentReportActions(root = document) {
    $$("[data-report-action]", root).forEach((btn) => {
      btn.addEventListener("click", async () => {
        const action = btn.dataset.reportAction;
        const reportId = btn.dataset.id;
        if (action === "view") openReportDetails(reportId);
        else if (action === "edit") { reportReturnPage = studentPage; renderReportForm(null, reportId); }
        else if (action === "toggle") await toggleResolved(reportId, false);
        else if (action === "delete") await confirmDeleteReport(reportId, false);
      });
    });
  }

  // Student card matching the public homepage carousel card (.result-card).
  function studentItemCardMarkup(report, opts = {}) {
    const { attrs = "", ariaLabel = "", extraBadge = "", hideStatus = false, active = false } = opts;
    const photo = reportPhoto(report);
    const kindLabel = report.kind === "found" ? "Found" : "Lost";
    const kindClass = report.kind === "found" ? "found" : "lost";
    const dateVal = reportDate(report);
    const date = dateVal ? fmtDate(dateVal) : "Date not specified";
    const loc = displayLocation(report) || "Location not specified";
    const desc = (report.description || "").trim();
    const shortDesc = desc.length > 120 ? desc.slice(0, 117) + "..." : desc;
    const descTitle = desc.length > 120 ? ` title="${esc(desc)}"` : "";
    const showStatusBadge = !hideStatus && normalizeValue(report.status || "open") !== "matched";
    const img = photo
      ? `<img class="result-photo" src="${esc(photo)}" alt="${esc(reportItemName(report) || "Reported item")}" loading="lazy">`
      : `<div class="result-photo placeholder" aria-hidden="true"><span>No photo available</span></div>`;
    return `
      <article class="result-card student-result-card${active ? " is-active" : ""}"${attrs ? " " + attrs : ""} role="button" tabindex="0"
        aria-label="${esc(ariaLabel || `${reportItemName(report) || "Item"} â€” ${kindLabel}. Open details.`)}">
        <div class="result-media">${img}</div>
        <div class="result-body">
          <div class="result-badges">
            <span class="kind-badge ${kindClass}">${kindLabel}</span>
            ${showStatusBadge ? `<span class="status-badge ${statusClass(report)}"><span class="status-dot" aria-hidden="true"></span>${esc(statusLabel(report))}</span>` : ""}
            ${extraBadge}
          </div>
          <h3 class="result-title">${esc(reportItemName(report) || "Unnamed item")}</h3>
          <ul class="result-meta">
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg><span>${esc(loc)}</span></li>
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg><span>${esc(date)}</span></li>
          </ul>
          <p class="result-desc"${descTitle}>${esc(shortDesc || "No additional description provided.")}</p>
          <div class="result-card-foot">
            <span class="result-category"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>${esc(report.category || "Uncategorized")}</span>
            ${report.ref ? `<span class="result-ref">${esc(report.ref)}</span>` : ""}
          </div>
        </div>
      </article>`;
  }

  function studentMatchCardMarkup(n, active = false) {
    if (n.match_status === "invalidated") return "";
    const pseudo = {
      kind: n.other_kind === "found" ? "found" : "lost",
      status: "open",
      item_name: n.other_item_name || n.title || "Potential match",
      category: n.other_category || "",
      description: n.other_item_description || n.message || "",
      location_area: n.other_location_area || "",
      location_detail: n.other_location_detail || "",
      event_date: n.other_event_date || "",
      ref: n.other_ref || "",
      photo_url: n.other_item_photo || "",
    };
    const statusText = n.match_status === "confirmed" ? "Confirmed match" : (n.match_status === "pending" ? "Awaiting review" : "Potential match");
    const chipCls = n.match_status === "confirmed" ? "confirmed" : "pending";
    const extraBadge = `<span class="notif-status-chip ${chipCls}">${esc(statusText)}</span>`;
    return studentItemCardMarkup(pseudo, {
      hideStatus: true,
      extraBadge,
      active,
      attrs: `data-home-match="${esc(String(n.match_id))}" data-home-notif="${esc(String(n.id))}"`,
      ariaLabel: `${pseudo.item_name} â€” ${pseudo.kind === "found" ? "Found item" : "Lost item"}. Open match details.`,
    });
  }

  function studentCarouselMarkup(cards, label) {
    if (!cards.length) return "";
    return `
      <div class="results-carousel student-carousel" data-student-carousel aria-label="${esc(label)}">
        <button type="button" class="carousel-arrow carousel-arrow-prev" data-student-carousel-nav="-1" aria-label="Previous items">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>
        </button>
        <div class="carousel-scroller" data-student-carousel-scroller>
          <div class="carousel-track">${cards.join("")}</div>
        </div>
        <button type="button" class="carousel-arrow carousel-arrow-next" data-student-carousel-nav="1" aria-label="Next items">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>
        </button>
      </div>`;
  }

  function wireStudentCarousels(root = document) {
    $$("[data-student-carousel]", root).forEach((carousel) => {
      if (carousel.dataset.studentCarouselBound === "1") return;
      carousel.dataset.studentCarouselBound = "1";
      const scroller = $("[data-student-carousel-scroller]", carousel);
      if (!scroller) return;
      const prev = $("[data-student-carousel-nav='-1']", carousel);
      const next = $("[data-student-carousel-nav='1']", carousel);
      const step = () => {
        const card = $(".result-card", scroller);
        return card ? card.getBoundingClientRect().width + 22 : 322;
      };
      const update = () => {
        const max = scroller.scrollWidth - scroller.clientWidth;
        if (prev) prev.disabled = scroller.scrollLeft <= 2;
        if (next) next.disabled = scroller.scrollLeft >= max - 2;
      };
      $$("[data-student-carousel-nav]", carousel).forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          scroller.scrollBy({ left: Number(btn.dataset.studentCarouselNav) * step() * 2, behavior: "smooth" });
        });
      });
      scroller.addEventListener("scroll", update, { passive: true });
      window.addEventListener("resize", update, { passive: true });
      update();
    });
  }

  function studentSearchMarkup() {
    return `
      <div class="search-shell student-search-shell">
        <form class="search-card" id="student-search-form" role="search" aria-label="Search lost and found items">
          <div class="search-field">
            <label class="search-label" for="student-search-status">Item Status</label>
            <div class="select-wrap">
              <select id="student-search-status" class="search-input">
                <option value="all">All Items</option>
                <option value="lost">Lost Items</option>
                <option value="found">Found Items</option>
              </select>
            </div>
          </div>
          <div class="search-divider" aria-hidden="true"></div>
          <div class="search-field">
            <label class="search-label" for="student-search-category">Item Category</label>
            <div class="select-wrap">
              <select id="student-search-category" class="search-input">
                <option value="all">All Categories</option>
                ${CATEGORIES.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="search-divider" aria-hidden="true"></div>
          <div class="search-field">
            <label class="search-label" for="student-search-location">Location</label>
            <div class="select-wrap">
              <select id="student-search-location" class="search-input">
                <option value="all">All Locations</option>
                ${LOCATIONS.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="search-action">
            <button type="submit" class="btn search-btn">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line></svg>
              <span>Find Items</span>
            </button>
          </div>
        </form>
      </div>`;
  }

  async function renderDashboard() {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;
    try { await refreshMyReports(); } catch (e) { showToast(e.message || "Could not refresh your reports.", "error"); }
    try { await refreshPublicReports(); } catch (e) { /* home still renders */ }
    try { await refreshNotifications({ silent: true }); } catch (e) { /* ignore */ }

    const firstName = (user.full_name || user.name || "Student").split(/\s+/)[0];
    const recentItems = [...DEMO_REPORTS, ...publicReportsCache]
      .filter((r) => Number(r.user_id) !== Number(user.id))
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
      .slice(0, 10);

    const seenMatches = new Set();
    const matchNotifs = notificationsCache.filter((n) => {
      if (!n.match_id || n.match_status === "invalidated") return false;
      const key = String(n.match_id);
      if (seenMatches.has(key)) return false;
      seenMatches.add(key);
      return true;
    }).slice(0, 8);

    const recentHtml = recentItems.length
      ? studentCarouselMarkup(recentItems.map((r, i) => studentItemCardMarkup(r, {
          active: i === 0,
          attrs: `data-view-report="${esc(String(r.id))}"`,
          ariaLabel: `${reportItemName(r)} â€” ${r.kind === "found" ? "Found" : "Lost"} item. Open report details.`,
        })), "Recently posted items")
      : `<div class="empty student-empty"><strong>No items posted yet</strong><p>Be the first to share a lost or found item with the community.</p></div>`;

    const matchesSection = matchNotifs.length ? `
      <section class="section student-matches-section" aria-labelledby="student-matches-title">
        <div class="student-home-container">
          <div class="section-head-row">
            <div>
              <p class="section-eyebrow">For you</p>
              <h2 id="student-matches-title" class="section-title">Potential matches</h2>
              <p class="section-sub">We found reports that may belong to your lost or found items. Review the details before taking action.</p>
            </div>
            <button type="button" class="btn ghost small" data-student-nav="notifications">View notifications</button>
          </div>
          ${studentCarouselMarkup(matchNotifs.map((n, i) => studentMatchCardMarkup(n, i === 0)).filter(Boolean), "Potential matches")}
        </div>
      </section>` : "";

    setPage(`
      <div class="student-home">
        <section class="hero student-hero" aria-label="Student home hero">
          <div class="hero-bg" aria-hidden="true">
            <img src="static/images/hero-campus1.jpg" alt="" class="hero-bg-img" fetchpriority="high">
            <div class="hero-overlay"></div>
          </div>
          <div class="hero-inner">
            <div class="hero-copy">
              <p class="hero-eyebrow">Student Portal</p>
              <h1 id="page-title" tabindex="-1" class="hero-title">Hello, <span class="hero-title-accent">${esc(firstName)}!</span></h1>
              <p class="hero-desc">Report missing belongings, discover recovered items, and keep track of every case in one place. Your next lost-and-found update starts here.</p>
              <p class="hero-note">
                <span class="hero-note-icon" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 12-9 12S3 17 3 10a9 9 0 0 1 18 0Z"></path><circle cx="12" cy="10" r="3"></circle></svg>
                </span>
                <span>Your lost belongings might already be waiting for you.</span>
              </p>
              <div class="hero-actions">
                <button type="button" class="btn hero-btn-primary" data-home-action="lost">Report Lost Item</button>
                <button type="button" class="btn ghost hero-btn-secondary" data-home-action="found">Report Found Item</button>
              </div>
            </div>
          </div>
          ${studentSearchMarkup()}
        </section>

        <section class="section section-results student-recent-section" aria-labelledby="student-recent-title">
          <div class="student-home-container">
            <div class="section-head-row">
              <div>
                <p class="section-eyebrow">Fresh from campus</p>
                <h2 id="student-recent-title" class="section-title">Recently posted items</h2>
                <p class="section-sub">The latest lost and found reports from other students. Open a card to see the full details.</p>
              </div>
              <button type="button" class="btn ghost small" data-home-action="browse">Browse all items</button>
            </div>
            ${recentHtml}
          </div>
        </section>

        ${matchesSection}

        <section class="section section-actions student-actions-section" aria-labelledby="student-actions-title">
          <div class="student-home-container">
            <div class="section-head-center">
              <p class="section-eyebrow">Quick actions</p>
              <h2 id="student-actions-title" class="section-title">Report an item</h2>
              <p class="section-sub">Help reunite lost belongings with their owners by filing a report.</p>
            </div>
            <div class="action-cards">
              <article class="action-card">
                <div class="action-icon action-icon-lost" aria-hidden="true">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line><path d="M8.5 9a2.5 2.5 0 1 1 4.2 1.8c-.9.8-1.7 1.4-1.7 2.7"></path><line x1="11" y1="16" x2="11.01" y2="16"></line></svg>
                </div>
                <h3 class="action-title">Report Lost Item</h3>
                <p class="action-desc">Report something you've lost and let others help you find it.</p>
                <button type="button" class="btn action-btn" data-home-action="lost">Report Lost Item</button>
              </article>
              <article class="action-card">
                <div class="action-icon action-icon-found" aria-hidden="true">
                  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78Z"></path><path d="M12 8v5"></path><path d="M9.5 10.5 12 13l2.5-2.5"></path></svg>
                </div>
                <h3 class="action-title">Report Found Item</h3>
                <p class="action-desc">Found something? Submit a report to help return it to its owner.</p>
                <button type="button" class="btn action-btn" data-home-action="found">Report Found Item</button>
              </article>
            </div>
          </div>
        </section>

        <section class="section section-how student-how-section" aria-labelledby="student-how-title">
          <div class="student-home-container">
            <div class="section-head-center">
              <p class="section-eyebrow">Simple process</p>
              <h2 id="student-how-title" class="section-title">How it works</h2>
              <p class="section-sub">Three easy steps to report, find, and recover items.</p>
            </div>
            <div class="steps-grid">
              <div class="step-card">
                <div class="step-num">1</div>
                <h3>Report an Item</h3>
                <p>Submit a lost or found report with details like category, location, date, and a photo.</p>
              </div>
              <div class="step-card">
                <div class="step-num">2</div>
                <h3>Search &amp; Match</h3>
                <p>Browse reported items using filters, or review potential matches we find for your reports.</p>
              </div>
              <div class="step-card">
                <div class="step-num">3</div>
                <h3>Reconnect</h3>
                <p>Coordinate through the Lost &amp; Found office to verify ownership and return the item.</p>
              </div>
            </div>
          </div>
        </section>
      </div>
    `);

    $$('[data-home-action]', $("#student-view")).forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.dataset.homeAction;
        if (action === "browse") { setStudentPage("browse"); scrollTop(); return; }
        reportReturnPage = "dashboard";
        renderReportForm(action === "found" ? "found" : "lost", null);
        scrollTop();
      });
    });
    $$("[data-view-report]", $("#student-view")).forEach((el) => {
      const open = () => openReportDetails(el.getAttribute("data-view-report"));
      el.addEventListener("click", (e) => { e.stopPropagation(); open(); });
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    });
    $$("[data-home-match]", $("#student-view")).forEach((card) => {
      const open = () => openMatchDetails(card.getAttribute("data-home-match"), card.getAttribute("data-home-notif"));
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    });
    wireStudentCarousels($("#student-view"));
    const searchForm = $("#student-search-form");
    if (searchForm) {
      searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        browseFilters.kind = $("#student-search-status")?.value || "all";
        browseFilters.category = $("#student-search-category")?.value || "all";
        browseFilters.location = $("#student-search-location")?.value || "all";
        setStudentPage("browse");
        scrollTop();
      });
    }
    $$('[data-student-nav]', $("#student-view")).forEach((btn) => {
      btn.addEventListener("click", (e) => { e.preventDefault(); closeMobileNav(); setStudentPage(btn.dataset.studentNav); scrollTop(); });
    });
    updatePortalNav();
  }

  function filterMyReports(reports, filter) {
    if (filter === "open") return reports.filter((r) => !isResolved(r) && r.status !== "matched");
    if (filter === "matched") return reports.filter((r) => r.status === "matched");
    if (filter === "resolved") return reports.filter((r) => isResolved(r));
    return reports;
  }

  function studentReportCardMarkup(report) {
    const resolved = isResolved(report);
    const photo = reportPhoto(report);
    const toggleLabel = resolved ? "Reopen" : (report.kind === "found" ? "Mark returned" : "Mark recovered");
    const safeId = esc(String(report.id));
    const desc = (report.description || "").trim();
    const shortDesc = desc.length > 170 ? desc.slice(0, 167) + "..." : desc;
    const thumb = photo
      ? `<img class="my-report-thumb-img" src="${esc(photo)}" alt="${esc(reportItemName(report) || "Reported item")}" loading="lazy">`
      : `<span class="my-report-thumb-empty" aria-hidden="true">
           <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><path d="m21 15-5-5L5 21"></path></svg>
           <span>No photo</span>
         </span>`;
    return `
      <article class="my-report-card ${report.kind}${resolved ? " is-resolved" : ""}" data-report-id="${safeId}">
        <div class="my-report-thumb">${thumb}</div>
        <div class="my-report-body">
          <div class="my-report-head">
            <h3 class="my-report-title">${esc(reportItemName(report) || "Unnamed item")}</h3>
            <div class="my-report-badges">${renderKindBadge(report.kind)}${renderStatusBadge(report)}</div>
          </div>
          <ul class="my-report-meta">
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg><span>${esc(displayLocation(report) || "Location not specified")}</span></li>
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg><span>${esc(fmtDate(reportDate(report)))}</span></li>
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg><span>${esc(report.category || "Uncategorized")}</span></li>
          </ul>
          <p class="my-report-desc">${esc(shortDesc || "No additional description provided.")}</p>
          <div class="my-report-foot">
            <span class="my-report-ref">${esc(report.ref || "No reference ID")}</span>
            <div class="my-report-actions">
              <button type="button" class="btn ghost small" data-report-action="view" data-id="${safeId}">View details</button>
              <button type="button" class="btn ghost small" data-report-action="toggle" data-id="${safeId}">${toggleLabel}</button>
              <button type="button" class="btn ghost small" data-report-action="edit" data-id="${safeId}">Edit</button>
              <button type="button" class="btn ghost small danger" data-report-action="delete" data-id="${safeId}">Delete</button>
            </div>
          </div>
        </div>
      </article>`;
  }

  function myReportGroupMarkup(title, kind, reports) {
    const groupIcon = kind === "lost"
      ? '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line><path d="M8.5 9a2.5 2.5 0 1 1 4.2 1.8c-.9.8-1.7 1.4-1.7 2.7"></path><line x1="11" y1="16" x2="11.01" y2="16"></line></svg>'
      : '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78L12 21.23l8.84-8.84a5.5 5.5 0 0 0 0-7.78Z"></path><path d="M12 8v5"></path><path d="M9.5 10.5 12 13l2.5-2.5"></path></svg>';
    const list = reports.length
      ? `<div class="report-list my-report-list" data-myreport-list="${kind}">${reports.map(studentReportCardMarkup).join("")}</div>`
      : `<div class="empty my-report-empty"><strong>No ${kind} items yet</strong><p>${kind === "lost" ? "Report a lost item to start tracking it." : "Report an item you found to help return it."}</p></div>`;
    return `
      <section class="my-report-group ${kind}" aria-labelledby="my-${kind}-title">
        <div class="my-report-group-head">
          <div class="my-report-group-heading">
            <span class="my-report-group-icon" aria-hidden="true">${groupIcon}</span>
            <div>
              <h2 id="my-${kind}-title" class="my-report-group-title">${esc(title)} <span class="my-report-group-count">${reports.length}</span></h2>
              <p class="my-report-group-sub">${reports.length === 1 ? "1 report" : `${reports.length} reports`}</p>
            </div>
          </div>
          <button type="button" class="btn small" data-action="new-report" data-kind="${kind}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
            ${kind === "lost" ? "Report lost item" : "Report found item"}
          </button>
        </div>
        ${list}
      </section>`;
  }

  function claimStatusTone(status) {
    if (status === "approved" || status === "returned") return "ok";
    if (status === "rejected") return "danger";
    if (status === "info_required") return "warn";
    return "info";
  }

  function myClaimCardMarkup(claim) {
    const found = claim.found_report || {};
    const created = claim.created_at ? fmtDateTime(claim.created_at) : "";
    const note = (claim.explanation || "").trim();
    return `<article class="claim-card">
      <div class="claim-card-main">
        <div class="claim-card-head">
          <div>
            <h3>${esc(found.item_name || "Found item")}</h3>
            <p>${esc(found.ref || "No reference")}${created ? ` · Submitted ${esc(created)}` : ""}</p>
          </div>
          <span class="claim-status-pill ${claimStatusTone(claim.status)}">${esc(claim.status_label || claim.status || "Pending")}</span>
        </div>
        ${note ? `<p class="claim-card-note">${esc(note.length > 170 ? note.slice(0, 167) + "..." : note)}</p>` : ""}
        ${claim.verifier_name ? `<p class="claim-card-meta">Verified by ${esc(claim.verifier_name)}</p>` : ""}
      </div>
      <button type="button" class="btn ghost small" data-claim-found="${esc(String(found.id || ""))}">View item</button>
    </article>`;
  }

  function myClaimsSectionMarkup(claims) {
    return `<section class="my-claims-section" aria-labelledby="my-claims-title">
      <div class="my-claims-head">
        <div>
          <h2 id="my-claims-title">My claims</h2>
          <p>Track ownership claims you submitted for found items.</p>
        </div>
      </div>
      ${claims.length
        ? `<div class="claim-list">${claims.map(myClaimCardMarkup).join("")}</div>`
        : `<div class="empty my-report-empty"><strong>No claims yet</strong><p>Found an item that belongs to you? Open its details and choose Claim this item.</p></div>`}
    </section>`;
  }

  async function renderMyReportsPage() {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;
    try { await refreshMyReports(); } catch (e) { showToast(e.message || "Could not refresh your reports.", "error"); }
    let claims = [];
    try { claims = await refreshMyClaims(); } catch (e) { claims = []; }
    const reports = myReportsCache.slice();
    const noticeHtml = lastSubmit.ref ? renderSubmissionNotice(lastSubmit) : "";
    const lostCount = reports.filter((r) => r.kind === "lost").length;
    const foundCount = reports.filter((r) => r.kind === "found").length;
    const openCount = reports.filter((r) => !isResolved(r)).length;
    const filters = [
      ["all", "All reports", reports.length],
      ["open", "Active", filterMyReports(reports, "open").length],
      ["matched", "Matched", filterMyReports(reports, "matched").length],
      ["resolved", "Resolved", filterMyReports(reports, "resolved").length],
    ];

    setPage(`
      <div class="student-page">
        ${buildPageHead("My Reports", "Reports you submitted to the Lost &amp; Found office. Only you can view, edit, or delete these entries.", `<strong>${reports.length}</strong> total`)}
        ${noticeHtml}
        <div class="dash-summary" aria-label="Your report summary">
          ${summaryCardMarkup("Lost items", lostCount, "lost")}
          ${summaryCardMarkup("Found items", foundCount, "found")}
          ${summaryCardMarkup("Active reports", openCount, "active")}
        </div>
        <div class="filter-pills" role="tablist" aria-label="Filter my reports">
          ${filters.map(([value, label, count]) => `<button type="button" class="filter-pill${myReportsFilter === value ? " active" : ""}" data-myreport-filter="${value}" role="tab" aria-selected="${myReportsFilter === value ? "true" : "false"}">${label}<span class="filter-count">${count}</span></button>`).join("")}
        </div>
        <p class="list-count" id="myreports-count"></p>
        <div id="myreports-groups"></div>
        ${myClaimsSectionMarkup(claims)}
      </div>
    `);

    const renderList = () => {
      const filtered = filterMyReports(reports, myReportsFilter);
      const lost = filtered.filter((r) => r.kind === "lost");
      const found = filtered.filter((r) => r.kind === "found");
      const count = $("#myreports-count");
      if (count) count.textContent = `${filtered.length} report${filtered.length === 1 ? "" : "s"} shown`;
      const groups = $("#myreports-groups");
      if (groups) {
        groups.innerHTML = myReportGroupMarkup("My Lost Items", "lost", lost) + myReportGroupMarkup("My Found Items", "found", found);
        wireStudentReportActions(groups);
        $$('[data-action="new-report"]', groups).forEach((btn) => btn.addEventListener("click", () => {
          reportReturnPage = "myreports";
          renderReportForm(btn.dataset.kind, null);
        }));
      }
    };
    renderList();

    $$('[data-myreport-filter]', $("#student-view")).forEach((btn) => {
      btn.addEventListener("click", () => {
        myReportsFilter = btn.dataset.myreportFilter || "all";
        $$('[data-myreport-filter]', $("#student-view")).forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", String(active));
        });
        renderList();
      });
    });
    $$('[data-claim-found]', $("#student-view")).forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.claimFound;
        if (id) openReportDetails(id);
      });
    });
    const noticeClose = $("#notice-close");
    if (noticeClose) noticeClose.addEventListener("click", () => { lastSubmit = { kind: null, ref: null, title: "", next: "" }; renderMyReportsPage(); });
    const noticeAnother = $("#notice-another");
    if (noticeAnother) noticeAnother.addEventListener("click", () => { const k = lastSubmit.kind || "lost"; lastSubmit = { kind: null, ref: null, title: "", next: "" }; reportReturnPage = "myreports"; renderReportForm(k, null); });
  }

  function browseCardMarkup(report) {
    const photo = reportPhoto(report);
    const img = photo
      ? `<img class="item-card-img" src="${esc(photo)}" alt="${esc(reportItemName(report))}" loading="lazy">`
      : `<div class="item-card-img placeholder" aria-hidden="true"><span>No photo</span></div>`;
    const desc = (report.description || "").trim();
    const shortDesc = desc.length > 130 ? desc.slice(0, 127) + "..." : desc;
    return `
      <article class="item-card" data-view-report="${esc(String(report.id))}">
        <div class="item-card-media">${img}</div>
        <div class="item-card-body">
          <div class="result-badges">
            <span class="kind-badge ${report.kind === "found" ? "found" : "lost"}">${report.kind === "found" ? "Found" : "Lost"}</span>
            ${renderStatusBadge(report)}
            ${report.category ? `<span class="item-card-cat">${esc(report.category)}</span>` : ""}
          </div>
          <h3 class="item-card-title">${esc(reportItemName(report))}</h3>
          <ul class="item-card-meta">
            <li>${esc(displayLocation(report) || "Location not specified")}</li>
            <li>${esc(fmtDate(reportDate(report)))}</li>
          </ul>
          <p class="item-card-desc">${esc(shortDesc || "No additional description provided.")}</p>
          <div class="item-card-foot">
            <span class="item-card-ref">${esc(report.ref || "")}</span>
            <button type="button" class="btn ghost small" data-view-report="${esc(String(report.id))}">View details</button>
          </div>
        </div>
      </article>`;
  }

  function renderBrowseResults() {
    const container = $("#browse-results");
    const count = $("#browse-count");
    if (!container) return;
    const me = getCurrentUser();
    const q = normalizeValue(browseFilters.q);
    const allItems = [...DEMO_REPORTS, ...publicReportsCache];
    const filtered = allItems.filter((r) => {
      if (me && Number(r.user_id) === Number(me.id)) return false;
      if (browseFilters.kind !== "all" && r.kind !== browseFilters.kind) return false;
      if (browseFilters.category !== "all" && normalizeValue(r.category) !== normalizeValue(browseFilters.category)) return false;
      if (browseFilters.location !== "all" && normalizeValue(r.location_area) !== normalizeValue(browseFilters.location)) return false;
      if (q) {
        const haystack = normalizeValue([reportItemName(r), r.description, r.brand, r.color, r.category, r.location_detail, report.ref].join(" "));
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    if (count) count.textContent = `${filtered.length} item${filtered.length === 1 ? "" : "s"} found`;
    const sort = browseFilters.sort || "newest";
    const byCreated = (r) => String(r.created_at || r.createdAt || "");
    const byEvent = (r) => String(reportDate(r) || "");
    filtered.sort((a, b) => {
      if (sort === "oldest") return byCreated(a).localeCompare(byCreated(b)) || Number(a.id) - Number(b.id);
      if (sort === "name_asc") return reportItemName(a).localeCompare(reportItemName(b));
      if (sort === "name_desc") return reportItemName(b).localeCompare(reportItemName(a));
      if (sort === "date_desc") return byEvent(b).localeCompare(byEvent(a));
      if (sort === "date_asc") return byEvent(a).localeCompare(byEvent(b));
      return byCreated(b).localeCompare(byCreated(a)) || Number(b.id) - Number(a.id);
    });
    container.innerHTML = filtered.length
      ? filtered.map(browseCardMarkup).join("")
      : `<div class="empty"><strong>No items match your filters</strong><p>Try clearing the search or choosing a different category or location.</p></div>`;
    $$("[data-view-report]", container).forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        openReportDetails(el.getAttribute("data-view-report"));
      });
    });
  }

  async function renderBrowseItems() {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;
    try { await refreshPublicReports(); } catch (e) { showToast(e.message || "Could not load items to browse.", "error"); }
    const otherItemsCount = [...DEMO_REPORTS, ...publicReportsCache].filter((r) => Number(r.user_id) !== Number(user.id)).length;
    setPage(`
      <div class="student-page">
        ${buildPageHead("Browse Items", "Search every lost and found item posted across campus. Use the filters to narrow the list, then open a card for full details.", `<strong>${otherItemsCount}</strong> item${otherItemsCount === 1 ? "" : "s"} posted`)}
        <div class="browse-toolbar">
          <div class="field browse-search">
            <label for="browse-q">Items</label>
            <div class="browse-search-wrap">
              <span class="browse-search-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>
              </span>
              <input id="browse-q" type="search" placeholder="Search by item, brand, color, or reference ID..." value="${esc(browseFilters.q)}" autocomplete="off">
            </div>
          </div>
          <div class="field">
            <label for="browse-kind">Type</label>
            <select id="browse-kind">
              <option value="all"${browseFilters.kind === "all" ? " selected" : ""}>All items</option>
              <option value="lost"${browseFilters.kind === "lost" ? " selected" : ""}>Lost items</option>
              <option value="found"${browseFilters.kind === "found" ? " selected" : ""}>Found items</option>
            </select>
          </div>
          <div class="field">
            <label for="browse-category">Categories</label>
            <select id="browse-category">
              <option value="all"${browseFilters.category === "all" ? " selected" : ""}>All categories</option>
              ${CATEGORIES.map((c) => `<option value="${esc(c)}"${browseFilters.category === c ? " selected" : ""}>${esc(c)}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="browse-location">Location</label>
            <select id="browse-location">
              <option value="all"${browseFilters.location === "all" ? " selected" : ""}>All locations</option>
              ${LOCATIONS.map((l) => `<option value="${esc(l)}"${browseFilters.location === l ? " selected" : ""}>${esc(l)}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="browse-sort">Sort</label>
            <select id="browse-sort">
              <option value="newest"${browseFilters.sort === "newest" ? " selected" : ""}>Newest first</option>
              <option value="oldest"${browseFilters.sort === "oldest" ? " selected" : ""}>Oldest first</option>
              <option value="date_desc"${browseFilters.sort === "date_desc" ? " selected" : ""}>Item date (newest)</option>
              <option value="date_asc"${browseFilters.sort === "date_asc" ? " selected" : ""}>Item date (oldest)</option>
              <option value="name_asc"${browseFilters.sort === "name_asc" ? " selected" : ""}>Name (Aâ€“Z)</option>
              <option value="name_desc"${browseFilters.sort === "name_desc" ? " selected" : ""}>Name (Zâ€“A)</option>
            </select>
          </div>
        </div>
        <p class="list-count" id="browse-count"></p>
        <div id="browse-results" class="browse-grid" aria-live="polite"></div>
      </div>
    `);

    renderBrowseResults();
    const qInput = $("#browse-q");
    if (qInput) qInput.addEventListener("input", debounce(() => { browseFilters.q = qInput.value; renderBrowseResults(); }, 220));
    const kindSel = $("#browse-kind");
    if (kindSel) kindSel.addEventListener("change", () => { browseFilters.kind = kindSel.value; renderBrowseResults(); });
    const catSel = $("#browse-category");
    if (catSel) catSel.addEventListener("change", () => { browseFilters.category = catSel.value; renderBrowseResults(); });
    const locSel = $("#browse-location");
    if (locSel) locSel.addEventListener("change", () => { browseFilters.location = locSel.value; renderBrowseResults(); });
    const sortSel = $("#browse-sort");
    if (sortSel) sortSel.addEventListener("change", () => { browseFilters.sort = sortSel.value; renderBrowseResults(); });
  }

  function matchStatusLabel(status) {
    const s = String(status || "").toLowerCase();
    if (s === "pending") return "Potential match";
    if (s === "confirmed") return "Confirmed match";
    if (s === "invalidated") return "No longer a valid match";
    if (s === "rejected") return "Dismissed match";
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Notification";
  }

  function notificationPageItemMarkup(n) {
    const unread = !n.is_read;
    const invalid = n.match_status === "invalidated";
    const hint = invalid ? "No longer a valid match" : (n.match_id ? "View match" : "");
    const photo = !invalid ? (n.other_item_photo || "") : "";
    const thumb = photo
      ? `<img class="notif-page-thumb-img" src="${esc(photo)}" alt="${esc(n.other_item_name || "Item")}" loading="lazy">`
      : `<span class="notif-page-thumb-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>
        </span>`;
    const itemName = !invalid && n.other_item_name
      ? `<span class="notif-page-item-name">${esc(n.other_item_name)}${n.other_kind ? ` · ${esc(n.other_kind === "found" ? "Found item" : "Lost item")}` : ""}</span>`
      : "";
    const desc = !invalid && n.other_item_description
      ? `<span class="notif-page-desc">${esc(n.other_item_description.length > 160 ? n.other_item_description.slice(0, 157) + "..." : n.other_item_description)}</span>`
      : "";
    const statusChip = n.match_id
      ? `<span class="notif-status-chip ${invalid ? "invalid" : (n.match_status === "confirmed" ? "confirmed" : "pending")}">${esc(matchStatusLabel(n.match_status))}</span>`
      : "";
    return `
      <button type="button" class="notif-page-item${unread ? " unread" : ""}${invalid ? " invalid" : ""}" data-notif-id="${n.id}" data-match-id="${invalid ? "" : (n.match_id || "")}">
        <span class="notif-page-thumb${photo ? "" : " placeholder"}" aria-hidden="true">${thumb}</span>
        <span class="notif-page-body">
          <span class="notif-page-title">${esc(n.title || "Notification")}</span>
          ${itemName}
          <span class="notif-page-msg">${esc(n.message || "")}</span>
          ${desc}
          <span class="notif-page-meta">
            ${statusChip}
            <span class="notif-page-time">${esc(fmtDateTime(n.created_at) || "")}${!statusChip && hint ? " · " + hint : ""}</span>
          </span>
        </span>
      </button>`;
  }

  function wireNotificationPage() {
    const list = $("#notif-page-list");
    if (list) {
      list.addEventListener("click", async (e) => {
        const item = e.target.closest("[data-notif-id]");
        if (!item) return;
        const matchId = item.getAttribute("data-match-id");
        const notifId = item.getAttribute("data-notif-id");
        if (matchId && matchId !== "") {
          await openMatchDetails(matchId, notifId);
          if (studentPage === "notifications") renderNotificationsPage(false);
        } else {
          try { await api.notificationRead(notifId); } catch (err) { /* ignore */ }
          notificationsCache = notificationsCache.map((n) => String(n.id) === String(notifId) ? Object.assign({}, n, { is_read: true }) : n);
          renderNotifications();
          renderNotificationsPage(false);
        }
      });
    }
    const markAll = $("#notif-page-markall");
    if (markAll) {
      markAll.addEventListener("click", async () => {
        try {
          await api.notificationReadAll();
          notificationsCache = notificationsCache.map((n) => Object.assign({}, n, { is_read: true }));
          renderNotifications();
          renderNotificationsPage(false);
        } catch (err) { showToast(err.message || "Could not update notifications.", "error", 3000); }
      });
    }
  }

  async function renderNotificationsPage(refresh = true) {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;
    if (refresh) await refreshNotifications({ silent: false });
    const unread = notificationsCache.filter((n) => !n.is_read).length;
    const listHtml = notificationsCache.length
      ? notificationsCache.map(notificationPageItemMarkup).join("")
      : `<div class="empty"><strong>No notifications yet</strong><p>When a potential match is found for one of your reports, it will appear here.</p></div>`;
    const invalidCount = notificationsCache.filter((n) => n.match_status === "invalidated").length;
    setPage(`
      <div class="student-page">
        ${buildPageHead("Notifications", "Updates about potential matches and activity on your reports. Opening a notification marks it as read.", `<strong>${unread}</strong> unread`)}
        ${invalidCount ? `<p class="notif-invalid-note">${invalidCount} notification${invalidCount === 1 ? "" : "s"} refer to a match that is no longer valid. These are kept for your records but no longer open match details.</p>` : ""}
        <div class="notif-panel">
          <div class="notif-page-toolbar">
            <span class="notif-page-count">${notificationsCache.length} notification${notificationsCache.length === 1 ? "" : "s"}</span>
            <button type="button" class="btn ghost small" id="notif-page-markall"${unread === 0 ? " disabled" : ""}>Mark all as read</button>
          </div>
          <div class="notif-page-list" id="notif-page-list" role="list">${listHtml}</div>
        </div>
      </div>
    `);
    wireNotificationPage();
  }

  function renderSettings() {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;
    studentPage = "settings";
    updatePortalNav();
    const name = user.full_name || user.name || "Student";
    const avatarUrl = avatarSource(user);
    const avatarHtml = avatarUrl
      ? `<img class="settings-avatar-img" src="${esc(avatarUrl)}" alt="${esc(name)}">`
      : `<span>${esc(userInitials(name))}</span>`;
    const notifyMatches = user.notify_matches === undefined ? true : !!user.notify_matches;
    const notifyUpdates = user.notify_updates === undefined ? true : !!user.notify_updates;

    setPage(`
      <div class="student-page">
        ${buildPageHead("Settings", "Manage your profile information, profile picture, password, and notification preferences.", `<span class="role-pill">Student</span>`)}
        <div class="settings-layout">
          <div class="settings-main">
            <section class="profile-card">
              <h2 class="profile-form-title">Profile information</h2>
              <p class="profile-form-copy">Keep your details up to date. Your student ID is issued by the school and cannot be changed here.</p>
              <form id="profile-form" novalidate>
                <div class="field">
                  <label for="profile-name">Full name</label>
                  <input id="profile-name" type="text" maxlength="80" value="${esc(name)}" autocomplete="name">
                </div>
                <div class="field">
                  <label for="profile-program">Course / program</label>
                  <input id="profile-program" type="text" maxlength="80" value="${esc(user.program || "")}" placeholder="e.g., BS Information Technology">
                </div>
                <div class="field">
                  <label for="profile-contact">Contact number or email</label>
                  <input id="profile-contact" type="text" maxlength="160" value="${esc(user.contact_info || "")}" placeholder="e.g., 0917 123 4567 or you@school.edu">
                  <p class="field-hint">Used when the Lost &amp; Found office needs to reach you about a report.</p>
                </div>
                <div class="inline-alert" id="profile-alert" role="alert" aria-live="assertive"></div>
                <div class="form-actions form-actions-inline">
                  <button type="submit" class="btn" id="profile-save">Save changes</button>
                </div>
              </form>
            </section>

            <section class="profile-card">
              <h2 class="profile-form-title">Notification preferences</h2>
              <p class="profile-form-copy">Choose which updates you want to receive in the portal.</p>
              <form id="notify-form" novalidate>
                <label class="settings-check">
                  <input type="checkbox" id="notify-matches"${notifyMatches ? " checked" : ""}>
                  <span>
                    <strong>Potential match alerts</strong>
                    <small>Notify me when a lost or found report may match one of my items.</small>
                  </span>
                </label>
                <label class="settings-check">
                  <input type="checkbox" id="notify-updates"${notifyUpdates ? " checked" : ""}>
                  <span>
                    <strong>Report updates</strong>
                    <small>Notify me about status changes and updates on my reports.</small>
                  </span>
                </label>
                <div class="inline-alert" id="notify-alert" role="alert" aria-live="assertive"></div>
                <div class="form-actions form-actions-inline">
                  <button type="submit" class="btn ghost" id="notify-save">Save preferences</button>
                </div>
              </form>
            </section>

            <section class="profile-card">
              <h2 class="profile-form-title">Change password</h2>
              <p class="profile-form-copy">Use at least 8 characters. You'll stay signed in after changing your password.</p>
              <form id="password-form" novalidate>
                <div class="field">
                  <label for="profile-current-pw">Current password</label>
                  <input id="profile-current-pw" type="password" autocomplete="current-password">
                </div>
                <div class="field">
                  <label for="profile-new-pw">New password</label>
                  <input id="profile-new-pw" type="password" autocomplete="new-password" placeholder="At least 8 characters">
                </div>
                <div class="field">
                  <label for="profile-confirm-pw">Confirm new password</label>
                  <input id="profile-confirm-pw" type="password" autocomplete="new-password">
                </div>
                <div class="inline-alert" id="password-alert" role="alert" aria-live="assertive"></div>
                <div class="form-actions form-actions-inline">
                  <button type="submit" class="btn ghost" id="password-save">Update password</button>
                </div>
              </form>
            </section>
          </div>

          <aside class="settings-side">
            <section class="profile-card settings-avatar-card">
              <div class="settings-avatar" id="avatar-preview" aria-hidden="true">${avatarHtml}</div>
              <h2 class="profile-name">${esc(name)}</h2>
              <p class="profile-role">${esc(user.program || "Student account")}</p>
              <form id="avatar-form" novalidate>
                <div class="field">
                  <label for="avatar-input">Profile picture</label>
                  <input id="avatar-input" type="file" accept="image/jpeg,image/png,image/webp">
                  <p class="field-hint">JPG, PNG, or WebP up to 3 MB.</p>
                </div>
                <div class="inline-alert" id="avatar-alert" role="alert" aria-live="assertive"></div>
                <div class="form-actions form-actions-inline">
                  <button type="submit" class="btn small" id="avatar-save">Upload photo</button>
                </div>
              </form>
            </section>

            <section class="profile-card">
              <h2 class="profile-form-title">Account</h2>
              <dl class="profile-list">
                <div><dt>Student ID</dt><dd>${esc(user.student_no || "â€”")}</dd></div>
                <div><dt>Course / program</dt><dd>${esc(user.program || "Not set")}</dd></div>
                <div><dt>Contact</dt><dd>${esc(user.contact_info || "Not set")}</dd></div>
                <div><dt>Account role</dt><dd>Student</dd></div>
              </dl>
              <button type="button" class="btn portal-logout settings-signout" id="profile-signout">Sign out</button>
            </section>
          </aside>
        </div>
      </div>
    `);

    const profileForm = $("#profile-form");
    if (profileForm) profileForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const alertBox = $("#profile-alert");
      const saveBtn = $("#profile-save");
      if (alertBox) alertBox.textContent = "";
      const fullName = clampText($("#profile-name").value, 80);
      const program = clampText($("#profile-program").value, 80);
      const contact = clampText($("#profile-contact").value, 160);
      if (!fullName) { if (alertBox) alertBox.textContent = "Please enter your full name."; return; }
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving..."; }
      try {
        const data = await api.updateProfile({ full_name: fullName, program, contact_info: contact });
        currentUser = Object.assign({}, currentUser, data.user || {});
        renderUserChrome(currentUser);
        showToast("Profile updated.", "success");
        renderSettings();
      } catch (err) {
        if (alertBox) alertBox.textContent = err.message || "Could not update your profile.";
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save changes"; }
      }
    });

    const notifyForm = $("#notify-form");
    if (notifyForm) notifyForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const alertBox = $("#notify-alert");
      const saveBtn = $("#notify-save");
      if (alertBox) alertBox.textContent = "";
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Saving..."; }
      try {
        const data = await api.updateProfile({
          full_name: currentUser.full_name || currentUser.name || "Student",
          program: currentUser.program || "",
          contact_info: currentUser.contact_info || "",
          notify_matches: $("#notify-matches").checked,
          notify_updates: $("#notify-updates").checked
        });
        currentUser = Object.assign({}, currentUser, data.user || {});
        showToast("Notification preferences saved.", "success");
        renderSettings();
      } catch (err) {
        if (alertBox) alertBox.textContent = err.message || "Could not save preferences.";
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Save preferences"; }
      }
    });

    const avatarForm = $("#avatar-form");
    if (avatarForm) avatarForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const alertBox = $("#avatar-alert");
      const saveBtn = $("#avatar-save");
      const input = $("#avatar-input");
      if (alertBox) alertBox.textContent = "";
      const file = input && input.files && input.files[0];
      if (!file) { if (alertBox) alertBox.textContent = "Choose an image to upload."; return; }
      if (file.size > MAX_PHOTO_BYTES) { if (alertBox) alertBox.textContent = "Image must be less than 3 MB."; return; }
      if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { if (alertBox) alertBox.textContent = "Choose a JPG, PNG, or WebP image."; return; }
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Uploading..."; }
      try {
        const fd = new FormData();
        fd.append("avatar", file);
        const data = await api.uploadAvatar(fd);
        currentUser = Object.assign({}, currentUser, data.user || {});
        renderUserChrome(currentUser);
        showToast("Profile picture updated.", "success");
        renderSettings();
      } catch (err) {
        if (alertBox) alertBox.textContent = err.message || "Could not upload your photo.";
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Upload photo"; }
      }
    });
    const avatarInput = $("#avatar-input");
    if (avatarInput) avatarInput.addEventListener("change", () => {
      const file = avatarInput.files && avatarInput.files[0];
      if (!file) return;
      const preview = $("#avatar-preview");
      if (!preview) return;
      const reader = new FileReader();
      reader.onload = () => { preview.innerHTML = `<img class="settings-avatar-img" src="${esc(String(reader.result || ""))}" alt="Selected profile picture">`; };
      reader.readAsDataURL(file);
    });

    const passwordForm = $("#password-form");
    if (passwordForm) passwordForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const alertBox = $("#password-alert");
      const saveBtn = $("#password-save");
      if (alertBox) alertBox.textContent = "";
      const currentPassword = $("#profile-current-pw").value;
      const newPassword = $("#profile-new-pw").value;
      const confirmPassword = $("#profile-confirm-pw").value;
      if (!currentPassword || !newPassword) { if (alertBox) alertBox.textContent = "Enter your current and new password."; return; }
      if (newPassword.length < 8) { if (alertBox) alertBox.textContent = "New password must be at least 8 characters."; return; }
      if (newPassword !== confirmPassword) { if (alertBox) alertBox.textContent = "New passwords do not match."; return; }
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "Updating..."; }
      try {
        await api.changePassword({ current_password: currentPassword, new_password: newPassword });
        showToast("Password updated.", "success");
        renderSettings();
      } catch (err) {
        if (alertBox) alertBox.textContent = err.message || "Could not update your password.";
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "Update password"; }
      }
    });

    const signout = $("#profile-signout");
    if (signout) signout.addEventListener("click", () => openLogoutModal(signout));
  }

  // Backwards-compatible alias used by older navigation calls.
  function renderProfile() { return renderSettings(); }

  function renderSubmissionNotice(info) {
    const isFound = info.kind === "found";
    return `
      <section class="notice" aria-label="Report submitted">
        <div class="notice-head">
          <div>
            <p class="notice-kicker">Report submitted</p>
            <h2>${esc(info.title || (isFound ? "Found item report saved" : "Lost item report saved"))}</h2>
          </div>
          <button type="button" class="notice-close" id="notice-close">Dismiss</button>
        </div>
        <div class="notice-body">
          <p>${esc(info.next || nextStepText({ kind: info.kind || "lost" }))}</p>
          <div class="notice-meta">
            <span><span class="meta-label">Reference ID:</span> <span class="ref">${esc(info.ref)}</span></span>
            <span><span class="meta-label">Status:</span> Open</span>
          </div>
        </div>
        <div class="notice-actions"><button type="button" class="btn ghost small" id="notice-another">File another report</button></div>
      </section>`;
  }

  function renderReportCard(report, { showOwner = false, admin = false } = {}) {
    const details = reportDetailsMarkup(report, { showOwner });
    const resolved = isResolved(report);
    const ownerName = reportOwnerName(report);
    const ownerId = reportOwnerIdLabel(report);
    const ownerMeta = showOwner ? `<span><span class="meta-label">Student:</span> ${esc(ownerName || "Unknown")}${ownerId ? ` (${esc(ownerId)})` : ""}</span>` : "";
    const toggleLabel = resolved ? "Reopen" : (report.kind === "found" ? "Mark returned" : "Mark recovered");
    const safeId = esc(String(report.id));
    return `
      <article class="rep ${resolved ? "is-resolved" : ""}" data-report-id="${safeId}">
        <div class="rep-main">
          ${photoMarkup(report)}
          <div class="rep-body">
            <div class="rep-top">${renderKindBadge(report.kind)}${renderStatusBadge(report)}</div>
            <h3>${esc(reportItemName(report))}</h3>
            <div class="rep-meta">
              <span><span class="meta-label">Ref:</span> <span class="ref">${esc(report.ref || "N/A")}</span></span>
              ${ownerMeta}
              <span><span class="meta-label">Reported:</span> ${esc(fmtDate((report.createdAt || "").slice(0,10) || reportDate(report)))}</span>
            </div>
            <div class="rep-details">${details.common}${details.foundExtra}${details.statusTime}${details.edited}</div>
          </div>
        </div>
        <div class="rep-actions">
          <button type="button" class="btn ghost small" data-report-action="view" data-id="${safeId}">View details</button>
          <button type="button" class="btn ghost small" data-report-action="toggle" data-id="${safeId}">${toggleLabel}</button>
          ${admin ? "" : `<button type="button" class="btn ghost small" data-report-action="edit" data-id="${safeId}">Edit</button>`}
          <button type="button" class="btn ghost small danger" data-report-action="delete" data-id="${safeId}">Delete</button>
        </div>
      </article>`;
  }


  // ---------- Report Form (create/edit) ----------
  async function renderReportForm(kindArg, reportId = null) {
    const user = getCurrentUser();
    if (!user || user.role === "admin") return;

    const editing = Boolean(reportId);
    const existing = editing ? getReportById(reportId) : null;
    if (editing && !existing) {
      showToast("That report could not be found. It may have been deleted.", "error");
      await renderHome();
      return;
    }

    const kind = existing ? existing.kind : (kindArg === "found" ? "found" : "lost");
    const isFound = kind === "found";
    const report = existing || {
      id: "", ref: "", kind, status: "open",
      item: "", category: "Other", brand: "", color: "",
      location: "", locationDetail: "", date: todayISO(),
      description: "", uniqueMark: "", contact: "",
      photoData: "", photo_url: "", createdAt: "", updatedAt: ""
    };

    const title = editing ? `Edit ${isFound ? "found" : "lost"} item report` : (isFound ? "Report a found item" : "Report a lost item");
    const lead = editing
      ? "Update the details below. Changes are saved to the database."
      : (isFound
        ? "Add clear details and a photo so the owner can identify the item. After submitting, you'll get a reference ID and next steps."
        : "Share as many details as you can. A photo or reference image can make matching much easier.");

    const locationValue = report.location || "";
    const locationDetailValue = report.locationDetail || "";

    const accentClass = isFound ? "report-page--found" : "report-page--lost";
    const heroIcon = isFound
      ? `<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`
      : `<svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 12-9 12S3 17 3 10a9 9 0 0 1 18 0Z"/><circle cx="12" cy="10" r="3"/></svg>`;

    setPage(`
      <div class="student-page report-page ${accentClass}">
        <button type="button" class="back" id="back-home"><span aria-hidden="true">&#8592;</span> Back to your reports</button>

        <header class="report-hero">
          <div class="report-hero-main">
            <span class="report-eyebrow">
              <span class="report-eyebrow-dot" aria-hidden="true"></span>
              ${isFound ? "Found item report" : "Lost item report"}${editing ? " · Editing" : ""}
            </span>
            <h1 id="page-title" tabindex="-1">${esc(title)}</h1>
            <p class="lead">${esc(lead)}</p>
            <div class="report-hero-meta">
              ${editing
                ? `<span class="report-chip"><span class="meta-label">Reference</span> ${esc(report.ref)}</span>`
                : `<span class="report-chip">Takes about 3 minutes</span>`}
              <span class="report-chip">${isFound ? "Photo required" : "Photo recommended"}</span>
            </div>
          </div>
          <div class="report-hero-icon" aria-hidden="true">${heroIcon}</div>
        </header>

        <div class="report-layout">
          <form id="report-form" class="report-form-card" novalidate>
          <input type="hidden" id="report-id" value="${esc(String(report.id || ""))}">
          <input type="hidden" id="report-kind" value="${esc(kind)}">

          <section class="form-section report-section">
            <div class="report-step-head">
              <span class="report-step" aria-hidden="true">1</span>
              <div>
                <h2 class="form-section-title">Item details</h2>
                <p class="form-section-copy">Start with the basics. Specific details help the owner/staff confirm a match.</p>
              </div>
            </div>

            <div class="field">
              <label for="item">Item name <span class="muted">(required)</span></label>
              <input id="item" name="item" type="text" maxlength="80" required value="${esc(report.item || "")}" placeholder="${isFound ? "e.g., Black umbrella" : "e.g., Blue backpack"}" aria-describedby="item-help item-err" autocomplete="off">
              <p class="help" id="item-help">Use a short, specific name (what the item is).</p>
              <p class="field-error" id="item-err" aria-live="polite"></p>
            </div>

            <div class="two">
              <div class="field">
                <label for="category">Category <span class="muted">(required)</span></label>
                <select id="category" name="category" aria-describedby="category-err">
                  ${CATEGORIES.map((c) => `<option value="${esc(c)}"${(report.category || "Other") === c ? " selected" : ""}>${esc(c)}</option>`).join("")}
                </select>
                <p class="field-error" id="category-err" aria-live="polite"></p>
              </div>
              <div class="field">
                <label for="date">${isFound ? "Date found" : "Date lost"} <span class="muted">(required)</span></label>
                <input id="date" name="date" type="date" required value="${esc(reportDate(report) || todayISO())}" max="${esc(todayISO())}" aria-describedby="date-help date-err">
                <p class="help" id="date-help">Use the day you ${isFound ? "found" : "last saw"} the item.</p>
                <p class="field-error" id="date-err" aria-live="polite"></p>
              </div>
            </div>

            <div class="two">
              <div class="field">
                <label for="brand">Brand or model <span class="muted">(optional)</span></label>
                <input id="brand" name="brand" type="text" maxlength="60" value="${esc(report.brand || "")}" placeholder="e.g., Samsung, Adidas, Casio" aria-describedby="brand-help">
                <p class="help" id="brand-help">Helpful if the item is a gadget, wallet, bag, etc.</p>
              </div>
              <div class="field">
                <label for="color">Main color <span class="muted">(optional)</span></label>
                <select id="color" name="color" aria-describedby="color-help">
                  <option value="">Select a color (optional)</option>
                  ${COLORS.map((c) => `<option value="${esc(c)}"${(report.color || "") === c ? " selected" : ""}>${esc(c)}</option>`).join("")}
                </select>
                <p class="help" id="color-help">Choose the closest main color.</p>
              </div>
            </div>
          </section>

          <section class="form-section report-section">
            <div class="report-step-head">
              <span class="report-step" aria-hidden="true">2</span>
              <div>
                <h2 class="form-section-title">Location &amp; identifying details</h2>
                <p class="form-section-copy">Where and how it can be recognized. A unique mark is one of the best ways to confirm ownership.</p>
              </div>
            </div>

            <div class="two">
              <div class="field">
                <label for="location">Location area <span class="muted">(required)</span></label>
                <select id="location" name="location" aria-describedby="location-err">
                  <option value="">Select a location</option>
                  ${LOCATIONS.map((l) => `<option value="${esc(l)}"${(locationValue === l || (!LOCATIONS.includes(locationValue) && l === "Other (specify)" && locationValue)) ? " selected" : ""}>${esc(l)}</option>`).join("")}
                </select>
                <p class="field-error" id="location-err" aria-live="polite"></p>
              </div>
              <div class="field" id="location-detail-wrap">
                <label for="locationDetail">${isFound ? "Where exactly did you find it?" : "Where exactly did you last see it?"} <span class="muted">(required)</span></label>
                <input id="locationDetail" name="locationDetail" type="text" maxlength="120" value="${esc(LOCATIONS.includes(locationValue) ? locationDetailValue : (locationDetailValue || locationValue))}" placeholder="e.g., Library 2nd floor, near the charging station" aria-describedby="locationDetail-help locationDetail-err">
                <p class="help" id="locationDetail-help">Add a specific spot (floor, room, landmark).</p>
                <p class="field-error" id="locationDetail-err" aria-live="polite"></p>
              </div>
            </div>

            <div class="field">
              <label for="uniqueMark">Distinct mark or identifier <span class="muted">${isFound ? "(required)" : "(recommended)"}</span></label>
              <textarea id="uniqueMark" name="uniqueMark" maxlength="300" aria-describedby="uniqueMark-help uniqueMark-err" placeholder="e.g., scratch on the corner, sticker of a cat, initials inside, keychain attached">${esc(report.uniqueMark || "")}</textarea>
              <p class="help" id="uniqueMark-help">Mention something only the owner would likely know (scratch, sticker, initials, contents, keychain). Avoid sensitive personal data.</p>
              <p class="field-error" id="uniqueMark-err" aria-live="polite"></p>
            </div>

            <div class="field">
              <label for="description">Description / notes <span class="muted">(optional)</span></label>
              <textarea id="description" name="description" maxlength="500" aria-describedby="description-help" placeholder="Add any extra details that can help with matching.">${esc(report.description || "")}</textarea>
              <p class="help" id="description-help">Color shade, size, contents, case/cover, or where it might have been left.</p>
            </div>
          </section>

          <section class="form-section report-section">
            <div class="report-step-head">
              <span class="report-step" aria-hidden="true">3</span>
              <div>
                <h2 class="form-section-title">Photo &amp; contact</h2>
                <p class="form-section-copy">${isFound ? "A photo helps confirm the right owner. Add where the item is now so it can be returned safely." : "A photo/reference image helps a lot. Add how the office or finder can contact you."}</p>
              </div>
            </div>

            <div class="field">
              <label for="photo">Photo ${isFound ? '<span class="muted">(required)</span>' : '<span class="muted">(optional, recommended)</span>'}</label>
              <div class="report-photo-upload">
                <div class="report-photo-upload-head">
                  <span class="report-photo-upload-icon" aria-hidden="true">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z"/><circle cx="12" cy="13" r="3"/></svg>
                  </span>
                  <div>
                    <strong>Upload a clear photo</strong>
                    <span>JPG, PNG or WebP · compressed before upload · max 3 MB</span>
                  </div>
                </div>
                <input id="photo" name="photo" type="file" accept="image/*" aria-describedby="photo-help photo-err">
              </div>
              <p class="help" id="photo-help">Use a clear photo showing the item and any distinct marks.</p>
              <p class="field-error" id="photo-err" aria-live="polite"></p>
              <div class="report-photo-preview-wrap">
                <img id="photo-preview" class="prev report-photo-preview ${reportPhoto(report) ? "show" : ""}" src="${esc(reportPhoto(report) || "")}" alt="Selected photo preview">
              </div>
              <div class="photo-row report-photo-actions">
                <button type="button" class="btn ghost small" id="remove-photo" ${reportPhoto(report) ? "" : "hidden"}>Remove photo</button>
                <span class="help" id="photo-status">${reportPhoto(report) ? "A photo is attached." : "No photo selected."}</span>
              </div>
            </div>

            <div class="field">
              <label for="contact">${isFound ? "Where is the item now / contact info" : "Contact number or email"} <span class="muted">(required)</span></label>
              <input id="contact" name="contact" type="text" maxlength="120" value="${esc(reportContact(report) || "")}" placeholder="${isFound ? "e.g., Turned in to Security Office (Main Gate)" : "e.g., 0917 123 4567 or name@email.com"}" aria-describedby="contact-help contact-err" autocomplete="${isFound ? "off" : "email"}">
              <p class="help" id="contact-help">${isFound ? "Tell the owner where the item was turned in (Security Office, building admin, etc.)." : "Enter a phone number or email address where you can be reached."}</p>
              <p class="field-error" id="contact-err" aria-live="polite"></p>
            </div>
          </section>

          <div class="inline-alert" id="form-alert" role="alert" aria-live="assertive"></div>

          <div class="form-actions report-actions">
            <button type="submit" class="btn report-submit" id="save-report">${editing ? "Save changes" : (isFound ? "Submit found item report" : "Submit lost item report")}</button>
            <button type="button" class="btn ghost" id="cancel-form">Cancel</button>
            <p class="form-note">Your report is saved to the database. ${editing ? "Editing will update the existing report." : "You can edit or delete it later."}</p>
          </div>
          </form>

          <aside class="report-aside" aria-label="Report help">
            <div class="report-side-card">
              <h2 class="report-side-title">
                <span class="report-side-icon" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l2.5 2.5"/></svg>
                </span>
                What happens next
              </h2>
              <ol class="report-side-steps">
                ${isFound
                  ? `<li><span class="report-side-step" aria-hidden="true">1</span><p>Submit the report to get a reference ID.</p></li>
                     <li><span class="report-side-step" aria-hidden="true">2</span><p>Bring the item to the <strong>Security / Lost &amp; Found Office</strong> as soon as possible.</p></li>
                     <li><span class="report-side-step" aria-hidden="true">3</span><p>Keep your reference ID in case staff needs to confirm details.</p></li>`
                  : `<li><span class="report-side-step" aria-hidden="true">1</span><p>Submit the report to get a reference ID.</p></li>
                     <li><span class="report-side-step" aria-hidden="true">2</span><p>Track status updates here (Open, Matched, Recovered).</p></li>
                     <li><span class="report-side-step" aria-hidden="true">3</span><p>If a possible match appears, staff may contact you using your details.</p></li>`}
              </ol>
            </div>

            <div class="report-side-card report-side-tips">
              <h2 class="report-side-title">
                <span class="report-side-icon" aria-hidden="true">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.4 1 2.3h6c0-.9.4-1.8 1-2.3A7 7 0 0 0 12 2Z"/></svg>
                </span>
                Tips for a strong report
              </h2>
              <ul class="report-side-tips-list">
                ${isFound
                  ? `<li>Turn items in promptly so the owner can reclaim them.</li>
                     <li>Mention a detail only the real owner is likely to know.</li>
                     <li>Use a clear photo that shows the item's condition.</li>`
                  : `<li>Add the brand, color, and any distinct mark.</li>
                     <li>Pick the closest location area and add the exact spot.</li>
                     <li>A clear photo makes the item easier to recognize.</li>`}
              </ul>
            </div>

            <div id="match-results" aria-live="polite"></div>
          </aside>
        </div>
      </div>
    `);

    wireReportForm(report, editing);
  }


  function wireReportForm(originalReport, editing) {
    const form = $("#report-form");
    const back = $("#back-home");
    const cancel = $("#cancel-form");
    const photoInput = $("#photo");
    const photoPreview = $("#photo-preview");
    const photoStatus = $("#photo-status");
    const removePhotoBtn = $("#remove-photo");
    const formAlert = $("#form-alert");
    const locationSelect = $("#location");
    const locationDetail = $("#locationDetail");
    const kind = $("#report-kind").value;
    const isFound = kind === "found";

    let photoDataUrl = ""; // new compressed photo to upload
    let photoRemoved = false;
    const hadExistingPhoto = !!reportPhoto(originalReport);

    back.addEventListener("click", () => { setStudentPage(reportReturnPage || studentPage || "dashboard"); scrollTop(); });
    cancel.addEventListener("click", () => { setStudentPage(reportReturnPage || studentPage || "dashboard"); scrollTop(); });

    locationSelect.addEventListener("change", () => {
      clearFieldError("location");
      if (locationSelect.value === "Other (specify)") {
        locationDetail.placeholder = "Type the specific location";
        locationDetail.focus();
      }
    });

    removePhotoBtn.addEventListener("click", () => {
      photoDataUrl = "";
      photoRemoved = true;
      photoInput.value = "";
      photoPreview.src = "";
      photoPreview.classList.remove("show");
      removePhotoBtn.hidden = true;
      photoStatus.textContent = "Photo removed.";
      clearFieldError("photo");
    });

    photoInput.addEventListener("change", async () => {
      clearFieldError("photo");
      const file = photoInput.files && photoInput.files[0];
      if (!file) return;
      if (!file.type.startsWith("image/")) {
        showFieldError("photo", "Please choose an image file (JPG, PNG, or WebP).");
        photoInput.value = "";
        return;
      }
      if (file.size > MAX_PHOTO_BYTES) {
        showFieldError("photo", "Please choose a photo smaller than 3 MB.");
        photoInput.value = "";
        return;
      }
      photoStatus.textContent = "Compressing photo...";
      try {
        const result = await compressImageFile(file, { maxDim: PHOTO_MAX_DIM, quality: PHOTO_QUALITY, maxBytes: 1100000 });
        if (!result.ok) {
          showFieldError("photo", result.error || "Could not process this photo.");
          photoInput.value = "";
          photoStatus.textContent = hadExistingPhoto && !photoRemoved ? "A photo is attached." : "No photo selected.";
          return;
        }
        photoDataUrl = result.dataUrl;
        photoRemoved = false;
        photoPreview.src = photoDataUrl;
        photoPreview.classList.add("show");
        removePhotoBtn.hidden = false;
        const kb = Math.round(estimateDataUrlBytes(photoDataUrl) / 1024);
        photoStatus.textContent = `Photo ready (${kb} KB compressed).`;
      } catch (err) {
        console.error(err);
        showFieldError("photo", "Could not read this image. Try another photo.");
        photoInput.value = "";
        photoStatus.textContent = hadExistingPhoto && !photoRemoved ? "A photo is attached." : "No photo selected.";
      }
    });

    const matchBox = $("#match-results");
    const updateMatches = () => {
      const draft = collectDraft();
      renderMatches(draft, matchBox, editing ? String(originalReport.id) : null);
    };
    ["item","category","location","locationDetail","brand","color","date","description","uniqueMark"].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("input", debounce(updateMatches, 250));
      el.addEventListener("change", updateMatches);
    });
    updateMatches();

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      formAlert.textContent = "";
      clearAllFieldErrors();

      const draft = collectDraft();
      const effectivePhotoPresent = !!photoDataUrl || (hadExistingPhoto && !photoRemoved);
      const errors = validateDraft(draft, isFound, effectivePhotoPresent, editing);
      if (errors.length) {
        errors.forEach((err) => showFieldError(err.field, err.message));
        formAlert.textContent = "Please fix the highlighted fields before submitting.";
        const first = errors[0] && document.getElementById(errors[0].field);
        if (first) first.focus();
        return;
      }

      const saveBtn = $("#save-report");
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving...";

      try {
        const fd = new FormData();
        if (editing) fd.append("id", String(originalReport.id));
        fd.append("kind", kind);
        fd.append("item_name", draft.item);
        fd.append("category", draft.category);
        fd.append("brand", draft.brand);
        fd.append("color", draft.color);
        fd.append("location_area", draft.location);
        fd.append("location_detail", draft.locationDetail);
        fd.append("event_date", draft.date);
        fd.append("description", draft.description);
        fd.append("unique_mark", draft.uniqueMark);
        fd.append("contact_info", draft.contact);
        if (photoRemoved) fd.append("remove_photo", "1");
        if (photoDataUrl) {
          const blob = dataUrlToBlob(photoDataUrl);
          fd.append("photo", blob, "photo.jpg");
        }

        const data = editing ? await api.updateReport(fd) : await api.createReport(fd);
        const saved = normalizeReport(data.report);

        lastSubmit = {
          kind,
          ref: saved.ref,
          title: editing ? `${isFound ? "Found" : "Lost"} item report updated` : `${isFound ? "Found" : "Lost"} item report saved`,
          next: editing ? "Your changes were saved to the database. You can keep tracking this report below." : nextStepText(saved)
        };

        showToast(editing ? "Report updated." : "Report submitted.", "success");
        announce(editing ? "Report updated." : "Report submitted.");
        await setStudentPage(reportReturnPage || "dashboard");
        scrollTop();
      } catch (err) {
        console.error(err);
        const fieldErrors = err.data && err.data.fields ? err.data.fields : null;
        if (fieldErrors) {
          Object.entries(fieldErrors).forEach(([field, msg]) => {
            const map = { item_name: "item", location_area: "location", location_detail: "locationDetail", event_date: "date", unique_mark: "uniqueMark", contact_info: "contact" };
            showFieldError(map[field] || field, msg);
          });
        }
        formAlert.textContent = err.message || "Something went wrong while saving. Please try again.";
        saveBtn.disabled = false;
        saveBtn.textContent = editing ? "Save changes" : (isFound ? "Submit found item report" : "Submit lost item report");
      }
    });

    function collectDraft() {
      return {
        kind: ($("#report-kind") && $("#report-kind").value) || "lost",
        item: clampText($("#item").value, 80),
        category: clampText($("#category").value, 60),
        brand: clampText($("#brand").value, 60),
        color: clampText($("#color").value, 40),
        location: clampText($("#location").value, 80),
        locationDetail: clampText($("#locationDetail").value, 120),
        date: clampText($("#date").value, 20),
        description: clampText($("#description").value, 500),
        uniqueMark: clampText($("#uniqueMark").value, 300),
        contact: clampText($("#contact").value, 120)
      };
    }
  }

  function validateDraft(draft, isFound, hasPhoto, editing) {
    const errors = [];
    if (!draft.item) errors.push({ field: "item", message: "Enter the item name." });
    if (!draft.category) errors.push({ field: "category", message: "Select a category." });
    if (!draft.date) errors.push({ field: "date", message: "Select a date." });
    else if (draft.date > todayISO()) errors.push({ field: "date", message: "Date cannot be in the future." });
    if (!draft.location) errors.push({ field: "location", message: "Select a location area." });
    if (!draft.locationDetail) errors.push({ field: "locationDetail", message: isFound ? "Enter where you found the item." : "Enter where you last saw the item." });
    if (isFound && !draft.uniqueMark) errors.push({ field: "uniqueMark", message: "Add a distinct mark or detail to help confirm the owner." });
    if (!draft.contact) errors.push({ field: "contact", message: isFound ? "Enter where the item is now or how staff can coordinate." : "Enter a contact number or email." });
    if (draft.contact && !isFound) {
      const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.contact);
      const phoneOk = /^[0-9+()\-\s]{7,20}$/.test(draft.contact);
      if (!emailOk && !phoneOk) errors.push({ field: "contact", message: "Enter a valid phone number or email address." });
    }
    if (isFound && !hasPhoto) errors.push({ field: "photo", message: "Add a photo of the found item." });
    return errors;
  }

  function showFieldError(field, message) {
    const err = document.getElementById(field + "-err");
    const input = document.getElementById(field);
    if (err) err.textContent = message;
    if (input) input.setAttribute("aria-invalid", "true");
  }
  function clearFieldError(field) {
    const err = document.getElementById(field + "-err");
    const input = document.getElementById(field);
    if (err) err.textContent = "";
    if (input) input.removeAttribute("aria-invalid");
  }
  function clearAllFieldErrors() {
    $$(".field-error").forEach((el) => { el.textContent = ""; });
    $$("[aria-invalid='true']").forEach((el) => el.removeAttribute("aria-invalid"));
  }


  // ---------- Matching (uses loaded records; no contact info shown) ----------
  function scoreMatch(draft, candidate) {
    let score = 0;
    const reasons = [];
    const draftKind = draft.kind;
    if (!candidate || candidate.kind === draftKind) return { score: 0, reasons };

    const itemA = normalize(draft.item);
    const itemB = normalize(reportItemName(candidate));
    if (itemA && itemB) {
      if (itemA === itemB) { score += 6; reasons.push("same item name"); }
      else {
        const aWords = itemA.split(/\s+/).filter((w) => w.length > 2);
        const bWords = new Set(itemB.split(/\s+/).filter((w) => w.length > 2));
        const overlap = aWords.filter((w) => bWords.has(w));
        if (overlap.length) { score += Math.min(4, overlap.length * 1.5); reasons.push("similar item keywords"); }
      }
    }
    if (draft.category && candidate.category && draft.category === candidate.category) { score += 3; reasons.push("same category"); }
    if (draft.location && candidate.location && draft.location === candidate.location) { score += 2; reasons.push("same location area"); }

    const locA = normalize(draft.locationDetail);
    const locB = normalize(candidate.locationDetail || candidate.location_detail || "");
    if (locA && locB) {
      const a = new Set(locA.split(/\s+/).filter((w) => w.length > 3));
      const b = new Set(locB.split(/\s+/).filter((w) => w.length > 3));
      let common = 0; a.forEach((w) => { if (b.has(w)) common++; });
      if (common >= 1) { score += 1.5; reasons.push("similar location details"); }
    }
    if (draft.brand && candidate.brand && normalize(draft.brand) === normalize(candidate.brand)) { score += 2; reasons.push("same brand/model"); }
    if (draft.color && candidate.color && draft.color === candidate.color) { score += 1.5; reasons.push("same color"); }

    const dDate = draft.date;
    const cDate = reportDate(candidate);
    if (dDate && cDate) {
      const da = new Date(dDate + "T00:00:00");
      const db = new Date(String(cDate).slice(0,10) + "T00:00:00");
      const diffDays = Math.abs((da - db) / 86400000);
      if (diffDays <= 1) { score += 2; reasons.push("close date"); }
      else if (diffDays <= 3) { score += 1.5; reasons.push("within 3 days"); }
      else if (diffDays <= 7) { score += 1; reasons.push("within a week"); }
    }
    const textA = normalize([draft.description, draft.uniqueMark].join(" "));
    const textB = normalize([candidate.description || "", candidate.uniqueMark || candidate.unique_mark || ""].join(" "));
    if (textA && textB) {
      const a = textA.split(/\s+/).filter((w) => w.length > 3);
      const b = new Set(textB.split(/\s+/).filter((w) => w.length > 3));
      let common = 0; a.forEach((w) => { if (b.has(w)) common++; });
      if (common >= 2) { score += 1.5; reasons.push("similar description details"); }
    }
    if (isResolved(candidate)) score -= 1;
    return { score, reasons: Array.from(new Set(reasons)).slice(0, 3) };
  }

  function getMatchPool() {
    // Prefer public records (safe) + own records; dedupe by id
    const map = new Map();
    [...publicReportsCache, ...myReportsCache, ...adminReportsCache].forEach((r) => { if (r && r.id != null) map.set(String(r.id), r); });
    return Array.from(map.values());
  }

  function findPotentialMatches(draft, excludeId = null) {
    const all = getMatchPool();
    return all
      .filter((r) => String(r.id) !== String(excludeId))
      .map((r) => { const { score, reasons } = scoreMatch(draft, r); return { report: r, score, reasons }; })
      .filter((x) => x.score >= 3)
      .sort((a, b) => b.score - a.score || new Date(b.report.createdAt || b.report.created_at || 0) - new Date(a.report.createdAt || a.report.created_at || 0))
      .slice(0, 3);
  }

  function renderMatches(draft, container, excludeId) {
    if (!container) return;
    const hasEnoughInfo = (draft.item && draft.item.length >= 2) || draft.category || draft.location;
    if (!hasEnoughInfo) { container.innerHTML = ""; return; }
    const matches = findPotentialMatches(draft, excludeId);
    if (!matches.length) {
      container.innerHTML = `
        <div class="info-panel match-panel">
          <strong>Possible matches</strong>
          <p class="match-note">No strong matches yet. Add more details (category, location, brand, or a clear description) to improve matching.</p>
        </div>`;
      return;
    }
    container.innerHTML = `
      <div class="info-panel match-panel">
        <strong>Possible matches</strong>
        <p class="match-note">These existing reports look similar. This is a suggestion only (not an official confirmation).</p>
        <div class="match-list">
          ${matches.map(({ report, reasons }) => `
            <div class="match-card">
              <h4>${renderKindBadge(report.kind)} ${esc(reportItemName(report))}</h4>
              <p>${esc(displayLocation(report) || "Location not specified")} · ${esc(fmtDate(reportDate(report)))}${report.category ? ` · ${esc(report.category)}` : ""}</p>
              <p class="match-meta">Ref: ${esc(report.ref || "N/A")}${reasons.length ? ` · Match: ${esc(reasons.join(", "))}` : ""}</p>
            </div>`).join("")}
        </div>
      </div>`;
  }


  // ---------- Status / Delete actions ----------
  async function toggleResolved(reportId, isAdminView) {
    const report = getReportById(reportId);
    if (!report) { showToast("Report not found.", "error"); return; }
    const wasResolved = isResolved(report);
    const nextStatus = wasResolved ? "open" : (report.kind === "found" ? "returned" : "recovered");
    try {
      await api.setStatus(Number(reportId), nextStatus);
      const msg = wasResolved ? "Report reopened." : (report.kind === "found" ? "Marked as returned." : "Marked as recovered.");
      announce(msg);
      showToast(msg, "success");
      if (isAdminView) await renderAdmin(); else await renderHome();
      renderHomepageResults();
    } catch (e) {
      showToast(e.message || "Could not update report status.", "error");
    }
  }

  async function confirmDeleteReport(reportId, isAdminView) {
    const report = getReportById(reportId);
    if (!report) { showToast("Report not found.", "error"); return; }
    showToast(`Delete "${reportItemName(report)}" (${report.ref || "no ref"})? This cannot be undone.`, "warn", 7000, {
      actionLabel: "Delete",
      onAction: async () => {
        try {
          await api.deleteReport(Number(reportId));
          announce("Report deleted.");
          showToast("Report deleted.", "success");
          if (isAdminView) await renderAdmin(); else await renderHome();
          renderHomepageResults();
        } catch (e) {
          showToast(e.message || "Could not delete the report.", "error");
        }
      }
    });
  }


  // ---------- Admin View ----------
  function computeStats(all) {
    const stats = { total: all.length, open: 0, matched: 0, resolved: 0 };
    all.forEach((r) => {
      if (r.status === "matched") stats.matched++;
      else if (isResolved(r)) stats.resolved++;
      else stats.open++;
    });
    return stats;
  }

  function applyAdminFilters(reports) {
    const q = normalize(adminFilters.q);
    let out = reports.slice();
    if (adminFilters.kind !== "all") out = out.filter((r) => r.kind === adminFilters.kind);
    if (adminFilters.status !== "all") {
      if (adminFilters.status === "resolved") out = out.filter((r) => isResolved(r));
      else out = out.filter((r) => (r.status || "open") === adminFilters.status);
    }
    if (adminFilters.category !== "all") out = out.filter((r) => (r.category || "") === adminFilters.category);
    if (adminFilters.location !== "all") out = out.filter((r) => displayLocation(r) === adminFilters.location);
    if (adminFilters.from) out = out.filter((r) => String(reportDate(r) || "") >= adminFilters.from);
    if (adminFilters.to) out = out.filter((r) => String(reportDate(r) || "") <= adminFilters.to);

    if (q) {
      out = out.filter((r) => {
        const hay = [
          r.ref, r.item, reportItemName(r), r.category, r.brand, r.color,
          r.location, r.locationDetail, displayLocation(r), r.description, r.uniqueMark, r.contact,
          reportOwnerName(r), reportOwnerIdLabel(r), r.status, r.kind
        ].map(normalize).join(" ");
        return hay.includes(q);
      });
    }

    out.sort((a, b) => {
      if (adminFilters.sort === "oldest") return new Date(a.createdAt || a.created_at || 0) - new Date(b.createdAt || b.created_at || 0);
      if (adminFilters.sort === "updated") return new Date(b.updatedAt || b.updated_at || b.createdAt || 0) - new Date(a.updatedAt || a.updated_at || a.createdAt || 0);
      return new Date(b.createdAt || b.created_at || 0) - new Date(a.createdAt || a.created_at || 0);
    });
    return out;
  }

  function exportReportsCsv(rows) {
    const header = ["Reference","Type","Status","Item","Category","Brand","Color","Location Area","Location Detail","Date","Description","Unique Mark","Contact","Student Number","Student Name","Created At","Updated At"];
    const escCsv = (v) => {
      const s = String(v ?? "");
      if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    };
    const lines = [header.join(",")];
    rows.forEach((r) => {
      lines.push([
        r.ref, r.kind, statusLabel(r), reportItemName(r), r.category, r.brand, r.color,
        r.location || r.location_area || "", r.locationDetail || r.location_detail || "", reportDate(r),
        r.description || "", r.uniqueMark || r.unique_mark || "", reportContact(r),
        reportOwnerIdLabel(r), reportOwnerName(r), r.createdAt || r.created_at || "", r.updatedAt || r.updated_at || ""
      ].map(escCsv).join(","));
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lost-found-reports-${todayISO()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // ---------- Administrator dashboard ----------
  const ADMIN_PAGES = ["dashboard", "lost-found", "matches", "claims", "students", "notifications", "analytics", "settings"];
  const CLAIM_LABELS = {
    pending: "Pending",
    verification: "Under Verification",
    info_required: "Additional Information Required",
    approved: "Approved",
    rejected: "Rejected",
    returned: "Released / Returned"
  };

  function adminTone(key) {
    switch (key) {
      case "approved":
      case "confirmed":
      case "resolved":
      case "returned":
      case "active":
        return "ok";
      case "pending":
      case "pending_review":
      case "verification":
      case "info_required":
      case "claim_pending":
        return "warn";
      case "potential_match":
      case "claim_submitted":
      case "found":
        return "info";
      case "lost":
        return "warn";
      case "rejected":
      case "dismissed":
      case "inactive":
        return "danger";
      default:
        return "neutral";
    }
  }

  function adminBadge(label, key) {
    return `<span class="admin-badge ${adminTone(key)}">${esc(label || key || "")}</span>`;
  }

  function adminWhen(value) {
    if (!value) return "â€”";
    const iso = toLocalIso(value);
    return iso ? fmtDateTime(iso) : esc(value);
  }

  function adminHead(title, subtitle, actions = "") {
    return `<div class="admin-page-head">
      <div class="admin-page-head-copy">
        <p class="admin-breadcrumb"><span class="admin-breadcrumb-root">Admin Console</span><span class="admin-breadcrumb-sep" aria-hidden="true">/</span><span class="admin-breadcrumb-current">${esc(title)}</span></p>
        <h1 id="page-title" tabindex="-1">${esc(title)}</h1>
        <p class="lead">${subtitle}</p>
      </div>
      ${actions ? `<div class="admin-page-actions">${actions}</div>` : ""}
    </div>`;
  }

  function adminStatCard(label, value, tone = "", detail = "") {
    return `<article class="admin-stat ${tone}">
      <div class="admin-stat-top">
        <span class="admin-stat-label">${esc(label)}</span>
        <span class="admin-stat-dot" aria-hidden="true"></span>
      </div>
      <strong class="admin-stat-value">${esc(String(value))}</strong>
      <small class="admin-stat-detail">${detail ? detail : "&nbsp;"}</small>
    </article>`;
  }

  function adminEmpty(title, message) {
    return `<div class="admin-empty">
      <span class="admin-empty-icon" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line></svg>
      </span>
      <strong>${esc(title)}</strong>
      <p>${esc(message)}</p>
    </div>`;
  }

  function adminPager(kind, data) {
    if (!data || !data.pages || data.pages <= 1) {
      const total = data && typeof data.total === "number" ? data.total : 0;
      return `<div class="admin-pager-meta">${total} record${total === 1 ? "" : "s"}</div>`;
    }
    return `<div class="admin-pagination" data-pager="${kind}">
      <button type="button" class="btn ghost small" data-page="${data.page - 1}" ${data.page <= 1 ? "disabled" : ""}>Previous</button>
      <span>Page <strong>${data.page}</strong> of <strong>${data.pages}</strong> · ${data.total} record${data.total === 1 ? "" : "s"}</span>
      <button type="button" class="btn ghost small" data-page="${data.page + 1}" ${data.page >= data.pages ? "disabled" : ""}>Next</button>
    </div>`;
  }

  function bindAdminPager(kind) {
    $$(`.admin-pagination[data-pager="${kind}"] [data-page]`).forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = Number(btn.dataset.page || 0);
        if (next > 0) {
          adminFiltersState[kind].page = next;
          renderAdmin();
        }
      });
    });
  }

  function adminTable(headers, rows, emptyTitle, emptyText) {
    if (!rows) {
      return adminEmpty(emptyTitle || "Nothing here yet", emptyText || "Records will appear here when they are available.");
    }
    return `<div class="admin-table-wrap"><table class="admin-table">
      <thead><tr>${headers.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  function setAdminBadge(name, count) {
    $$(`[data-admin-badge="${name}"]`).forEach((el) => {
      const num = Number(count || 0);
      el.textContent = String(num);
      el.hidden = num <= 0;
    });
  }

  function updateAdminBadges({ reports, matches, claims, notifications } = {}) {
    if (reports !== undefined) setAdminBadge("reports", reports);
    if (matches !== undefined) setAdminBadge("matches", matches);
    if (claims !== undefined) setAdminBadge("claims", claims);
    if (notifications !== undefined) setAdminBadge("notifications", notifications);
  }

  function bindAdminSearch(kind, inputId) {
    const input = $("#" + inputId);
    if (!input) return;
    input.addEventListener("input", () => {
      clearTimeout(adminSearchTimers[kind]);
      adminSearchTimers[kind] = setTimeout(async () => {
        adminFiltersState[kind].q = input.value;
        adminFiltersState[kind].page = 1;
        await renderAdmin();
        const restored = $("#" + inputId);
        if (restored) {
          restored.focus();
          try { restored.setSelectionRange(restored.value.length, restored.value.length); } catch (e) { /* ignore */ }
        }
      }, 320);
    });
  }

  function bindAdminFilter(kind, elementId, key, numeric = false) {
    const el = $("#" + elementId);
    if (!el) return;
    el.addEventListener("change", () => {
      adminFiltersState[kind][key] = numeric ? Number(el.value || 1) : el.value;
      adminFiltersState[kind].page = 1;
      renderAdmin();
    });
  }

  function bindAdminGo() {
    $$("#view [data-admin-go]").forEach((btn) => {
      btn.addEventListener("click", () => setAdminPage(btn.dataset.adminGo));
    });
  }

  function downloadAdminCsv(dataset) {
    const a = document.createElement("a");
    a.href = `api/admin/export?dataset=${encodeURIComponent(dataset)}`;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    showToast("Preparing your CSV download...", "info", 1800);
  }

  function ensureAdminModal() {
    let modal = $("#admin-modal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "admin-modal";
    modal.className = "modal admin-modal";
    modal.setAttribute("aria-hidden", "true");
    modal.innerHTML = `<div class="modal-backdrop" data-admin-modal-close></div>
      <div class="modal-dialog admin-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-modal-title">
        <button type="button" class="modal-close" data-admin-modal-close aria-label="Close">&times;</button>
        <div class="admin-modal-body">
          <h2 class="modal-title" id="admin-modal-title"></h2>
          <div id="admin-modal-content"></div>
        </div>
      </div>`;
    document.body.appendChild(modal);
    $$("[data-admin-modal-close]", modal).forEach((el) => el.addEventListener("click", closeAdminModal));
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && modal.classList.contains("open")) closeAdminModal();
    });
    return modal;
  }

  function openAdminModal(title, html, { wide = false } = {}) {
    const modal = ensureAdminModal();
    const dialog = $(".admin-dialog", modal);
    if (dialog) dialog.classList.toggle("admin-dialog-wide", !!wide);
    const titleEl = $("#admin-modal-title", modal);
    if (titleEl) titleEl.textContent = title;
    const content = $("#admin-modal-content", modal);
    if (content) content.innerHTML = html;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    adminModalOpen = true;
    document.body.style.overflow = "hidden";
  }

  function closeAdminModal() {
    const modal = $("#admin-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
    adminModalOpen = false;
    if (!document.querySelector(".modal.open")) document.body.style.overflow = "";
  }

  function adminConfirm({ title = "Are you sure?", message = "", confirmLabel = "Confirm", danger = false } = {}) {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "modal open admin-confirm";
      wrap.setAttribute("aria-hidden", "false");
      wrap.innerHTML = `<div class="modal-backdrop"></div>
        <div class="modal-dialog confirm-dialog" role="alertdialog" aria-modal="true">
          <div class="confirm-icon ${danger ? "danger" : ""}" aria-hidden="true">${danger ? "!" : "?"}</div>
          <h2 class="confirm-title">${esc(title)}</h2>
          <p class="confirm-text">${esc(message)}</p>
          <div class="confirm-actions">
            <button type="button" class="btn ghost" data-confirm-cancel>Cancel</button>
            <button type="button" class="btn ${danger ? "confirm-logout" : ""}" data-confirm-ok>${esc(confirmLabel)}</button>
          </div>
        </div>`;
      document.body.appendChild(wrap);
      const finish = (value) => {
        wrap.remove();
        document.removeEventListener("keydown", onKey);
        if (!document.querySelector(".modal.open")) document.body.style.overflow = "";
        resolve(value);
      };
      const onKey = (event) => { if (event.key === "Escape") finish(false); };
      document.addEventListener("keydown", onKey);
      $("[data-confirm-cancel]", wrap)?.addEventListener("click", () => finish(false));
      $("[data-confirm-ok]", wrap)?.addEventListener("click", () => finish(true));
      $(".modal-backdrop", wrap)?.addEventListener("click", () => finish(false));
    });
  }

  function adminLoadingPage() {
    return `${adminHead("Loading workspace", "Fetching the latest records for this page.")}
      <div class="admin-card admin-loading">
        <span class="admin-spinner" aria-hidden="true"></span>
        <div class="admin-loading-copy"><strong>Loading data</strong><span>Please wait a moment...</span></div>
      </div>`;
  }

  function adminErrorPage(message) {
    return `${adminHead("Could not load this page", "The server returned an unexpected response.")}
      <div class="admin-card admin-empty"><strong>${esc(message || "Something went wrong.")}</strong>
      <p>Check that the Flask server is running, then try again.</p>
      <button type="button" class="btn" id="admin-retry">Try again</button></div>`;
  }

  function adminProgress(label, value, total, tone = "") {
    const safeTotal = Math.max(1, Number(total || 0));
    const pct = Math.max(0, Math.min(100, (Number(value || 0) / safeTotal) * 100));
    return `<div class="admin-progress-row">
      <div class="admin-progress-head"><span>${esc(label)}</span><strong>${Number(value || 0)}</strong></div>
      <div class="admin-progress-track"><span class="admin-progress-fill ${tone}" style="width:${pct}%"></span></div>
    </div>`;
  }

  function adminBarChart(rows, series, labels) {
    if (!rows || !rows.length) return `<p class="admin-muted">No activity in this period.</p>`;
    const max = Math.max(
      1,
      ...rows.map((row) => series.reduce((sum, key) => sum + Number(row[key] || 0), 0))
    );
    const legend = series.map((key, index) => `<span class="admin-legend"><i class="admin-legend-dot s${index}"></i>${esc(labels[index])}</span>`).join("");
    return `<div class="admin-chart">${rows.map((row) => {
      const bars = series.map((key, index) => {
        const val = Number(row[key] || 0);
        return `<span class="admin-chart-bar s${index}" style="width:${(val / max) * 100}%" title="${esc(labels[index])}: ${val}"></span>`;
      }).join("");
      const values = series.map((key) => Number(row[key] || 0)).join(" / ");
      return `<div class="admin-chart-row">
        <span class="admin-chart-label">${esc(row.month || row.label || "")}</span>
        <div class="admin-chart-track">${bars}</div>
        <span class="admin-chart-value">${values}</span>
      </div>`;
    }).join("")}</div><div class="admin-chart-legend">${legend}</div>`;
  }

  async function ensureAdminLookups() {
    if (adminData.lookups && adminData.lookups.categories && adminData.lookups.locations) return adminData.lookups;
    try {
      adminData.lookups = await api.adminLookups();
    } catch (e) {
      adminData.lookups = { categories: [], locations: [] };
    }
    return adminData.lookups;
  }

  function bindAdminNav() {
    if (adminSidebarBound) return;
    const sidebar = $("#admin-sidebar");
    if (!sidebar) return;
    adminSidebarBound = true;
    sidebar.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-admin-nav]");
      if (!btn) return;
      setAdminPage(btn.dataset.adminNav);
    });
    const signout = $("#admin-nav-signout");
    if (signout) signout.addEventListener("click", () => openLogoutModal(signout));
  }

  async function setAdminPage(page) {
    adminPage = ADMIN_PAGES.includes(page) ? page : "dashboard";
    $$("#admin-sidebar [data-admin-nav]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.adminNav === adminPage);
    });
    await renderAdmin();
    scrollTop();
    const heading = $("#page-title");
    if (heading) heading.focus({ preventScroll: true });
  }

  async function renderAdmin() {
    const user = getCurrentUser();
    if (!user || user.role !== "admin") return;
    $$("#admin-sidebar [data-admin-nav]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.adminNav === adminPage);
    });
    const cacheKey = adminPage === "lost-found" ? "reports" : adminPage;
    if (!adminData[cacheKey]) setPage(adminLoadingPage(), { focus: false });
    try {
      if (adminPage === "dashboard") await renderAdminDashboard();
      else if (adminPage === "lost-found") await renderAdminLostFound();
      else if (adminPage === "matches") await renderAdminMatches();
      else if (adminPage === "claims") await renderAdminClaims();
      else if (adminPage === "students") await renderAdminStudents();
      else if (adminPage === "notifications") await renderAdminNotifications();
      else if (adminPage === "analytics") await renderAdminAnalytics();
      else if (adminPage === "settings") await renderAdminSettings();
    } catch (err) {
      console.error(err);
      setPage(adminErrorPage(err.message), { focus: false });
      $("#admin-retry")?.addEventListener("click", () => renderAdmin());
    }
  }

  // ---------- Admin: dashboard ----------
  async function renderAdminDashboard() {
    const data = await api.adminDashboard();
    adminData.dashboard = data;
    const s = data.stats || {};
    updateAdminBadges({
      reports: s.pending_reports,
      matches: s.potential_matches,
      claims: s.pending_claims
    });

    const activity = Array.isArray(data.recent_activities) ? data.recent_activities : [];
    const activityRows = activity.length
      ? activity.map((item) => `<li class="admin-activity-item">
          <span class="admin-activity-dot ${adminTone(item.status)}" aria-hidden="true"></span>
          <div><strong>${esc(item.description || "")}</strong><small>${adminWhen(item.created_at)} · ${esc(item.status_label || "")}</small></div>
        </li>`).join("")
      : `<li class="admin-activity-empty">No activity recorded yet.</li>`;

    const monthly = Array.isArray(data.monthly_activity) ? data.monthly_activity : [];

    setPage(`
      ${adminHead(
        "Dashboard overview",
        "Monitor reports, matches, claims, and student accounts across the Lost & Found office.",
        `<button type="button" class="btn ghost small" data-admin-go="analytics">View analytics</button>
         <button type="button" class="btn small" data-admin-go="lost-found">Review reports</button>`
      )}
      <div class="admin-stat-grid">
        ${adminStatCard("Lost reports", s.total_lost || 0, "lost")}
        ${adminStatCard("Found reports", s.total_found || 0, "found")}
        ${adminStatCard("Pending review", s.pending_reports || 0, "warn")}
        ${adminStatCard("Potential matches", s.potential_matches || 0, "info")}
        ${adminStatCard("Pending claims", s.pending_claims || 0, "warn")}
        ${adminStatCard("Returned items", s.returned_items || 0, "ok")}
        ${adminStatCard("Active students", s.active_students || 0)}
        ${adminStatCard("Recovery rate", `${data.recovery_rate || 0}%`, "ok", `Claim approval ${data.claim_approval_rate || 0}%`)}
      </div>

      <div class="admin-dashboard-grid">
        <section class="admin-card">
          <header class="admin-card-head"><div><h2>Recent activity</h2><p>Latest reports, matches, and claim updates.</p></div></header>
          <ul class="admin-activity-list">${activityRows}</ul>
        </section>
        <section class="admin-card">
          <header class="admin-card-head"><div><h2>Office snapshot</h2><p>Where attention is needed right now.</p></div></header>
          <div class="admin-progress-list">
            ${adminProgress("Reports pending review", s.pending_reports || 0, Math.max(1, (s.pending_reports || 0) + (s.total_lost || 0) + (s.total_found || 0)), "warn")}
            ${adminProgress("Potential matches to review", s.potential_matches || 0, Math.max(1, data.monthly_activity ? data.monthly_activity.reduce((sum, row) => sum + Number(row.lost || 0) + Number(row.found || 0), 0) : 1), "info")}
            ${adminProgress("Claims awaiting action", s.pending_claims || 0, Math.max(1, (s.pending_claims || 0) + (s.returned_items || 0)), "warn")}
            ${adminProgress("Approved claim rate", Number(data.claim_approval_rate || 0), 100, "ok")}
            ${adminProgress("Found-item recovery rate", Number(data.recovery_rate || 0), 100, "ok")}
          </div>
          <div class="admin-quick-actions">
            <button type="button" class="admin-quick-btn" data-admin-go="matches"><span>Review matches</span><strong>${s.potential_matches || 0}</strong></button>
            <button type="button" class="admin-quick-btn" data-admin-go="claims"><span>Process claims</span><strong>${s.pending_claims || 0}</strong></button>
            <button type="button" class="admin-quick-btn" data-admin-go="notifications"><span>Send announcement</span><strong aria-hidden="true">&#8250;</strong></button>
            <button type="button" class="admin-quick-btn" data-admin-go="students"><span>Manage students</span><strong>${s.active_students || 0}</strong></button>
          </div>
        </section>
      </div>

      <section class="admin-card">
        <header class="admin-card-head"><div><h2>Report volume</h2><p>Lost and found reports logged over the last months.</p></div></header>
        ${adminBarChart(monthly, ["lost", "found"], ["Lost", "Found"])}
      </section>
    `, { focus: false });

    bindAdminGo();
  }

  // ---------- Admin: lost & found reports ----------
  async function renderAdminLostFound() {
    const lookups = await ensureAdminLookups();
    const f = adminFiltersState.reports;
    const data = await api.adminReports({
      kind: adminTab,
      status: f.status,
      q: f.q,
      category: f.category,
      location: f.location,
      from: f.from,
      to: f.to,
      sort: f.sort,
      page: f.page,
      per_page: 10
    });
    adminData.reports = data;

    const categories = (lookups.categories || []).filter((item) => item.is_active).map((item) => item.name);
    const locations = (lookups.locations || []).filter((item) => item.is_active).map((item) => item.name);
    const reports = Array.isArray(data.reports) ? data.reports : [];
    const rows = reports.length
      ? reports.map((r) => {
          const photo = r.photo_url
            ? `<img class="admin-thumb" src="${esc(r.photo_url)}" alt="" loading="lazy">`
            : `<span class="admin-thumb placeholder" aria-hidden="true">No photo</span>`;
          const claimText = Number(r.claims_count || 0) > 0
            ? `<span class="admin-badge info">${r.claims_count} claim${Number(r.claims_count) === 1 ? "" : "s"}</span>`
            : (r.has_match ? `<span class="admin-badge info">Match</span>` : `<span class="admin-muted">â€”</span>`);
          return `<tr>
            <td><div class="admin-item-cell">${photo}<div><strong>${esc(r.item_name)}</strong><small>${esc(r.ref)} · ${esc(r.category)}</small></div></div></td>
            <td>${adminBadge(r.kind === "found" ? "Found" : "Lost", r.kind)}</td>
            <td><div class="admin-owner-cell"><strong>${esc(r.owner_name || "Unknown")}</strong><small>${esc(r.owner_student_no || "")}</small></div></td>
            <td>${esc(fmtDate(r.event_date))}</td>
            <td>${adminBadge(r.admin_status_label || r.admin_status, r.admin_status)}</td>
            <td>${claimText}</td>
            <td>${adminWhen(r.updated_at)}</td>
            <td class="admin-actions-cell">
              <button type="button" class="admin-link-btn" data-report-view="${r.id}">View</button>
              ${r.admin_status === "pending_review" ? `<button type="button" class="admin-link-btn ok" data-report-approve="${r.id}">Approve</button>` : ""}
            </td>
          </tr>`;
        }).join("")
      : "";

    const statusOptions = [
      ["all", "All statuses"],
      ["pending_review", "Pending Review"],
      ["approved", "Approved"],
      ["potential_match", "Potential Match"],
      ["claim_pending", "Claim Pending"],
      ["resolved", "Resolved"],
      ["rejected", "Rejected"]
    ];

    setPage(`
      ${adminHead(
        "Lost & Found management",
        "Review every submitted report, moderate new submissions, and record custody or return actions.",
        `<button type="button" class="btn ghost small" data-admin-export="reports">Export CSV</button>
         <button type="button" class="btn ghost small" id="admin-reports-refresh">Refresh</button>`
      )}
      <div class="admin-tabs" role="tablist" aria-label="Report type">
        ${[["all", "All reports"], ["lost", "Lost items"], ["found", "Found items"]].map(([value, label]) =>
          `<button type="button" role="tab" class="admin-tab${adminTab === value ? " active" : ""}" data-report-tab="${value}" aria-selected="${adminTab === value}">${label}</button>`
        ).join("")}
      </div>
      <div class="admin-toolbar">
        <div class="admin-field grow"><label for="admin-report-q">Search</label>
          <input id="admin-report-q" type="search" value="${esc(f.q)}" placeholder="Item, reference, student, location..." autocomplete="off"></div>
        <div class="admin-field"><label for="admin-report-status">Status</label>
          <select id="admin-report-status">${statusOptions.map(([value, label]) => `<option value="${value}"${f.status === value ? " selected" : ""}>${label}</option>`).join("")}</select></div>
        <div class="admin-field"><label for="admin-report-category">Category</label>
          <select id="admin-report-category"><option value="all">All categories</option>${categories.map((name) => `<option value="${esc(name)}"${f.category === name ? " selected" : ""}>${esc(name)}</option>`).join("")}</select></div>
        <div class="admin-field"><label for="admin-report-location">Location</label>
          <select id="admin-report-location"><option value="all">All locations</option>${locations.map((name) => `<option value="${esc(name)}"${f.location === name ? " selected" : ""}>${esc(name)}</option>`).join("")}</select></div>
        <div class="admin-field"><label for="admin-report-sort">Sort</label>
          <select id="admin-report-sort">
            <option value="newest"${f.sort === "newest" ? " selected" : ""}>Newest first</option>
            <option value="oldest"${f.sort === "oldest" ? " selected" : ""}>Oldest first</option>
            <option value="updated"${f.sort === "updated" ? " selected" : ""}>Recently updated</option>
          </select></div>
        <div class="admin-toolbar-actions"><button type="button" class="btn ghost small" id="admin-report-clear">Clear filters</button></div>
      </div>
      ${adminTable(["Item", "Type", "Reported by", "Event date", "Status", "Match / claims", "Updated", "Actions"], rows, "No reports found", "Try a different status, type, or search term.")}
      ${adminPager("reports", data)}
    `, { focus: false });

    $$("#view [data-report-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        adminTab = btn.dataset.reportTab;
        adminFiltersState.reports.page = 1;
        renderAdmin();
      });
    });
    bindAdminSearch("reports", "admin-report-q");
    bindAdminFilter("reports", "admin-report-status", "status");
    bindAdminFilter("reports", "admin-report-category", "category");
    bindAdminFilter("reports", "admin-report-location", "location");
    bindAdminFilter("reports", "admin-report-sort", "sort");
    $("#admin-report-clear")?.addEventListener("click", () => {
      adminFiltersState.reports = { kind: "all", status: "all", q: "", category: "all", location: "all", from: "", to: "", sort: "newest", page: 1 };
      renderAdmin();
    });
    $("#admin-reports-refresh")?.addEventListener("click", () => renderAdmin());
    $$("#view [data-admin-export]").forEach((btn) => btn.addEventListener("click", () => downloadAdminCsv(btn.dataset.adminExport)));
    bindAdminPager("reports");
    $$("#view [data-report-view]").forEach((btn) => btn.addEventListener("click", () => openAdminReportDetail(btn.dataset.reportView)));
    $$("#view [data-report-approve]").forEach((btn) => btn.addEventListener("click", async () => {
      const ok = await adminConfirm({ title: "Approve this report?", message: "The report will become visible to students and matching will run automatically.", confirmLabel: "Approve report" });
      if (!ok) return;
      try {
        await api.adminModerateReport(btn.dataset.reportApprove, { action: "approve", note: "" });
        showToast("Report approved.", "success");
        if (adminData.dashboard) adminData.dashboard = null;
        renderAdmin();
      } catch (err) { showToast(err.message || "Could not approve the report.", "error"); }
    }));
  }

  async function openAdminReportDetail(reportId) {
    try {
      const data = await api.adminReport(reportId);
      const r = data.report;
      await ensureAdminLookups();
      const claims = Array.isArray(r.claims) ? r.claims : [];
      const matches = Array.isArray(r.matches) ? r.matches : [];
      const history = Array.isArray(r.history) ? r.history : [];
      const photo = r.photo_url
        ? `<img class="admin-detail-photo-img" src="${esc(r.photo_url)}" alt="${esc(r.item_name)}">`
        : `<div class="admin-detail-photo-img placeholder">No photo</div>`;

      const claimLinks = claims.length
        ? claims.map((c) => `<button type="button" class="admin-list-row" data-claim-open="${c.id}">
            <span><strong>${esc(c.claimant_name || "Student")}</strong><small>${esc(c.claimant_student_no || "")} · ${adminWhen(c.created_at)}</small></span>
            ${adminBadge(c.status_label || c.status, c.status)}
          </button>`).join("")
        : `<p class="admin-muted">No claims submitted for this item.</p>`;

      const matchLinks = matches.length
        ? matches.map((m) => `<button type="button" class="admin-list-row" data-match-open="${m.id}">
            <span><strong>${esc(m.lost_item_name || "")} â†” ${esc(m.found_item_name || "")}</strong><small>Confidence ${Number(m.confidence_score || 0).toFixed(1)}% · ${adminWhen(m.updated_at)}</small></span>
            ${adminBadge(m.status, m.status)}
          </button>`).join("")
        : `<p class="admin-muted">No matches recorded for this item.</p>`;

      const historyRows = history.length
        ? history.map((h) => `<tr><td>${adminWhen(h.created_at)}</td><td>${esc(h.admin_name || "")}</td><td>${esc(h.description || h.action || "")}</td></tr>`).join("")
        : "";

      const modButtons = [];
      if (r.moderation_status === "pending") {
        modButtons.push(`<button type="button" class="btn small" data-mod-action="approve">Approve</button>`);
        modButtons.push(`<button type="button" class="btn ghost small danger-text" data-mod-action="reject">Reject</button>`);
      } else {
        if (r.moderation_status === "rejected") modButtons.push(`<button type="button" class="btn small" data-mod-action="approve">Approve report</button>`);
        modButtons.push(`<button type="button" class="btn ghost small danger-text" data-mod-action="archive">Archive</button>`);
      }
      if (r.admin_status !== "resolved") {
        modButtons.push(`<button type="button" class="btn small" data-mod-action="return">${r.kind === "found" ? "Mark returned / released" : "Mark recovered"}</button>`);
      }

      const detailHtml = `
        <div class="admin-detail-badges">
          ${adminBadge(r.kind === "found" ? "Found item" : "Lost item", r.kind)}
          ${adminBadge(r.admin_status_label || r.admin_status, r.admin_status)}
          ${r.custody_location ? `<span class="admin-badge neutral">Custody: ${esc(r.custody_location)}</span>` : ""}
        </div>
        <div class="admin-detail-grid">
          <div class="admin-detail-photo">${photo}</div>
          <div class="admin-detail-info">
            <h3>${esc(r.item_name)}</h3>
            <p class="admin-muted">Reference ${esc(r.ref)}</p>
            <dl class="admin-detail-list">
              <div><dt>Reported by</dt><dd>${esc(r.owner_name || "Unknown")}${r.owner_student_no ? ` · ${esc(r.owner_student_no)}` : ""}</dd></div>
              <div><dt>Category</dt><dd>${esc(r.category || "â€”")}</dd></div>
              <div><dt>Brand / color</dt><dd>${esc([r.brand, r.color].filter(Boolean).join(" · ") || "â€”")}</dd></div>
              <div><dt>Location</dt><dd>${esc([r.location_area, r.location_detail].filter(Boolean).join(" â€” ") || "â€”")}</dd></div>
              <div><dt>Event date</dt><dd>${esc(fmtDate(r.event_date))}</dd></div>
              <div><dt>Contact</dt><dd>${esc(r.contact_info || "â€”")}</dd></div>
              <div><dt>Distinct mark</dt><dd>${esc(r.unique_mark || "â€”")}</dd></div>
              <div><dt>Description</dt><dd>${esc(r.description || "â€”")}</dd></div>
              <div><dt>Submitted</dt><dd>${adminWhen(r.created_at)}</dd></div>
              <div><dt>Last updated</dt><dd>${adminWhen(r.updated_at)}</dd></div>
            </dl>
          </div>
        </div>
        <div class="admin-modal-actions">
          ${modButtons.join("")}
          <button type="button" class="btn ghost small" id="admin-report-edit-toggle">Edit details</button>
        </div>
        <label class="admin-field full"><span>Moderation note (optional)</span>
          <textarea id="admin-moderation-note" rows="2" placeholder="Explain the reason for a rejection or action..."></textarea></label>
        <form id="admin-report-edit-form" class="admin-edit-panel" hidden>
          <div class="admin-form-grid">
            <label class="admin-field"><span>Item name</span><input name="item_name" value="${esc(r.item_name)}" required></label>
            <label class="admin-field"><span>Category</span><input name="category" value="${esc(r.category)}" list="admin-report-categories" required></label>
            <label class="admin-field"><span>Brand / model</span><input name="brand" value="${esc(r.brand || "")}"></label>
            <label class="admin-field"><span>Color</span><input name="color" value="${esc(r.color || "")}"></label>
            <label class="admin-field"><span>Location area</span><input name="location_area" value="${esc(r.location_area)}" required></label>
            <label class="admin-field"><span>Location detail</span><input name="location_detail" value="${esc(r.location_detail)}" required></label>
            <label class="admin-field"><span>Event date</span><input name="event_date" type="date" value="${esc(r.event_date)}" max="${esc(todayISO())}" required></label>
            <label class="admin-field"><span>Custody location</span><input name="custody_location" value="${esc(r.custody_location || "")}" placeholder="e.g. Security office shelf B"></label>
            <label class="admin-field full"><span>Description</span><textarea name="description" rows="2">${esc(r.description || "")}</textarea></label>
            <label class="admin-field"><span>Distinct mark</span><input name="unique_mark" value="${esc(r.unique_mark || "")}"></label>
            <label class="admin-field"><span>Contact</span><input name="contact_info" value="${esc(r.contact_info || "")}" required></label>
          </div>
          <datalist id="admin-report-categories">${(adminData.lookups?.categories || []).map((c) => `<option value="${esc(c.name)}"></option>`).join("")}</datalist>
          <div class="admin-form-actions"><button type="submit" class="btn small">Save changes</button><button type="button" class="btn ghost small" id="admin-report-edit-cancel">Cancel</button></div>
        </form>
        <section class="admin-detail-section"><header><h3>Claims</h3><p>Verification history for this found item.</p></header>${claimLinks}</section>
        <section class="admin-detail-section"><header><h3>Matches</h3><p>Potential and confirmed matches involving this report.</p></header>${matchLinks}</section>
        <section class="admin-detail-section"><header><h3>Admin history</h3><p>Actions recorded for this report.</p></header>
          ${historyRows ? `<div class="admin-table-wrap"><table class="admin-table compact"><thead><tr><th>Time</th><th>Admin</th><th>Action</th></tr></thead><tbody>${historyRows}</tbody></table></div>` : `<p class="admin-muted">No admin actions recorded yet.</p>`}
        </section>`;

      openAdminModal(`${r.kind === "found" ? "Found" : "Lost"} report · ${r.ref}`, detailHtml, { wide: true });

      const noteField = $("#admin-moderation-note");
      $$("#admin-modal-content [data-mod-action]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const action = btn.dataset.modAction;
          const labels = { approve: "Approve report", reject: "Reject report", archive: "Archive report", return: r.kind === "found" ? "Release item" : "Mark recovered" };
          const ok = await adminConfirm({
            title: `${labels[action] || "Update report"}?`,
            message: action === "reject" ? "The report will be hidden from students and any pending matches will be invalidated." : "This updates the report status and notifies the student.",
            confirmLabel: labels[action] || "Confirm",
            danger: action === "reject" || action === "archive"
          });
          if (!ok) return;
          try {
            await api.adminModerateReport(r.id, { action, note: noteField ? noteField.value : "" });
            showToast("Report updated.", "success");
            adminData.reports = null;
            adminData.dashboard = null;
            closeAdminModal();
            renderAdmin();
          } catch (err) { showToast(err.message || "Could not update the report.", "error"); }
        });
      });
      $("#admin-report-edit-toggle")?.addEventListener("click", () => {
        const form = $("#admin-report-edit-form");
        if (form) form.hidden = !form.hidden;
      });
      $("#admin-report-edit-cancel")?.addEventListener("click", () => { const form = $("#admin-report-edit-form"); if (form) form.hidden = true; });
      $("#admin-report-edit-form")?.addEventListener("submit", async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const payload = Object.fromEntries(new FormData(form).entries());
        payload.kind = r.kind;
        try {
          await api.adminUpdateReport(r.id, payload);
          showToast("Report details saved.", "success");
          adminData.reports = null;
          closeAdminModal();
          renderAdmin();
        } catch (err) {
          const field = err.data && err.data.fields ? Object.values(err.data.fields)[0] : "";
          showToast(field || err.message || "Could not save the report.", "error");
        }
      });
      $$("#admin-modal-content [data-claim-open]").forEach((btn) => btn.addEventListener("click", () => openAdminClaimDetail(btn.dataset.claimOpen)));
      $$("#admin-modal-content [data-match-open]").forEach((btn) => btn.addEventListener("click", () => openAdminMatchDetail(btn.dataset.matchOpen)));
    } catch (err) {
      showToast(err.message || "Could not load the report.", "error");
    }
  }

  // ---------- Admin: potential matches ----------
  async function renderAdminMatches() {
    const f = adminFiltersState.matches;
    const data = await api.adminMatches({ status: f.status, q: f.q, page: f.page, per_page: 10 });
    adminData.matches = data;
    const counts = data.counts || {};
    const allCount = Object.values(counts).reduce((sum, value) => sum + Number(value || 0), 0);
    const matches = Array.isArray(data.matches) ? data.matches : [];

    const rows = matches.length
      ? matches.map((m) => `<tr>
          <td><div class="admin-pair-cell">
            <div><span class="admin-mini-label">Lost</span><strong>${esc(m.lost_report.item_name)}</strong><small>${esc(m.lost_report.ref)} · ${esc(m.lost_report.owner_name)}</small></div>
            <span class="admin-pair-link" aria-hidden="true">â†”</span>
            <div><span class="admin-mini-label">Found</span><strong>${esc(m.found_report.item_name)}</strong><small>${esc(m.found_report.ref)} · ${esc(m.found_report.owner_name)}</small></div>
          </div></td>
          <td><div class="admin-confidence"><strong>${Number(m.confidence_score || 0).toFixed(1)}%</strong><span class="admin-progress-track"><span class="admin-progress-fill info" style="width:${Math.max(0, Math.min(100, Number(m.confidence_score || 0)))}%"></span></span></div></td>
          <td class="admin-reason-cell">${esc((m.match_reasons || "").slice(0, 120))}${(m.match_reasons || "").length > 120 ? "..." : ""}</td>
          <td>${adminBadge(m.display_status_label || m.display_status, m.display_status)}</td>
          <td>${m.claim_id ? adminBadge(m.claim_status_label || m.claim_status, m.claim_status) : `<span class="admin-muted">â€”</span>`}</td>
          <td>${adminWhen(m.updated_at)}</td>
          <td class="admin-actions-cell"><button type="button" class="admin-link-btn" data-match-view="${m.id}">Review</button></td>
        </tr>`).join("")
      : "";

    const chips = [
      ["all", "All", allCount],
      ["pending", "Pending review", counts.pending || 0],
      ["confirmed", "Confirmed", counts.confirmed || 0],
      ["claim_submitted", "Claim submitted", counts.claim_submitted || 0],
      ["dismissed", "Dismissed", counts.dismissed || 0],
      ["resolved", "Resolved", counts.resolved || 0]
    ];

    setPage(`
      ${adminHead(
        "Potential matches",
        "Review the scores produced by the existing matching algorithm and confirm or dismiss each pair.",
        `<span class="admin-head-note">Scores are generated automatically. They are never edited by hand.</span>`
      )}
      <div class="admin-chip-row">
        ${chips.map(([value, label, count]) => `<button type="button" class="admin-chip${f.status === value ? " active" : ""}" data-match-status="${value}">${esc(label)} <span>${count}</span></button>`).join("")}
      </div>
      <div class="admin-toolbar">
        <div class="admin-field grow"><label for="admin-match-q">Search</label><input id="admin-match-q" type="search" value="${esc(f.q)}" placeholder="Item, reference, or student..." autocomplete="off"></div>
        <div class="admin-toolbar-actions"><button type="button" class="btn ghost small" id="admin-match-refresh">Refresh</button></div>
      </div>
      ${adminTable(["Match pair", "Confidence", "Reasons", "Status", "Claim", "Updated", "Actions"], rows, "No potential matches", "New pairs will appear here when reports are submitted or edited.")}
      ${adminPager("matches", data)}
    `, { focus: false });

    $$("#view [data-match-status]").forEach((btn) => btn.addEventListener("click", () => {
      adminFiltersState.matches.status = btn.dataset.matchStatus;
      adminFiltersState.matches.page = 1;
      renderAdmin();
    }));
    bindAdminSearch("matches", "admin-match-q");
    $("#admin-match-refresh")?.addEventListener("click", () => renderAdmin());
    bindAdminPager("matches");
    $$("#view [data-match-view]").forEach((btn) => btn.addEventListener("click", () => openAdminMatchDetail(btn.dataset.matchView)));
  }

  async function openAdminMatchDetail(matchId) {
    try {
      const data = await api.adminMatch(matchId);
      const m = data.match;
      const reviewRows = (m.reviews || []).length
        ? m.reviews.map((row) => `<tr><td>${adminWhen(row.created_at)}</td><td>${esc(row.admin_name || "Admin")}</td><td>${esc(row.action || "")}</td><td>${esc(row.note || "â€”")}</td></tr>`).join("")
        : "";
      const side = (report, label) => `<div class="admin-match-card">
        ${report.photo_url ? `<img src="${esc(report.photo_url)}" alt="">` : `<span class="admin-match-photo placeholder">No photo</span>`}
        <div><span class="admin-mini-label">${label}</span><strong>${esc(report.item_name)}</strong>
        <small>${esc(report.ref)} · ${esc(report.owner_name || "")} ${report.owner_student_no ? `(${esc(report.owner_student_no)})` : ""}</small>
        <p>${esc([report.category, report.location_area, report.location_detail].filter(Boolean).join(" · "))}</p>
        <p class="admin-muted">${esc(report.description || "")}</p></div>
      </div>`;

      const actions = [];
      if (m.display_status === "pending") {
        actions.push(`<button type="button" class="btn small" data-match-action="confirm">Confirm match</button>`);
        actions.push(`<button type="button" class="btn ghost small danger-text" data-match-action="dismiss">Dismiss</button>`);
      } else if (m.display_status === "confirmed") {
        actions.push(`<button type="button" class="btn ghost small danger-text" data-match-action="dismiss">Dismiss match</button>`);
      } else if (m.display_status === "dismissed") {
        actions.push(`<button type="button" class="btn small" data-match-action="reopen">Reopen review</button>`);
      }

      openAdminModal("Potential match review", `
        <div class="admin-detail-badges">${adminBadge(m.display_status_label || m.display_status, m.display_status)} <span class="admin-badge info">${Number(m.confidence_score || 0).toFixed(1)}% confidence</span></div>
        <div class="admin-match-grid">${side(m.lost_report, "Lost report")}${side(m.found_report, "Found report")}</div>
        <section class="admin-detail-section"><header><h3>Match reasons</h3><p>Generated by the existing matcher.</p></header>
          <p class="admin-reason-box">${esc(m.match_reasons || "No reasons recorded.")}</p></section>
        <div class="admin-modal-actions">${actions.join("")}</div>
        <label class="admin-field full"><span>Review note (optional)</span><textarea id="admin-match-note" rows="2"></textarea></label>
        <section class="admin-detail-section"><header><h3>Review history</h3></header>
          ${reviewRows ? `<div class="admin-table-wrap"><table class="admin-table compact"><thead><tr><th>Time</th><th>Admin</th><th>Action</th><th>Note</th></tr></thead><tbody>${reviewRows}</tbody></table></div>` : `<p class="admin-muted">No reviews recorded yet.</p>`}
        </section>
      `, { wide: true });

      const noteField = $("#admin-match-note");
      $$("#admin-modal-content [data-match-action]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const decision = btn.dataset.matchAction;
          const labels = { confirm: "Confirm match", dismiss: "Dismiss match", reopen: "Reopen review" };
          const ok = await adminConfirm({
            title: `${labels[decision]}?`,
            message: decision === "confirm" ? "Both reports will be marked as matched and the students will be notified." : "You can reopen the review later if needed.",
            confirmLabel: labels[decision],
            danger: decision === "dismiss"
          });
          if (!ok) return;
          try {
            await api.adminMatchDecision(m.id, { decision, note: noteField ? noteField.value : "" });
            showToast("Match updated.", "success");
            adminData.matches = null;
            adminData.dashboard = null;
            closeAdminModal();
            renderAdmin();
          } catch (err) { showToast(err.message || "Could not update the match.", "error"); }
        });
      });
    } catch (err) {
      showToast(err.message || "Could not load the match.", "error");
    }
  }

  // ---------- Admin: claim requests ----------
  async function renderAdminClaims() {
    const f = adminFiltersState.claims;
    const data = await api.adminClaims({ status: f.status, q: f.q, page: f.page, per_page: 10 });
    adminData.claims = data;
    const counts = data.counts || {};
    const summary = data.summary || {};
    const allCount = Object.values(counts).reduce((sum, value) => sum + Number(value || 0), 0);
    const claims = Array.isArray(data.claims) ? data.claims : [];

    const rows = claims.length
      ? claims.map((c) => `<tr>
          <td><div class="admin-owner-cell"><strong>${esc(c.claimant.full_name)}</strong><small>${esc(c.claimant.student_no)} · ${esc(c.claimant.program || "â€”")}</small></div></td>
          <td><div class="admin-item-cell">${c.found_report.photo_url ? `<img class="admin-thumb" src="${esc(c.found_report.photo_url)}" alt="" loading="lazy">` : `<span class="admin-thumb placeholder">No photo</span>`}<div><strong>${esc(c.found_report.item_name)}</strong><small>${esc(c.found_report.ref)}</small></div></div></td>
          <td>${adminBadge(c.status_label || c.status, c.status)}</td>
          <td>${adminWhen(c.created_at)}</td>
          <td>${esc(c.verifier_name || "â€”")}</td>
          <td class="admin-actions-cell"><button type="button" class="admin-link-btn" data-claim-view="${c.id}">Review</button></td>
        </tr>`).join("")
      : "";

    setPage(`
      ${adminHead(
        "Claim requests & verification",
        "Verify ownership, request more information, approve claims, and record when an item is released.",
        `<button type="button" class="btn ghost small" data-admin-export="claims">Export CSV</button>
         <button type="button" class="btn ghost small" id="admin-claim-refresh">Refresh</button>`
      )}
      <div class="admin-summary-grid">
        ${adminStatCard("Awaiting action", summary.pending || 0, "warn")}
        ${adminStatCard("Approved", summary.approved || 0, "ok")}
        ${adminStatCard("Rejected", summary.rejected || 0, "danger")}
        ${adminStatCard("Released / returned", summary.returned || 0, "ok")}
      </div>
      <div class="admin-chip-row">
        ${[["all", "All", allCount], ["pending", "Pending", counts.pending || 0], ["verification", "Under verification", counts.verification || 0], ["info_required", "Info required", counts.info_required || 0], ["approved", "Approved", counts.approved || 0], ["rejected", "Rejected", counts.rejected || 0], ["returned", "Released", counts.returned || 0]].map(([value, label, count]) =>
          `<button type="button" class="admin-chip${f.status === value ? " active" : ""}" data-claim-status="${value}">${esc(label)} <span>${count}</span></button>`
        ).join("")}
      </div>
      <div class="admin-toolbar">
        <div class="admin-field grow"><label for="admin-claim-q">Search</label><input id="admin-claim-q" type="search" value="${esc(f.q)}" placeholder="Student, item, reference, explanation..." autocomplete="off"></div>
        <div class="admin-toolbar-actions"><button type="button" class="btn ghost small" id="admin-claim-clear">Clear</button></div>
      </div>
      ${adminTable(["Claimant", "Found item", "Status", "Submitted", "Verified by", "Actions"], rows, "No claim requests", "Claims submitted by students will appear here.")}
      ${adminPager("claims", data)}
    `, { focus: false });

    $$("#view [data-claim-status]").forEach((btn) => btn.addEventListener("click", () => {
      adminFiltersState.claims.status = btn.dataset.claimStatus;
      adminFiltersState.claims.page = 1;
      renderAdmin();
    }));
    bindAdminSearch("claims", "admin-claim-q");
    $("#admin-claim-clear")?.addEventListener("click", () => {
      adminFiltersState.claims = { status: "all", q: "", page: 1 };
      renderAdmin();
    });
    $("#admin-claim-refresh")?.addEventListener("click", () => renderAdmin());
    $$("#view [data-admin-export]").forEach((btn) => btn.addEventListener("click", () => downloadAdminCsv(btn.dataset.adminExport)));
    bindAdminPager("claims");
    $$("#view [data-claim-view]").forEach((btn) => btn.addEventListener("click", () => openAdminClaimDetail(btn.dataset.claimView)));
  }

  async function openAdminClaimDetail(claimId) {
    try {
      const data = await api.adminClaim(claimId);
      const c = data.claim;
      const history = c.history || [];
      const historyRows = history.length
        ? history.map((row) => `<tr><td>${adminWhen(row.created_at)}</td><td>${esc(row.actor_name || "System")}</td><td>${esc(row.action || "")}</td><td>${esc(row.note || "â€”")}</td></tr>`).join("")
        : "";
      const actions = [];
      if (["pending", "verification", "info_required"].includes(c.status)) {
        actions.push(`<button type="button" class="btn small" data-claim-action="verification">Mark under verification</button>`);
        actions.push(`<button type="button" class="btn ghost small" data-claim-action="info_required">Request more information</button>`);
        actions.push(`<button type="button" class="btn small" data-claim-action="approved">Approve claim</button>`);
        actions.push(`<button type="button" class="btn ghost small danger-text" data-claim-action="rejected">Reject</button>`);
      } else if (c.status === "approved") {
        actions.push(`<button type="button" class="btn small" data-claim-action="returned">Mark released / returned</button>`);
        actions.push(`<button type="button" class="btn ghost small danger-text" data-claim-action="rejected">Reject</button>`);
      } else if (c.status === "rejected" || c.status === "returned") {
        actions.push(`<button type="button" class="btn ghost small" data-claim-action="pending">Reopen claim</button>`);
      }
      const found = c.found_report || {};
      const lost = c.lost_report;

      openAdminModal(`Claim #${c.id} · ${c.status_label || c.status}`, `
        <div class="admin-detail-badges">${adminBadge(c.status_label || c.status, c.status)} <span class="admin-badge neutral">Submitted ${adminWhen(c.created_at)}</span></div>
        <div class="admin-claim-grid">
          <section class="admin-claim-card">
            <h3>Claimant</h3>
            <p><strong>${esc(c.claimant.full_name)}</strong><br><span class="admin-muted">${esc(c.claimant.student_no)} · ${esc(c.claimant.program || "â€”")}</span></p>
            <p class="admin-muted">${esc(c.claimant.contact_info || "No contact information on file.")}</p>
            <h3>Claim explanation</h3>
            <p>${esc(c.explanation || "â€”")}</p>
            <h3>Identifying details</h3>
            <p>${esc(c.identifying_details || "â€”")}</p>
            ${lost ? `<h3>Linked lost report</h3><p><strong>${esc(lost.item_name)}</strong><br><span class="admin-muted">${esc(lost.ref)} · ${esc(fmtDate(lost.event_date))}</span></p>` : ""}
          </section>
          <section class="admin-claim-card">
            <h3>Found item</h3>
            ${found.photo_url ? `<img class="admin-claim-photo" src="${esc(found.photo_url)}" alt="">` : `<div class="admin-claim-photo placeholder">No photo</div>`}
            <p><strong>${esc(found.item_name || "Item")}</strong><br><span class="admin-muted">${esc(found.ref || "")} · ${esc(found.category || "")}</span></p>
            <p class="admin-muted">${esc([found.location_area, found.location_detail].filter(Boolean).join(" â€” "))}</p>
            <p class="admin-muted">Custody: ${esc(found.custody_location || "Not recorded")}</p>
            <h3>Internal notes</h3>
            <textarea id="admin-claim-internal" rows="3" placeholder="Visible to administrators only...">${esc(c.internal_notes || "")}</textarea>
          </section>
        </div>
        <div class="admin-modal-actions">${actions.join("")}<button type="button" class="btn ghost small" id="admin-claim-save-notes">Save notes</button></div>
        <label class="admin-field full"><span>Message to student (optional)</span><textarea id="admin-claim-note" rows="2" placeholder="Included in the notification sent to the student..."></textarea></label>
        <section class="admin-detail-section"><header><h3>Verification history</h3></header>
          ${historyRows ? `<div class="admin-table-wrap"><table class="admin-table compact"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Note</th></tr></thead><tbody>${historyRows}</tbody></table></div>` : `<p class="admin-muted">No history recorded yet.</p>`}
        </section>
      `, { wide: true });

      const noteField = $("#admin-claim-note");
      const internalField = $("#admin-claim-internal");
      const submit = async (status) => {
        const note = noteField ? noteField.value : "";
        const internal = internalField ? internalField.value : "";
        if ((status === "info_required" || status === "rejected") && !note.trim()) {
          showToast("Add a short message explaining what the student should do next.", "warn");
          noteField?.focus();
          return;
        }
        const ok = await adminConfirm({
          title: "Update this claim?",
          message: status === "returned" ? "The item will be marked returned and the student will be notified. This cannot be undone without reopening the claim." : "The student will be notified about this update.",
          confirmLabel: "Update claim",
          danger: status === "rejected"
        });
        if (!ok) return;
        try {
          await api.adminClaimStatus(c.id, { status, note, internal_notes: internal });
          showToast("Claim updated.", "success");
          adminData.claims = null;
          adminData.dashboard = null;
          closeAdminModal();
          renderAdmin();
        } catch (err) { showToast(err.message || "Could not update the claim.", "error"); }
      };
      $$("#admin-modal-content [data-claim-action]").forEach((btn) => btn.addEventListener("click", () => submit(btn.dataset.claimAction)));
      $("#admin-claim-save-notes")?.addEventListener("click", () => submit(c.status));
    } catch (err) {
      showToast(err.message || "Could not load the claim.", "error");
    }
  }

  // ---------- Admin: student accounts ----------
  async function renderAdminStudents() {
    const f = adminFiltersState.students;
    const data = await api.adminStudents({ status: f.status, q: f.q, sort: f.sort, page: f.page, per_page: 10 });
    adminData.students = data;
    const counts = data.counts || {};
    const students = Array.isArray(data.students) ? data.students : [];
    const rows = students.length
      ? students.map((student) => `<tr>
          <td><div class="admin-owner-cell"><strong>${esc(student.full_name)}</strong><small>${esc(student.student_no)}</small></div></td>
          <td>${esc(student.program || "â€”")}</td>
          <td>${student.report_count}</td>
          <td>${student.claim_count}</td>
          <td>${adminBadge(student.is_active ? "Active" : "Inactive", student.is_active ? "active" : "inactive")}</td>
          <td>${adminWhen(student.last_activity)}</td>
          <td class="admin-actions-cell"><button type="button" class="admin-link-btn" data-student-view="${student.id}">View</button></td>
        </tr>`).join("")
      : "";

    setPage(`
      ${adminHead(
        "Student accounts",
        "Browse student profiles, review their activity, and activate or deactivate access.",
        `<button type="button" class="btn small" id="admin-student-create">Add student</button>
         <button type="button" class="btn ghost small" data-admin-export="students">Export CSV</button>`
      )}
      <div class="admin-summary-grid">
        ${adminStatCard("Total students", counts.total || 0)}
        ${adminStatCard("Active", counts.active || 0, "ok")}
        ${adminStatCard("Inactive", counts.inactive || 0, "danger")}
        ${adminStatCard("Shown", data.total || 0, "info")}
      </div>
      <div class="admin-toolbar">
        <div class="admin-field grow"><label for="admin-student-q">Search</label><input id="admin-student-q" type="search" value="${esc(f.q)}" placeholder="Name, student number, program..." autocomplete="off"></div>
        <div class="admin-field"><label for="admin-student-status">Status</label><select id="admin-student-status"><option value="all"${f.status === "all" ? " selected" : ""}>All accounts</option><option value="active"${f.status === "active" ? " selected" : ""}>Active</option><option value="inactive"${f.status === "inactive" ? " selected" : ""}>Inactive</option></select></div>
        <div class="admin-field"><label for="admin-student-sort">Sort</label><select id="admin-student-sort"><option value="newest"${f.sort === "newest" ? " selected" : ""}>Newest first</option><option value="name"${f.sort === "name" ? " selected" : ""}>Name Aâ€“Z</option><option value="activity"${f.sort === "activity" ? " selected" : ""}>Recent activity</option><option value="oldest"${f.sort === "oldest" ? " selected" : ""}>Oldest first</option></select></div>
      </div>
      ${adminTable(["Student", "Program", "Reports", "Claims", "Status", "Last activity", "Actions"], rows, "No student accounts", "Try a different search or status filter.")}
      ${adminPager("students", data)}
    `, { focus: false });

    bindAdminSearch("students", "admin-student-q");
    bindAdminFilter("students", "admin-student-status", "status");
    bindAdminFilter("students", "admin-student-sort", "sort");
    bindAdminPager("students");
    $$("#view [data-admin-export]").forEach((btn) => btn.addEventListener("click", () => downloadAdminCsv(btn.dataset.adminExport)));
    $("#admin-student-create")?.addEventListener("click", openAdminStudentCreate);
    $$("#view [data-student-view]").forEach((btn) => btn.addEventListener("click", () => openAdminStudentDetail(btn.dataset.studentView)));
  }

  async function openAdminStudentDetail(studentId) {
    try {
      const data = await api.adminStudent(studentId);
      const s = data.student;
      const reports = Array.isArray(s.reports) ? s.reports : [];
      const claims = Array.isArray(s.claims) ? s.claims : [];
      const reportRows = reports.length
        ? reports.slice(0, 8).map((r) => `<tr><td>${esc(r.item_name)}<br><small class="admin-muted">${esc(r.ref)}</small></td><td>${esc(r.kind)}</td><td>${adminBadge(r.admin_status_label || r.admin_status, r.admin_status)}</td><td>${adminWhen(r.created_at)}</td></tr>`).join("")
        : "";
      const claimRows = claims.length
        ? claims.slice(0, 8).map((c) => `<tr><td>${esc(c.found_report.item_name)}<br><small class="admin-muted">${esc(c.found_report.ref)}</small></td><td>${adminBadge(c.status_label || c.status, c.status)}</td><td>${adminWhen(c.created_at)}</td></tr>`).join("")
        : "";
      const avatar = s.avatar_url ? `<img class="admin-student-avatar" src="${esc(s.avatar_url)}" alt="">` : `<span class="admin-student-avatar placeholder">${esc(userInitials(s.full_name))}</span>`;

      openAdminModal(`Student account · ${s.student_no}`, `
        <div class="admin-student-head">${avatar}<div><h3>${esc(s.full_name)}</h3><p class="admin-muted">${esc(s.program || "No program recorded")} · Joined ${adminWhen(s.created_at)}</p>${adminBadge(s.is_active ? "Active account" : "Inactive account", s.is_active ? "active" : "inactive")}</div></div>
        <div class="admin-summary-grid compact">
          ${adminStatCard("Reports", s.report_count)}
          ${adminStatCard("Open reports", s.open_report_count, "warn")}
          ${adminStatCard("Claims", s.claim_count)}
          ${adminStatCard("Active claims", s.active_claim_count, "info")}
        </div>
        <form id="admin-student-form" class="admin-form-grid">
          <label class="admin-field"><span>Full name</span><input name="full_name" value="${esc(s.full_name)}" required></label>
          <label class="admin-field"><span>Program</span><input name="program" value="${esc(s.program || "")}"></label>
          <label class="admin-field full"><span>Contact information</span><input name="contact_info" value="${esc(s.contact_info || "")}"></label>
          <div class="admin-form-actions"><button type="submit" class="btn small">Save profile</button>
          <button type="button" class="btn ghost small" id="admin-student-toggle">${s.is_active ? "Deactivate account" : "Activate account"}</button></div>
        </form>
        <div class="admin-reset-row"><label class="admin-field grow"><span>Reset password</span><input id="admin-student-password" type="password" minlength="6" placeholder="New password (minimum 6 characters)"></label><button type="button" class="btn ghost small" id="admin-student-reset">Reset password</button></div>
        <section class="admin-detail-section"><header><h3>Recent reports</h3></header>${reportRows ? `<div class="admin-table-wrap"><table class="admin-table compact"><thead><tr><th>Item</th><th>Type</th><th>Status</th><th>Submitted</th></tr></thead><tbody>${reportRows}</tbody></table></div>` : `<p class="admin-muted">No reports submitted.</p>`}</section>
        <section class="admin-detail-section"><header><h3>Recent claims</h3></header>${claimRows ? `<div class="admin-table-wrap"><table class="admin-table compact"><thead><tr><th>Found item</th><th>Status</th><th>Submitted</th></tr></thead><tbody>${claimRows}</tbody></table></div>` : `<p class="admin-muted">No claims submitted.</p>`}</section>
      `, { wide: true });

      $("#admin-student-form")?.addEventListener("submit", async (event) => {
        event.preventDefault();
        const values = Object.fromEntries(new FormData(event.currentTarget).entries());
        try {
          await api.adminStudentUpdate(s.id, values);
          showToast("Student profile updated.", "success");
          adminData.students = null;
          closeAdminModal();
          renderAdmin();
        } catch (err) { showToast(err.message || "Could not update the student.", "error"); }
      });
      $("#admin-student-toggle")?.addEventListener("click", async () => {
        const ok = await adminConfirm({
          title: s.is_active ? "Deactivate this account?" : "Activate this account?",
          message: s.is_active ? "The student will be signed out and will not be able to sign in until reactivated." : "The student will be able to sign in and use the portal again.",
          confirmLabel: s.is_active ? "Deactivate" : "Activate",
          danger: s.is_active
        });
        if (!ok) return;
        try {
          await api.adminStudentUpdate(s.id, { is_active: !s.is_active });
          showToast(s.is_active ? "Account deactivated." : "Account activated.", "success");
          adminData.students = null;
          closeAdminModal();
          renderAdmin();
        } catch (err) { showToast(err.message || "Could not update the account.", "error"); }
      });
      $("#admin-student-reset")?.addEventListener("click", async () => {
        const input = $("#admin-student-password");
        const password = input ? input.value : "";
        if (password.length < 6) { showToast("Enter a password with at least 6 characters.", "warn"); input?.focus(); return; }
        const ok = await adminConfirm({ title: "Reset this password?", message: "The student will be notified and must use the new password at their next sign-in.", confirmLabel: "Reset password", danger: true });
        if (!ok) return;
        try {
          await api.adminStudentReset(s.id, password);
          showToast("Password reset.", "success");
          if (input) input.value = "";
        } catch (err) { showToast(err.message || "Could not reset the password.", "error"); }
      });
    } catch (err) {
      showToast(err.message || "Could not load the student account.", "error");
    }
  }

  function openAdminStudentCreate() {
    openAdminModal("Add student account", `
      <form id="admin-student-create-form" class="admin-form-grid">
        <label class="admin-field"><span>Student number</span><input name="student_no" placeholder="2024-00123" required></label>
        <label class="admin-field"><span>Full name</span><input name="full_name" required></label>
        <label class="admin-field"><span>Program</span><input name="program"></label>
        <label class="admin-field"><span>Contact information</span><input name="contact_info"></label>
        <label class="admin-field"><span>Temporary password</span><input name="password" type="password" minlength="6" required></label>
        <div class="admin-form-actions"><button type="submit" class="btn small">Create account</button></div>
      </form>
    `);
    $("#admin-student-create-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const payload = Object.fromEntries(new FormData(event.currentTarget).entries());
      try {
        await api.adminStudentCreate(payload);
        showToast("Student account created.", "success");
        adminData.students = null;
        closeAdminModal();
        renderAdmin();
      } catch (err) {
        const field = err.data && err.data.fields ? Object.values(err.data.fields)[0] : "";
        showToast(field || err.message || "Could not create the account.", "error");
      }
    });
  }

  // ---------- Admin: notifications ----------
  async function renderAdminNotifications() {
    let data;
    let students = [];
    try {
      const results = await Promise.all([
        api.adminNotifications({ per_page: 30 }),
        api.adminStudents({ status: "active", per_page: 100, sort: "name" })
      ]);
      data = results[0];
      students = results[1].students || [];
    } catch (err) {
      data = await api.adminNotifications({ per_page: 30 });
    }
    adminData.notifications = data;
    updateAdminBadges({ notifications: data.unread || 0 });
    const notifications = Array.isArray(data.notifications) ? data.notifications : [];
    const announcements = Array.isArray(data.announcements) ? data.announcements : [];

    const inboxRows = notifications.length
      ? notifications.map((n) => `<li class="admin-inbox-item${n.is_read ? "" : " unread"}">
          <div><strong>${esc(n.title || "Notification")}</strong><p>${esc(n.message || "")}</p><small>${adminWhen(n.created_at)}</small></div>
          ${n.is_read ? "" : `<button type="button" class="admin-link-btn" data-notif-read="${n.id}">Mark read</button>`}
        </li>`).join("")
      : `<li class="admin-activity-empty">No admin notifications yet.</li>`;

    const annRows = announcements.length
      ? announcements.map((a) => `<tr><td>${esc(a.title)}</td><td class="admin-reason-cell">${esc((a.message || "").slice(0, 140))}${(a.message || "").length > 140 ? "..." : ""}</td><td>${a.recipient_count}</td><td>${esc(a.admin_name || "Admin")}</td><td>${adminWhen(a.created_at)}</td></tr>`).join("")
      : "";

    setPage(`
      ${adminHead(
        "Notifications & announcements",
        "Send an announcement to students and review notifications generated for the office.",
        `<button type="button" class="btn ghost small" id="admin-notif-readall">Mark all read</button>`
      )}
      <div class="admin-notifications-grid">
        <section class="admin-card">
          <header class="admin-card-head"><div><h2>Send an announcement</h2><p>Delivered to the student notification inbox.</p></div></header>
          <form id="admin-announce-form" class="admin-form">
            <label class="admin-field"><span>Title</span><input name="title" maxlength="160" required placeholder="e.g. New claim verification schedule"></label>
            <label class="admin-field"><span>Message</span><textarea name="message" rows="4" maxlength="2000" required placeholder="Write the announcement students should receive..."></textarea></label>
            <label class="admin-field"><span>Audience</span><select name="audience" id="admin-announce-audience"><option value="all">All active students</option><option value="student">One specific student</option></select></label>
            <label class="admin-field" id="admin-announce-student-wrap" hidden><span>Student</span><select name="user_id">${students.map((s) => `<option value="${s.id}">${esc(s.full_name)} (${esc(s.student_no)})</option>`).join("")}</select></label>
            <div class="admin-form-actions"><button type="submit" class="btn">Send announcement</button></div>
          </form>
        </section>
        <section class="admin-card">
          <header class="admin-card-head"><div><h2>Admin inbox</h2><p>${data.unread || 0} unread notification${Number(data.unread) === 1 ? "" : "s"}.</p></div></header>
          <ul class="admin-inbox-list">${inboxRows}</ul>
        </section>
      </div>
      <section class="admin-card">
        <header class="admin-card-head"><div><h2>Announcement history</h2><p>Announcements recently sent by the office.</p></div></header>
        ${adminTable(["Title", "Message", "Recipients", "Sent by", "Sent"], annRows, "No announcements sent", "Use the form above to send the first announcement.")}
      </section>
    `, { focus: false });

    const audience = $("#admin-announce-audience");
    audience?.addEventListener("change", () => {
      const wrap = $("#admin-announce-student-wrap");
      if (wrap) wrap.hidden = audience.value !== "student";
    });
    $("#admin-announce-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const payload = Object.fromEntries(new FormData(form).entries());
      const btn = $("button[type=submit]", form);
      if (btn) { btn.disabled = true; btn.textContent = "Sending..."; }
      try {
        const result = await api.adminAnnounce(payload);
        showToast(`Announcement sent to ${result.recipient_count} student${result.recipient_count === 1 ? "" : "s"}.`, "success");
        adminData.notifications = null;
        form.reset();
        renderAdmin();
      } catch (err) {
        const field = err.data && err.data.fields ? Object.values(err.data.fields)[0] : "";
        showToast(field || err.message || "Could not send the announcement.", "error");
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = "Send announcement"; }
      }
    });
    $("#admin-notif-readall")?.addEventListener("click", async () => {
      try {
        await api.notificationReadAll();
        adminData.notifications = null;
        refreshNotifications({ silent: true }).catch(() => {});
        renderAdmin();
        showToast("All notifications marked as read.", "success");
      } catch (err) { showToast(err.message || "Could not mark notifications as read.", "error"); }
    });
    $$("#view [data-notif-read]").forEach((btn) => btn.addEventListener("click", async () => {
      try {
        await api.notificationRead(btn.dataset.notifRead);
        adminData.notifications = null;
        refreshNotifications({ silent: true }).catch(() => {});
        renderAdmin();
      } catch (err) { showToast(err.message || "Could not mark the notification as read.", "error"); }
    }));
  }

  // ---------- Admin: reports & analytics ----------
  async function renderAdminAnalytics() {
    const f = adminFiltersState.analytics;
    const data = await api.adminAnalytics({ period: f.period, from: f.from, to: f.to });
    adminData.analytics = data;
    const s = data.stats || {};
    const monthly = Array.isArray(data.monthly_activity) ? data.monthly_activity : [];
    const lostCategories = Array.isArray(data.lost_categories) ? data.lost_categories : [];
    const foundCategories = Array.isArray(data.found_categories) ? data.found_categories : [];
    const claimStatuses = Array.isArray(data.claim_statuses) ? data.claim_statuses : [];
    const claimTotal = claimStatuses.reduce((sum, row) => sum + Number(row.total || 0), 0);
    const fromDate = f.from || data.from || "";
    const toDate = f.to || data.to || "";
    const rangeInvalid = !!(fromDate && toDate && fromDate > toDate);

    const categoryRows = (rows) => rows.length
      ? rows.map((row) => adminProgress(row.category, row.total, Math.max(1, ...rows.map((item) => Number(item.total || 0))))).join("")
      : `<p class="admin-muted">No category data in this period.</p>`;

    setPage(`
      ${adminHead(
        "Reports & analytics",
        "Analyze report volume, claim decisions, and recovery performance for a selected period.",
        `<button type="button" class="btn ghost small" data-admin-export="reports">Reports CSV</button>
         <button type="button" class="btn ghost small" data-admin-export="claims">Claims CSV</button>
         <button type="button" class="btn ghost small" data-admin-export="matches">Matches CSV</button>`
      )}
      <div class="admin-toolbar admin-analytics-toolbar">
        <div class="admin-field"><label for="admin-analytics-period">Period</label><select id="admin-analytics-period">
          <option value="today"${f.period === "today" ? " selected" : ""}>Today</option>
          <option value="week"${f.period === "week" ? " selected" : ""}>Last 7 days</option>
          <option value="month"${f.period === "month" ? " selected" : ""}>This month</option>
          <option value="year"${f.period === "year" ? " selected" : ""}>This year</option>
          <option value="custom"${f.period === "custom" ? " selected" : ""}>Custom range</option>
        </select></div>
        <div class="admin-field"><label for="admin-analytics-from">From</label><input id="admin-analytics-from" type="date" value="${esc(f.from)}" max="${esc(toDate || "")}"></div>
        <div class="admin-field"><label for="admin-analytics-to">To</label><input id="admin-analytics-to" type="date" value="${esc(f.to)}" min="${esc(fromDate || "")}"></div>
        <div class="admin-toolbar-actions admin-analytics-actions">
          <button type="button" class="btn small" id="admin-analytics-apply">Apply range</button>
          <button type="button" class="btn ghost small" id="admin-analytics-clear">Reset</button>
        </div>
      </div>
      ${rangeInvalid ? `<p class="admin-inline-error" role="status">The start date must be before or the same as the end date.</p>` : ""}
      <p class="admin-period-note">Showing <strong>${esc(data.from)}</strong> to <strong>${esc(data.to)}</strong>${f.period === "custom" ? ' <span class="admin-period-pill">Custom range</span>' : ""}</p>
      <div class="admin-stat-grid">
        ${adminStatCard("Lost reports", s.total_lost || 0, "lost")}
        ${adminStatCard("Found reports", s.total_found || 0, "found")}
        ${adminStatCard("Returned items", s.returned_items || 0, "ok")}
        ${adminStatCard("Recovered lost items", s.recovered_lost || 0, "ok")}
        ${adminStatCard("Unclaimed found items", s.unclaimed_items || 0, "warn")}
        ${adminStatCard("Total claims", s.total_claims || 0)}
        ${adminStatCard("Claim approval rate", `${s.claim_approval_rate || 0}%`, "ok")}
        ${adminStatCard("Recovery rate", `${s.recovery_rate || 0}%`, "ok")}
      </div>
      <section class="admin-card"><header class="admin-card-head"><div><h2>Monthly report volume</h2><p>Lost vs. found reports in the selected period.</p></div></header>
        ${adminBarChart(monthly, ["lost", "found"], ["Lost", "Found"])}
      </section>
      <div class="admin-dashboard-grid">
        <section class="admin-card"><header class="admin-card-head"><div><h2>Lost items by category</h2></div></header><div class="admin-progress-list">${categoryRows(lostCategories)}</div></section>
        <section class="admin-card"><header class="admin-card-head"><div><h2>Found items by category</h2></div></header><div class="admin-progress-list">${categoryRows(foundCategories)}</div></section>
      </div>
      <section class="admin-card"><header class="admin-card-head"><div><h2>Claim decisions</h2><p>Distribution of claims submitted in this period.</p></div></header>
        <div class="admin-progress-list">${claimStatuses.length ? claimStatuses.map((row) => adminProgress(CLAIM_LABELS[row.status] || row.status, row.total, Math.max(1, claimTotal))).join("") : `<p class="admin-muted">No claims in this period.</p>`}</div>
      </section>
    `, { focus: false });

    bindAdminFilter("analytics", "admin-analytics-period", "period");
    const fromEl = $("#admin-analytics-from");
    const toEl = $("#admin-analytics-to");
    const syncRangeState = () => {
      adminFiltersState.analytics.from = fromEl ? fromEl.value : "";
      adminFiltersState.analytics.to = toEl ? toEl.value : "";
      adminFiltersState.analytics.period = "custom";
    };
    fromEl?.addEventListener("change", () => {
      syncRangeState();
      if (toEl) toEl.min = fromEl.value || "";
    });
    toEl?.addEventListener("change", () => {
      syncRangeState();
      if (fromEl) fromEl.max = toEl.value || "";
    });
    $("#admin-analytics-apply")?.addEventListener("click", () => {
      const from = fromEl ? fromEl.value : "";
      const to = toEl ? toEl.value : "";
      if (!from || !to) { showToast("Select both From and To dates to apply a custom range.", "warn"); return; }
      if (from > to) { showToast("The start date must be before or the same as the end date.", "warn"); return; }
      adminFiltersState.analytics.from = from;
      adminFiltersState.analytics.to = to;
      adminFiltersState.analytics.period = "custom";
      renderAdmin();
    });
    $("#admin-analytics-clear")?.addEventListener("click", () => {
      adminFiltersState.analytics = { period: "month", from: "", to: "" };
      renderAdmin();
    });
    $$("#view [data-admin-export]").forEach((btn) => btn.addEventListener("click", () => downloadAdminCsv(btn.dataset.adminExport)));
  }

  // ---------- Admin: settings ----------
  async function renderAdminSettings() {
    const data = await api.adminSettings();
    adminData.settings = data;
    adminData.lookups = { categories: data.categories || [], locations: data.locations || [] };
    const profile = data.profile || {};
    const settings = data.settings || {};
    const categories = data.categories || [];
    const locations = data.locations || [];
    const audit = data.audit_logs || [];

    const lookupSection = (type, title, description, rows) => `<section class="admin-card admin-settings-lookup">
      <header class="admin-card-head"><div><h2>${esc(title)}</h2><p>${esc(description)}</p></div></header>
      <form class="admin-lookup-add" data-lookup-add="${type}">
        <input name="name" placeholder="Add a new ${type === "categories" ? "category" : "location"}..." maxlength="100" required>
        <button type="submit" class="btn small">Add</button>
      </form>
      <div class="admin-lookup-list">${rows.length ? rows.map((row) => `<div class="admin-lookup-row" data-lookup-row>
        <input class="admin-lookup-input" value="${esc(row.name)}" data-lookup-name aria-label="${esc(title)} name">
        <div class="admin-lookup-meta">
          <span class="admin-badge neutral">${row.usage_count} report${Number(row.usage_count) === 1 ? "" : "s"}</span>
          ${adminBadge(row.is_active ? "Active" : "Inactive", row.is_active ? "active" : "inactive")}
        </div>
        <div class="admin-lookup-actions">
          <button type="button" class="btn ghost small" data-lookup-action="rename" data-type="${type}" data-id="${row.id}">Save</button>
          <button type="button" class="btn ghost small" data-lookup-action="toggle" data-type="${type}" data-id="${row.id}">${row.is_active ? "Deactivate" : "Activate"}</button>
          <button type="button" class="btn ghost small danger-text" data-lookup-action="delete" data-type="${type}" data-id="${row.id}">Delete</button>
        </div>
      </div>`).join("") : `<p class="admin-muted">No entries yet.</p>`}</div>
    </section>`;

    const auditRows = audit.length
      ? audit.map((row) => `<tr><td>${adminWhen(row.created_at)}</td><td>${esc(row.admin_name || "")}</td><td>${esc(row.action || "")}</td><td>${esc(row.description || "")}</td></tr>`).join("")
      : "";

    setPage(`
      ${adminHead("Settings", "Manage your administrator profile, system defaults, categories, and locations.")}
      <div class="admin-settings-grid admin-settings-account-grid">
        <section class="admin-card">
          <header class="admin-card-head"><div><h2>Administrator profile</h2><p>Shown in the portal header and audit logs.</p></div></header>
          <div class="admin-profile-row">
            ${profile.avatar_url ? `<img class="admin-student-avatar" src="${esc(profile.avatar_url)}" alt="">` : `<span class="admin-student-avatar placeholder">${esc(userInitials(profile.full_name || "Admin"))}</span>`}
            <form id="admin-avatar-form" class="admin-inline-form"><label class="admin-file-btn">Change photo<input type="file" name="avatar" accept="image/jpeg,image/png,image/webp"></label><button type="submit" class="btn ghost small">Upload</button></form>
          </div>
          <form id="admin-profile-form" class="admin-form-grid">
            <label class="admin-field"><span>Full name</span><input name="full_name" value="${esc(profile.full_name || "")}" required></label>
            <label class="admin-field"><span>Role</span><input value="${esc(profile.role === "admin" ? "Administrator" : profile.role || "")}" disabled></label>
            <label class="admin-field"><span>Program / office</span><input name="program" value="${esc(profile.program || "")}"></label>
            <label class="admin-field"><span>Contact information</span><input name="contact_info" value="${esc(profile.contact_info || "")}"></label>
            <div class="admin-form-actions"><button type="submit" class="btn small">Save profile</button></div>
          </form>
        </section>
        <section class="admin-card">
          <header class="admin-card-head"><div><h2>Change password</h2><p>Use at least 8 characters.</p></div></header>
          <form id="admin-password-form" class="admin-form">
            <label class="admin-field"><span>Current password</span><input name="current_password" type="password" required></label>
            <label class="admin-field"><span>New password</span><input name="new_password" type="password" minlength="8" required></label>
            <label class="admin-field"><span>Confirm new password</span><input name="confirm_password" type="password" minlength="8" required></label>
            <div class="admin-form-actions"><button type="submit" class="btn small">Update password</button></div>
          </form>
        </section>
      </div>
      <section class="admin-card admin-settings-system">
        <header class="admin-card-head"><div><h2>System settings</h2><p>Basic information and safeguards used across the portal.</p></div></header>
        <form id="admin-system-form" class="admin-form-grid">
          <label class="admin-field"><span>Website name</span><input name="website_name" value="${esc(settings.website_name || "")}" required></label>
          <label class="admin-field" hidden><span>Website logo URL</span><input name="website_logo" value="${esc(settings.website_logo || "")}" placeholder="Optional image URL"></label>
          <label class="admin-field"><span>Contact information</span><input name="contact_information" value="${esc(settings.contact_information || "")}" placeholder="Office hours, email, phone..."></label>
          <label class="admin-field full"><span>Report guidelines</span><textarea name="report_guidelines" rows="4">${esc(settings.report_guidelines || "")}</textarea></label>
          <label class="admin-field"><span>Maximum upload (MB)</span><input name="max_upload_mb" type="number" min="1" max="10" value="${esc(settings.max_upload_mb || "3")}"></label>
          <label class="admin-field"><span>Retention period (days)</span><input name="retention_days" type="number" min="1" max="3650" value="${esc(settings.retention_days || "180")}"></label>
          <label class="admin-check"><input type="checkbox" name="notify_matches" value="1"${String(settings.notify_matches) === "1" ? " checked" : ""}><span>Notify students about potential matches by default</span></label>
          <label class="admin-check"><input type="checkbox" name="notify_updates" value="1"${String(settings.notify_updates) === "1" ? " checked" : ""}><span>Notify students about report status updates by default</span></label>
          <div class="admin-form-actions"><button type="submit" class="btn">Save system settings</button></div>
        </form>
      </section>
      <div class="admin-settings-grid admin-settings-lookup-grid">
        ${lookupSection("categories", "Categories", "Categories shown in report forms and filters.", categories)}
        ${lookupSection("locations", "Locations", "Campus locations shown in report forms and filters.", locations)}
      </div>
      <section class="admin-card admin-settings-audit">
        <header class="admin-card-head"><div><h2>Recent audit log</h2><p>Administrator actions recorded by the server.</p></div></header>
        ${adminTable(["Time", "Administrator", "Action", "Description"], auditRows, "No audit entries yet", "Actions such as moderation and settings changes will appear here.")}
      </section>
    `, { focus: false });

    $("#admin-profile-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const payload = Object.fromEntries(new FormData(event.currentTarget).entries());
      try {
        const result = await api.updateProfile(payload);
        currentUser = result.user;
        renderUserChrome(currentUser);
        showToast("Profile updated.", "success");
        adminData.settings = null;
        renderAdmin();
      } catch (err) { showToast(err.message || "Could not update the profile.", "error"); }
    });
    $("#admin-avatar-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const file = form.querySelector("input[type=file]")?.files?.[0];
      if (!file) { showToast("Choose an image first.", "warn"); return; }
      const fd = new FormData();
      fd.append("avatar", file);
      try {
        const result = await api.uploadAvatar(fd);
        currentUser = result.user;
        renderUserChrome(currentUser);
        showToast("Profile photo updated.", "success");
        adminData.settings = null;
        renderAdmin();
      } catch (err) { showToast(err.message || "Could not upload the photo.", "error"); }
    });
    $("#admin-password-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = Object.fromEntries(new FormData(form).entries());
      if (values.new_password !== values.confirm_password) { showToast("The new passwords do not match.", "warn"); return; }
      try {
        await api.changePassword({ current_password: values.current_password, new_password: values.new_password });
        form.reset();
        showToast("Password updated.", "success");
      } catch (err) { showToast(err.message || "Could not update the password.", "error"); }
    });
    $("#admin-system-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const submitButton = form.querySelector('button[type="submit"]');
      if (submitButton?.disabled) return;
      const payload = Object.fromEntries(new FormData(form).entries());
      payload.notify_matches = form.querySelector("[name=notify_matches]")?.checked ? "1" : "0";
      payload.notify_updates = form.querySelector("[name=notify_updates]")?.checked ? "1" : "0";
      if (submitButton) {
        submitButton.disabled = true;
        submitButton.setAttribute("aria-busy", "true");
        submitButton.textContent = "Saving...";
      }
      try {
        await api.adminSaveSettings(payload);
        showToast("System settings saved.", "success");
        adminData.settings = null;
        renderAdmin();
      } catch (err) {
        const field = err.data && err.data.fields ? Object.values(err.data.fields)[0] : "";
        showToast(field || err.message || "Could not save the settings.", "error");
      } finally {
        if (submitButton) {
          submitButton.disabled = false;
          submitButton.removeAttribute("aria-busy");
          submitButton.textContent = "Save system settings";
        }
      }
    });
    $$("#view [data-lookup-add]").forEach((form) => {
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const submitButton = form.querySelector('button[type="submit"]');
        if (submitButton?.disabled) return;
        const type = form.dataset.lookupAdd;
        const name = form.querySelector("input[name=name]")?.value || "";
        if (submitButton) {
          submitButton.disabled = true;
          submitButton.setAttribute("aria-busy", "true");
          submitButton.textContent = "Adding...";
        }
        try {
          await api.adminLookupAction({ type, action: "add", name });
          showToast("Added successfully.", "success");
          adminData.settings = null;
          renderAdmin();
        } catch (err) { showToast(err.message || "Could not add the entry.", "error"); }
        finally {
          if (submitButton) {
            submitButton.disabled = false;
            submitButton.removeAttribute("aria-busy");
            submitButton.textContent = "Add";
          }
        }
      });
    });
    $$("#view [data-lookup-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const action = btn.dataset.lookupAction;
        const type = btn.dataset.type;
        const id = btn.dataset.id;
        const row = btn.closest("[data-lookup-row]");
        const name = row?.querySelector("[data-lookup-name]")?.value || "";
        if (action === "delete") {
          const ok = await adminConfirm({ title: "Delete this entry?", message: "Entries used by existing reports cannot be deleted; deactivate them instead.", confirmLabel: "Delete", danger: true });
          if (!ok) return;
        }
        const rowButtons = row ? Array.from(row.querySelectorAll("button[data-lookup-action]")) : [btn];
        rowButtons.forEach((button) => {
          button.disabled = true;
          button.setAttribute("aria-busy", "true");
        });
        try {
          await api.adminLookupAction({ type, action, id: Number(id), name });
          showToast("List updated.", "success");
          adminData.settings = null;
          adminData.lookups = null;
          renderAdmin();
        } catch (err) { showToast(err.message || "Could not update the list.", "error"); }
        finally {
          rowButtons.forEach((button) => {
            button.disabled = false;
            button.removeAttribute("aria-busy");
          });
        }
      });
    });
  }



  // ---------- Public Homepage (DB-backed browse) ----------
  // Sample showcase records used by the public carousel and the student browse
  // experience. They are not written to the database and are never editable.
  const DEMO_ITEM_SEEDS = [
    {
      kind: "found",
      item_name: "iPhone 11",
      category: "Phones & Gadgets",
      brand: "Apple",
      color: "Black",
      location_area: "Library",
      location_detail: "2nd floor reading area",
      event_date: "2026-12-05",
      description: "Black iPhone 11 with a clear case and a cracked corner protector."
    },
    {
      kind: "lost",
      item_name: "iPhone 11",
      category: "Phones & Gadgets",
      brand: "Apple",
      color: "Space Gray",
      location_area: "Cafeteria",
      location_detail: "Table near the west entrance",
      event_date: "2026-12-04",
      description: "Space-gray iPhone with a clear case and a cracked corner protector. Last seen while having lunch near the west entrance."
    },
    {
      kind: "found",
      item_name: "Vivo Phone Y20",
      category: "Phones & Gadgets",
      brand: "Vivo",
      color: "Black",
      location_area: "Main Gate / Security",
      location_detail: "Guard house",
      event_date: "2026-12-03",
      description: "Black Vivo Phone Y20 found near the main gate. Please bring another valid ID to claim it at the security office."
    },
    {
      kind: "found",
      item_name: "Bag with Laptop",
      category: "Bags & Backpacks",
      brand: "Dell",
      color: "Gray",
      location_area: "Gym / Sports Area",
      location_detail: "Bleachers",
      event_date: "2026-12-02",
      description: "Insulated gray laptop bag found after the afternoon PE class."
    },
    {
      kind: "lost",
      item_name: "Beige Canvas Backpack with Books",
      category: "Bags & Backpacks",
      brand: "",
      color: "Beige",
      location_area: "Lobby / Reception",
      location_detail: "Near the front desk",
      event_date: "2026-12-01",
      description: "Beige canvas backpack containing textbooks and a student ID. Please turn it in at the front desk if found."
    },
    {
      kind: "found",
      item_name: "Brown Leather Wallet",
      category: "Wallets & IDs",
      brand: "",
      color: "Brown",
      location_area: "Lobby / Reception",
      location_detail: "Near the front desk",
      event_date: "2026-11-30",
      description: "Brown leather wallet containing a student ID, a transport card, and a small photo. Please turn it in at the front desk if found."
    },
    {
      kind: "lost",
      status: "matched",
      item_name: "Wallet with ID and Cash",
      category: "Wallets & IDs",
      brand: "",
      color: "Brown",
      location_area: "Parking Area",
      location_detail: "Bicycle rack",
      event_date: "2026-11-29",
      description: "Brown wallet containing a student ID and cash. Dropped near the bicycle racks."
    },
    {
      kind: "found",
      item_name: "Silver Glasses",
      category: "Clothing & Accessories",
      brand: "",
      color: "Silver",
      location_area: "Laboratory",
      location_detail: "Chemistry lab bench",
      event_date: "2026-11-28",
      description: "Silver-framed glasses inside a black case. Found on a lab bench after the afternoon chemistry class."
    },
    {
      kind: "lost",
      item_name: "Glasses with Case",
      category: "Clothing & Accessories",
      brand: "Ray-Ban",
      color: "Black",
      location_area: "Classroom Building",
      location_detail: "Room 118",
      event_date: "2026-11-27",
      description: "Black Ray-Ban sunglasses with a black case. Last seen in Room 118 after the morning lecture."
    },
    {
      kind: "found",
      status: "matched",
      item_name: "Wallet, Keys, Cellphone",
      category: "Wallets & IDs",
      brand: "Apple",
      color: "Black",
      location_area: "Hallway / Corridor",
      location_detail: "2nd floor hallway",
      event_date: "2026-11-26",
      description: "Wallet, keys, and an Apple iPhone found in the second-floor classrooms."
    }
  ];

  const DEMO_REPORTS = DEMO_ITEM_SEEDS.map((seed, index) => {
    const photoFile = index === 7 ? "demopic8.webp" : `demopic${index + 1}.jpg`;
    const report = normalizeReport({
      id: `demo-${index + 1}`,
      ref: `DEMO-${String(index + 1).padStart(3, "0")}`,
      user_id: 0,
      kind: seed.kind,
      status: seed.status || "open",
      item_name: seed.item_name,
      category: seed.category,
      brand: seed.brand,
      color: seed.color,
      location_area: seed.location_area,
      location_detail: seed.location_detail,
      event_date: seed.event_date,
      description: seed.description,
      unique_mark: "",
      photo_url: `static/images/demo/${photoFile}`,
      created_at: `${seed.event_date} 09:00:00`,
      updated_at: `${seed.event_date} 09:00:00`,
      status_updated_at: `${seed.event_date} 09:00:00`
    });
    report.demo = true;
    report.owner_name = "Demo showcase";
    report.owner_student_no = "";
    return report;
  });

  const HOMEPAGE_CATEGORY_MAP = {
    electronics: ["Phones & Gadgets", "Electronics"],
    "bags-wallets": ["Bags & Backpacks", "Wallets & IDs", "Bags and Wallets", "Wallets and IDs"],
    "documents-ids": ["Documents", "IDs", "Documents and IDs", "Wallets & IDs"],
    clothing: ["Clothing & Accessories", "Clothing"],
    accessories: ["Clothing & Accessories", "Accessories", "Keys"],
    "school-supplies": ["Books & School Supplies", "Books and school supplies", "School Supplies"],
    other: ["Other", "Water Bottles & Lunch Boxes"]
  };
  const HOMEPAGE_LOCATION_MAP = {
    "campus-buildings": ["Main Gate / Security", "Campus Buildings", "Building", "Hallway / Corridor"],
    classrooms: ["Classroom Building", "Classrooms", "Laboratory"],
    library: ["Library"],
    cafeteria: ["Cafeteria"],
    gymnasium: ["Gym / Sports Area", "Gymnasium"],
    parking: ["Parking Area"],
    "other-campus": ["Other (specify)", "Restroom", "Lobby / Reception", "Other Campus Areas", "Other"]
  };
  function normalizeValue(v) { return String(v || "").toLowerCase().trim(); }
  function matchesHomepageCategory(report, filter) {
    if (!filter || filter === "all") return true;
    const cat = normalizeValue(report.category);
    const allowed = HOMEPAGE_CATEGORY_MAP[filter] || [];
    return allowed.some((a) => { const n = normalizeValue(a); return cat === n || cat.includes(n) || n.includes(cat); });
  }
  function matchesHomepageLocation(report, filter) {
    if (!filter || filter === "all") return true;
    const loc = normalizeValue(report.location);
    const detail = normalizeValue(report.locationDetail);
    const hay = (loc + " " + detail).trim();
    const allowed = HOMEPAGE_LOCATION_MAP[filter] || [];
    return allowed.some((a) => { const n = normalizeValue(a); return hay === n || hay.includes(n) || n.includes(hay) || loc === n || detail.includes(n); });
  }
  function getHomepageFilters() {
    return {
      status: ($("#search-status")?.value) || "all",
      category: ($("#search-category")?.value) || "all",
      location: ($("#search-location")?.value) || "all"
    };
  }
  function setHomepageFilters({ status, category, location } = {}) {
    if (status && $("#search-status")) $("#search-status").value = status;
    if (category && $("#search-category")) $("#search-category").value = category;
    if (location && $("#search-location")) $("#search-location").value = location;
  }
  function formatReportLocation(report) {
    const loc = report.location || "";
    const detail = report.locationDetail || "";
    if (loc && detail && normalizeValue(loc) !== normalizeValue(detail) && normalizeValue(loc) !== "other (specify)") return `${loc} - ${detail}`;
    return detail || loc || "Location not specified";
  }
  function statusBadgeClass(status) {
    const s = normalizeValue(status);
    if (s === "resolved" || s === "returned" || s === "claimed" || s === "recovered" || s === "closed") return "returned";
    if (s === "matched" || s === "pending") return "matched";
    return "open";
  }
  function statusLabelText(status) {
    const s = normalizeValue(status);
    if (s === "resolved" || s === "recovered") return "Recovered";
    if (s === "returned") return "Returned";
    if (s === "claimed") return "Claimed";
    if (s === "matched") return "Matched";
    if (s === "closed") return "Closed";
    return "Open";
  }

  function resultCardMarkup(r, index, active) {
    const photo = reportPhoto(r);
    const kindLabel = r.kind === "found" ? "Found" : "Lost";
    const kindClass = r.kind === "found" ? "found" : "lost";
    const rawStatus = normalizeValue(r.status || (r.done ? "resolved" : "open"));
    const date = r.date ? fmtDate(r.date) : "Date not specified";
    const loc = formatReportLocation(r);
    const desc = (r.description || "").trim();
    const shortDesc = desc.length > 120 ? desc.slice(0, 117) + "..." : desc;
    const descTitle = desc.length > 120 ? ` title="${esc(desc)}"` : "";
    const showStatusBadge = rawStatus && rawStatus !== "matched";
    const stLabel = statusLabelText(r.status || (r.done ? "resolved" : "open"));
    const stClass = statusBadgeClass(r.status || (r.done ? "resolved" : "open"));
    const img = photo
      ? `<img class="result-photo" src="${esc(photo)}" alt="${esc(r.item || "Reported item")}" loading="lazy">`
      : `<div class="result-photo placeholder" aria-hidden="true"><span>No photo available</span></div>`;
    return `
      <article class="result-card${active ? " is-active" : ""}" data-carousel-card role="button" tabindex="0"
        aria-pressed="${active ? "true" : "false"}" aria-label="${esc(r.item || "Item")} â€” ${kindLabel}. Select to feature this item.">
        <div class="result-media">${img}</div>
        <div class="result-body">
          <div class="result-badges">
            <span class="kind-badge ${kindClass}">${kindLabel}</span>
            ${showStatusBadge ? `<span class="status-badge ${stClass}"><span class="status-dot" aria-hidden="true"></span>${esc(stLabel)}</span>` : ""}
            ${r.demo ? `<span class="demo-chip">Sample</span>` : ""}
          </div>
          <h3 class="result-title">${esc(r.item || "Unnamed item")}</h3>
          <ul class="result-meta">
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg><span>${esc(loc)}</span></li>
            <li><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg><span>${esc(date)}</span></li>
          </ul>
          <p class="result-desc"${descTitle}>${esc(shortDesc || "No additional description provided.")}</p>
          <div class="result-card-foot">
            <span class="result-category"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>${esc(r.category || "Uncategorized")}</span>
            ${r.ref ? `<span class="result-ref">${esc(r.ref)}</span>` : ""}
          </div>
        </div>
      </article>`;
  }

  function carouselCards(list) {
    return $$("[data-carousel-card]", list);
  }

  function updateCarouselUI(list, index, total) {
    const prev = $("[data-carousel-nav='-1']", list);
    const next = $("[data-carousel-nav='1']", list);
    const progress = $("[data-carousel-progress]", list);
    if (prev) prev.disabled = index <= 0;
    if (next) next.disabled = index >= total - 1;
    if (progress) progress.textContent = total ? `${index + 1} / ${total}` : "0 / 0";
  }

  function activateCarouselCard(list, card, { scroll = false } = {}) {
    if (!card) return;
    const cards = carouselCards(list);
    const index = cards.indexOf(card);
    cards.forEach((item, itemIndex) => {
      const isActive = itemIndex === index;
      item.classList.toggle("is-active", isActive);
      item.setAttribute("aria-pressed", String(isActive));
    });
    updateCarouselUI(list, Math.max(0, index), cards.length);
    if (scroll) {
      carouselSyncLock = Date.now() + 750;
      card.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }
  }

  function moveCarousel(list, direction, fromCard) {
    const cards = carouselCards(list);
    if (!cards.length) return;
    const current = fromCard || $(".result-card.is-active", list) || cards[0];
    let index = cards.indexOf(current);
    if (index < 0) index = 0;
    const nextIndex = Math.max(0, Math.min(cards.length - 1, index + direction));
    const nextCard = cards[nextIndex];
    activateCarouselCard(list, nextCard, { scroll: true });
    nextCard.focus({ preventScroll: true });
  }

  function bindHomepageCarousel() {
    const list = $("#results-list");
    if (!list || list.dataset.carouselBound === "1") return;
    list.dataset.carouselBound = "1";

    list.addEventListener("click", (event) => {
      const nav = event.target.closest("[data-carousel-nav]");
      if (nav && list.contains(nav)) {
        event.preventDefault();
        moveCarousel(list, Number(nav.dataset.carouselNav));
        return;
      }
      const card = event.target.closest("[data-carousel-card]");
      if (card && list.contains(card)) {
        activateCarouselCard(list, card, { scroll: true });
        card.focus({ preventScroll: true });
      }
    });

    list.addEventListener("keydown", (event) => {
      const card = event.target.closest("[data-carousel-card]");
      if (!card || !list.contains(card)) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activateCarouselCard(list, card, { scroll: true });
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        moveCarousel(list, event.key === "ArrowRight" ? 1 : -1, card);
      }
    });
  }

  function attachCarouselScroll(list) {
    const scroller = $("[data-carousel-scroller]", list);
    if (!scroller) return;
    scroller.addEventListener("scroll", () => {
      if (Date.now() < carouselSyncLock) return;
      clearTimeout(carouselScrollTimer);
      carouselScrollTimer = setTimeout(() => {
        if (Date.now() < carouselSyncLock) return;
        const cards = carouselCards(list);
        if (!cards.length) return;
        const scrollerRect = scroller.getBoundingClientRect();
        const center = scrollerRect.left + scrollerRect.width / 2;
        let best = null;
        let bestDistance = Infinity;
        cards.forEach((card) => {
          const rect = card.getBoundingClientRect();
          const distance = Math.abs(rect.left + rect.width / 2 - center);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = card;
          }
        });
        if (best && !best.classList.contains("is-active")) {
          activateCarouselCard(list, best);
        }
      }, 160);
    }, { passive: true });
  }

  async function renderHomepageResults() {
    const list = $("#results-list");
    const count = $("#results-count");
    if (!list) return;

    const { status, category, location } = getHomepageFilters();
    try {
      await refreshPublicReports();
    } catch (e) {
      // Demo items still let the homepage render when the API is unavailable.
      console.warn("Could not load public reports:", e);
    }

    const filtered = [...DEMO_REPORTS, ...publicReportsCache].filter((r) => {
      if (status !== "all" && r.kind !== status) return false;
      if (!matchesHomepageCategory(r, category)) return false;
      if (!matchesHomepageLocation(r, location)) return false;
      return true;
    });

    if (count) count.textContent = `${filtered.length} item${filtered.length === 1 ? "" : "s"}`;

    if (!filtered.length) {
      list.classList.remove("results-carousel");
      list.classList.add("results-grid");
      list.innerHTML = `
        <div class="results-empty">
          <div class="results-empty-icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="20" y1="20" x2="16.65" y2="16.65"></line><path d="M8 11h6"></path></svg>
          </div>
          <h3>No matching items found</h3>
          <p>Try changing the status, category, or location filter. You can also report a lost or found item so others can help.</p>
        </div>`;
      return;
    }

    const items = filtered.slice(0, 24);
    const cards = items.map((r, index) => resultCardMarkup(r, index, index === 0));
    list.classList.remove("results-grid");
    list.classList.add("results-carousel");
    list.innerHTML = `
      <button type="button" class="carousel-arrow carousel-arrow-prev" data-carousel-nav="-1" aria-label="Previous items" disabled>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>
      </button>
      <div class="carousel-scroller" data-carousel-scroller>
        <div class="carousel-track">
          ${cards.join("")}
        </div>
      </div>
      <button type="button" class="carousel-arrow carousel-arrow-next" data-carousel-nav="1" aria-label="Next items"${items.length > 1 ? "" : " disabled"}>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>
      </button>
      <div class="carousel-footer">
        <p class="carousel-hint">Scroll sideways or use the arrows. Hover over a photo to zoom in.</p>
        <p class="carousel-progress" data-carousel-progress aria-hidden="true">1 / ${items.length}</p>
      </div>`;

    updateCarouselUI(list, 0, items.length);
    attachCarouselScroll(list);
  }

  function scrollToSection(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const header = $(".site-header");
    const offset = (header ? header.offsetHeight : 0) + 16;
    const top = el.getBoundingClientRect().top + window.scrollY - offset;
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  function closeMobileNav() {
    const mainNav = $("#main-nav");
    const menuToggle = $("#menu-toggle");
    if (mainNav) mainNav.classList.remove("open");
    if (menuToggle) { menuToggle.setAttribute("aria-expanded", "false"); menuToggle.setAttribute("aria-label", "Open menu"); }
    const studentNav = $("#student-main-nav");
    const studentToggle = $("#student-menu-toggle");
    if (studentNav) studentNav.classList.remove("open");
    if (studentToggle) { studentToggle.setAttribute("aria-expanded", "false"); studentToggle.setAttribute("aria-label", "Open menu"); }
  }

  function startReportFlow(kind) {
    const safeKind = kind === "found" ? "found" : "lost";
    if (currentUser && currentUser.role !== "admin") {
      showPortalAfterLogin(safeKind);
      return;
    }
    if (currentUser && currentUser.role === "admin") {
      showToast("Admin accounts can review reports. Sign in with a student account to file a report.", "warn", 4500);
      return;
    }
    pendingAction = { type: "report", kind: safeKind };
    openAuthModal("signin");
    showToast("Please sign in to submit a report.", "warn", 3000);
  }

  function bindHomepage() {
    bindHomepageCarousel();

    $$("[data-scroll]").forEach((a) => {
      a.addEventListener("click", (e) => {
        const id = a.getAttribute("data-scroll");
        if (!id) return;
        e.preventDefault();
        closeMobileNav();
        showHome();
        scrollToSection(id);
      });
    });

    $$("[data-filter-link]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const kind = a.getAttribute("data-filter-link") || "all";
        closeMobileNav();
        if (currentUser && currentUser.role !== "admin") {
          browseFilters.kind = (kind === "lost" || kind === "found") ? kind : "all";
          setStudentPage("browse");
          scrollTop();
          return;
        }
        showHome();
        if (kind === "lost" || kind === "found") setHomepageFilters({ status: kind });
        else setHomepageFilters({ status: "all" });
        renderHomepageResults();
        scrollToSection("browse");
      });
    });

    const searchForm = $("#search-form");
    if (searchForm) {
      searchForm.addEventListener("submit", (e) => {
        e.preventDefault();
        renderHomepageResults();
        scrollToSection("results-section");
      });
    }
    ["search-status","search-category","search-location"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener("change", () => renderHomepageResults());
    });

    const menuToggle = $("#menu-toggle");
    const mainNav = $("#main-nav");
    if (menuToggle && mainNav) {
      menuToggle.addEventListener("click", () => {
        const open = mainNav.classList.toggle("open");
        menuToggle.setAttribute("aria-expanded", String(open));
        menuToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
      });
    }

    const navSigninBtn = $("#nav-signin");
    const navSignupBtn = $("#nav-signup");
    if (navSigninBtn) navSigninBtn.addEventListener("click", () => { closeMobileNav(); openAuthModal("signin"); });
    if (navSignupBtn) navSignupBtn.addEventListener("click", () => { closeMobileNav(); openAuthModal("signup"); });
    const navLogoutBtn = $("#nav-logout");
    if (navLogoutBtn) navLogoutBtn.addEventListener("click", () => { closeMobileNav(); openLogoutModal(navLogoutBtn); });

    $$("[data-student-nav]").forEach((btn) => {
      btn.addEventListener("click", (e) => { e.preventDefault(); closeMobileNav(); setStudentPage(btn.dataset.studentNav); scrollTop(); });
    });
    const portalNavSignout = $("#portal-nav-signout");
    if (portalNavSignout) portalNavSignout.addEventListener("click", () => openLogoutModal(portalNavSignout));

    // Student top navbar (public-homepage styled)
    const studentMenuToggle = $("#student-menu-toggle");
    const studentMainNav = $("#student-main-nav");
    if (studentMenuToggle && studentMainNav) {
      studentMenuToggle.addEventListener("click", () => {
        const open = studentMainNav.classList.toggle("open");
        studentMenuToggle.setAttribute("aria-expanded", String(open));
        studentMenuToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
      });
    }
    const studentNotifBtn = $("#s-notif-btn");
    if (studentNotifBtn) studentNotifBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleStudentNotificationsPanel(); });
    const studentNotifList = $("#s-notif-list");
    if (studentNotifList) {
      studentNotifList.addEventListener("click", (e) => {
        const item = e.target.closest("[data-notif-id]");
        if (!item) return;
        const matchId = item.getAttribute("data-match-id");
        const notifId = item.getAttribute("data-notif-id");
        if (matchId && matchId !== "") openMatchDetails(matchId, notifId);
      });
    }
    const studentNotifMarkAll = $("#s-notif-markall");
    if (studentNotifMarkAll) {
      studentNotifMarkAll.addEventListener("click", async () => {
        try {
          await api.notificationReadAll();
          notificationsCache = notificationsCache.map((n) => Object.assign({}, n, { is_read: true }));
          renderNotifications();
          if (studentPage === "notifications") renderNotificationsPage(false);
        } catch (e) { showToast(e.message || "Could not update notifications.", "error", 3000); }
      });
    }
    const studentProfileBtn = $("#s-profile-btn");
    if (studentProfileBtn) studentProfileBtn.addEventListener("click", (e) => { e.stopPropagation(); toggleStudentProfileMenu(); });
    const studentSignout = $("#s-profile-signout");
    if (studentSignout) studentSignout.addEventListener("click", () => { closeStudentProfileMenu(); openLogoutModal(studentSignout); });

    const portalNotifBtn = $("#portal-notif-btn");
    if (portalNotifBtn) portalNotifBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePortalNotificationsPanel(); });
    const portalNotifList = $("#portal-notif-list");
    if (portalNotifList) {
      portalNotifList.addEventListener("click", (e) => {
        const item = e.target.closest("[data-notif-id]");
        if (!item) return;
        const matchId = item.getAttribute("data-match-id");
        const notifId = item.getAttribute("data-notif-id");
        if (matchId && matchId !== "") openMatchDetails(matchId, notifId);
      });
    }
    const portalNotifMarkAll = $("#portal-notif-markall");
    if (portalNotifMarkAll) {
      portalNotifMarkAll.addEventListener("click", async () => {
        try {
          await api.notificationReadAll();
          notificationsCache = notificationsCache.map((n) => Object.assign({}, n, { is_read: true }));
          renderNotifications();
          if (studentPage === "notifications") renderNotificationsPage(false);
        } catch (e) { showToast(e.message || "Could not update notifications.", "error", 3000); }
      });
    }

    const notifBtn = $("#nav-notif-btn");
    if (notifBtn) notifBtn.addEventListener("click", () => { closeMobileNav(); toggleNotificationsPanel(); });
    const notifList = $("#nav-notif-list");
    if (notifList) {
      notifList.addEventListener("click", (e) => {
        const item = e.target.closest("[data-notif-id]");
        if (!item) return;
        const matchId = item.getAttribute("data-match-id");
        const notifId = item.getAttribute("data-notif-id");
        if (matchId && matchId !== "") openMatchDetails(matchId, notifId);
      });
    }
    const notifMarkAll = $("#nav-notif-markall");
    if (notifMarkAll) {
      notifMarkAll.addEventListener("click", async () => {
        try {
          await api.notificationReadAll();
          notificationsCache = notificationsCache.map((n) => Object.assign({}, n, { is_read: true }));
          renderNotifications();
        } catch (e) { showToast(e.message || "Could not update notifications.", "error", 3000); }
      });
    }
    document.addEventListener("click", (e) => {
      const wrap = $("#nav-notif-wrap");
      if (!wrap || !wrap.hidden && !wrap.contains(e.target)) closeNotificationsPanel();
      const portalWrap = $("#portal-notif-wrap");
      if (portalWrap && !portalWrap.hidden && !portalWrap.contains(e.target)) closePortalNotificationsPanel();
      const studentWrap = $("#s-notif-wrap");
      if (studentWrap && !studentWrap.hidden && !studentWrap.contains(e.target)) closeStudentNotificationsPanel();
      const profileWrap = $("#s-profile-wrap");
      if (profileWrap && !profileWrap.hidden && !profileWrap.contains(e.target)) closeStudentProfileMenu();
    });

    const authClose = $("#auth-close");
    const authBackdrop = $("#auth-backdrop");
    if (authClose) authClose.addEventListener("click", closeAuthModal);
    if (authBackdrop) authBackdrop.addEventListener("click", closeAuthModal);

    const reportModalClose = $("#report-modal-close");
    const reportModalBackdrop = $("#report-modal-backdrop");
    if (reportModalClose) reportModalClose.addEventListener("click", closeReportModal);
    if (reportModalBackdrop) reportModalBackdrop.addEventListener("click", closeReportModal);

    const matchClose = $("#match-close");
    const matchBackdrop = $("#match-backdrop");
    if (matchClose) matchClose.addEventListener("click", closeMatchModal);
    if (matchBackdrop) matchBackdrop.addEventListener("click", closeMatchModal);

    const logoutCancel = $("#logout-cancel");
    const logoutConfirm = $("#logout-confirm");
    const logoutBackdrop = $("#logout-backdrop");
    if (logoutCancel) logoutCancel.addEventListener("click", () => closeLogoutModal());
    if (logoutConfirm) logoutConfirm.addEventListener("click", () => logout());
    if (logoutBackdrop) logoutBackdrop.addEventListener("click", () => closeLogoutModal());

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { closeAuthModal(); closeLogoutModal(); closeReportModal(); closeMatchModal(); closeNotificationsPanel(); closePortalNotificationsPanel(); closeStudentNotificationsPanel(); closeStudentProfileMenu(); closeMobileNav(); }
    });

    $$("#auth-modal .auth-tab").forEach((tab) => {
      tab.addEventListener("click", () => switchAuthTab(tab.dataset.authTab));
    });
    const switchSignin = $("#switch-to-signin");
    if (switchSignin) switchSignin.addEventListener("click", () => switchAuthTab("signin"));

    const signupForm = $("#signup-form");
    if (signupForm) signupForm.addEventListener("submit", handleSignupSubmit);
    const suId = $("#su-id");
    if (suId) suId.addEventListener("input", (e) => { e.target.value = formatStudentIdInput(e.target.value); });

    const reportLost = () => startReportFlow("lost");
    const reportFound = () => startReportFlow("found");
    $("#hero-report-lost")?.addEventListener("click", reportLost);
    $("#action-report-lost")?.addEventListener("click", reportLost);
    $("#hero-report-found")?.addEventListener("click", reportFound);
    $("#action-report-found")?.addEventListener("click", reportFound);

    $("#portal-home-btn")?.addEventListener("click", () => {
      if (currentUser) {
        if (currentUser.role === "admin") renderAdmin();
        else setStudentPage("dashboard");
        scrollTop();
      } else {
        showHome();
      }
    });
  }

  function bindLogin() {
    const form = $("#form");
    if (form) form.addEventListener("submit", handleLoginSubmit);

    const sn = $("#sn");
    if (sn) {
      sn.addEventListener("input", (e) => {
        e.target.value = formatStudentIdInput(e.target.value);
        if ($("#err").textContent) showLoginError("");
      });
    }
    const pw = $("#pw");
    const tg = $("#tg");
    if (pw && tg) {
      tg.addEventListener("click", () => {
        const show = pw.type === "password";
        pw.type = show ? "text" : "password";
        tg.textContent = show ? "Hide" : "Show";
        tg.setAttribute("aria-pressed", String(show));
        tg.setAttribute("aria-label", show ? "Hide password" : "Show password");
        pw.focus({ preventScroll: true });
      });
    }

    const logoutBtn = $("#out") || $("#logout");
    if (logoutBtn) logoutBtn.addEventListener("click", () => openLogoutModal(logoutBtn));

    const remembered = storage.get(REMEMBER_KEY);
    if (remembered && sn) {
      sn.value = formatStudentIdInput(remembered);
      const rm = $("#rm");
      if (rm) rm.checked = true;
    }
  }

  // ---------- Optional local-demo import (for existing browser records) ----------
  function collectLegacyLocalReports() {
    const out = [];
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith("lf_reports_v2:") || (k.startsWith("lf:") && !k.startsWith("lf_photo_"))) keys.push(k);
    }
    keys.forEach((k) => {
      try {
        const raw = JSON.parse(localStorage.getItem(k) || "[]");
        if (!Array.isArray(raw)) return;
        raw.forEach((r) => { if (r && typeof r === "object") out.push(r); });
      } catch (e) {}
    });
    // dedupe by ref+item+date
    const seen = new Set();
    return out.filter((r) => {
      const id = String(r.ref || "") + "|" + String(r.item || "") + "|" + String(r.date || "") + "|" + String(r.kind || "");
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  async function maybeOfferLocalImport() {
    if (!currentUser || currentUser.role === "admin") return;
    if (myReportsCache.length > 0) return; // DB already has records
    const legacy = collectLegacyLocalReports();
    if (!legacy.length) return;
    showToast(`Found ${legacy.length} local demo record(s) on this browser. Import them to the database?`, "warn", 10000, {
      actionLabel: "Import",
      onAction: async () => {
        let okCount = 0;
        for (const r of legacy) {
          try {
            const fd = new FormData();
            fd.append("kind", r.kind === "found" ? "found" : "lost");
            fd.append("item_name", r.item || "Unnamed item");
            fd.append("category", r.category || "Other");
            fd.append("brand", r.brand || "");
            fd.append("color", r.color || "");
            fd.append("location_area", r.location || "Other (specify)");
            fd.append("location_detail", r.locationDetail || r.where || r.location || "Not specified");
            fd.append("event_date", r.date || todayISO());
            fd.append("description", r.description || r.desc || "");
            fd.append("unique_mark", r.uniqueMark || r.mark || "");
            fd.append("contact_info", r.contact || r.extra || "N/A");
            // If old photo was stored as data URL inline, upload it
            if (typeof r.photoData === "string" && r.photoData.startsWith("data:")) {
              try { fd.append("photo", dataUrlToBlob(r.photoData), "imported-photo.jpg"); } catch (e) {}
            }
            await api.createReport(fd);
            okCount++;
          } catch (e) {
            // continue importing others
          }
        }
        showToast(`Imported ${okCount} of ${legacy.length} local record(s).`, okCount ? "success" : "error", 5000);
        await renderHome();
        await renderHomepageResults();
      }
    });
  }

  // ---------- Init ----------
  async function init() {
    bindLogin();
    bindHomepage();
    await restoreSession();
    updateNavAuth();
    await renderHomepageResults();
    if (!currentUser) {
      const home = $("#site-home");
      if (home) home.hidden = false;
      const portal = $("#portal");
      if (portal) portal.hidden = true;
    } else {
      // offer import after session restore/home render
      maybeOfferLocalImport().catch(() => {});
    }
  }

  // expose for inline/debug safety (not required)
  window.__lfp = { api };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { init().catch((e) => { console.error(e); showToast("App failed to start. Check console/server.", "error"); }); });
  } else {
    init().catch((e) => { console.error(e); showToast("App failed to start. Check console/server.", "error"); });
  }

})();



