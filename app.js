// Webshop account UI. Talks to the account API on the Render backend
// (custom users table in Supabase Postgres, bcrypt password hashes,
// e-mail via Resend). No Supabase Auth involved.

const cfg = window.WEBSHOP_CONFIG;
const AUTH_BASE = `${(cfg.apiBase || "").replace(/\/$/, "")}/api/auth`;
const TOKEN_KEY = "webshop_session_token";

const $ = (id) => document.getElementById(id);
const els = {
  headerAccount: $("headerAccount"),
  authView: $("authView"), accountView: $("accountView"), recoveryView: $("recoveryView"),
  tabLogin: $("tabLogin"), tabSignup: $("tabSignup"),
  loginForm: $("loginForm"), signupForm: $("signupForm"),
  loginEmail: $("loginEmail"), loginPassword: $("loginPassword"),
  signupName: $("signupName"), signupEmail: $("signupEmail"), signupPassword: $("signupPassword"),
  loginBtn: $("loginBtn"), signupBtn: $("signupBtn"), forgotBtn: $("forgotBtn"),
  resendBtn: $("resendBtn"),
  authMsg: $("authMsg"),
  accountEmail: $("accountEmail"), profileForm: $("profileForm"),
  displayName: $("displayName"), saveProfileBtn: $("saveProfileBtn"),
  memberSince: $("memberSince"), profileMsg: $("profileMsg"), logoutBtn: $("logoutBtn"),
  changePwForm: $("changePwForm"), currentPassword: $("currentPassword"),
  newPassword2: $("newPassword2"), changePwBtn: $("changePwBtn"), changePwMsg: $("changePwMsg"),
  recoveryForm: $("recoveryForm"), newPassword: $("newPassword"),
  recoveryBtn: $("recoveryBtn"), recoveryMsg: $("recoveryMsg"),
  roleBadge: $("roleBadge"), ownerPanel: $("ownerPanel"),
  usersList: $("usersList"), usersMsg: $("usersMsg"),
};

let currentUser = null;
let resetToken = "";

function getToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}
function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

async function api(path, { method = "GET", body, auth = false } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${AUTH_BASE}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Something went wrong.");
    err.status = res.status;
    err.code = data.code || "";
    throw err;
  }
  return data;
}

function setMsg(el, text, kind = "") {
  el.textContent = text;
  el.className = `auth-msg ${kind}`;
}

function showView(view) {
  els.authView.hidden = view !== "auth";
  els.accountView.hidden = view !== "account";
  els.recoveryView.hidden = view !== "recovery";
}

function renderHeader(user) {
  els.headerAccount.replaceChildren();
  if (!user) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "header-btn";
    btn.textContent = "Log in";
    btn.addEventListener("click", () => {
      $("account").scrollIntoView({ behavior: "smooth", block: "start" });
      els.loginEmail.focus();
    });
    els.headerAccount.append(btn);
    return;
  }
  const name = document.createElement("span");
  name.className = "header-user";
  name.textContent = user.display_name || user.email;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "header-btn";
  btn.textContent = "Log out";
  btn.addEventListener("click", logout);
  els.headerAccount.append(name, " ", btn);
}

function renderAccount(user) {
  currentUser = user;
  renderHeader(user);
  showView("account");
  els.accountEmail.textContent = user.email;
  els.displayName.value = user.display_name || "";
  els.memberSince.textContent = user.created_at
    ? `Member since ${new Date(user.created_at).toLocaleDateString("en-GB", {
        day: "numeric", month: "long", year: "numeric",
      })}`
    : "";
  const isOwner = user.role === "owner";
  els.roleBadge.textContent = isOwner ? "Owner" : "Member";
  els.roleBadge.classList.toggle("is-owner", isOwner);
  els.ownerPanel.hidden = !isOwner;
  if (isOwner) loadUsers().catch(() => {});
}

/* ---------------- owner: user roles ---------------- */

async function loadUsers() {
  const data = await api("/users", { auth: true });
  els.usersList.replaceChildren();
  for (const u of data.users) {
    const row = document.createElement("div");
    row.className = "user-row";

    const label = document.createElement("span");
    label.className = "user-label";
    label.textContent =
      (u.display_name ? `${u.display_name} · ` : "") +
      u.email +
      (u.email_verified_at ? "" : " · unconfirmed");

    const select = document.createElement("select");
    select.className = "role-select";
    select.setAttribute("aria-label", `Role for ${u.email}`);
    for (const role of ["member", "owner"]) {
      const opt = document.createElement("option");
      opt.value = role;
      opt.textContent = role === "owner" ? "Owner" : "Member";
      if (u.role === role) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener("change", () => setUserRole(u, select));

    row.append(label, select);
    els.usersList.append(row);
  }
}

async function setUserRole(user, select) {
  const role = select.value;
  select.disabled = true;
  setMsg(els.usersMsg, "Saving…");
  try {
    const data = await api(`/users/${encodeURIComponent(user.id)}/role`, {
      method: "PATCH",
      auth: true,
      body: { role },
    });
    if (currentUser && data.user.id === currentUser.id) renderAccount(data.user);
    setMsg(els.usersMsg, `${data.user.email} is now ${data.user.role}.`, "ok");
    await loadUsers().catch(() => {});
  } catch (err) {
    setMsg(els.usersMsg, err.message, "error");
    select.disabled = false;
    select.value = user.role;
  }
}

function renderSignedOut() {
  currentUser = null;
  renderHeader(null);
  showView("auth");
}

async function logout() {
  try { await api("/logout", { method: "POST", auth: true }); } catch { /* already gone */ }
  setToken("");
  renderSignedOut();
}

/* ---------------- tabs ---------------- */
function selectTab(signup) {
  els.tabLogin.classList.toggle("active", !signup);
  els.tabSignup.classList.toggle("active", signup);
  els.tabLogin.setAttribute("aria-selected", String(!signup));
  els.tabSignup.setAttribute("aria-selected", String(signup));
  els.loginForm.hidden = signup;
  els.signupForm.hidden = !signup;
  setMsg(els.authMsg, "");
}
els.tabLogin.addEventListener("click", () => selectTab(false));
els.tabSignup.addEventListener("click", () => selectTab(true));

function setBusy(btn, busy) {
  btn.disabled = busy;
}

/* ---------------- forms ---------------- */
els.signupForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = els.signupEmail.value.trim();
  const password = els.signupPassword.value;
  const displayName = els.signupName.value.trim();
  if (!email || !password) return setMsg(els.authMsg, "Fill in your email and a password.", "error");
  setBusy(els.signupBtn, true);
  setMsg(els.authMsg, "Creating your account…");
  try {
    await api("/signup", {
      method: "POST",
      body: { email, password, displayName, siteOrigin: window.location.origin },
    });
    setMsg(els.authMsg, "Account created — check your inbox to confirm your email, then log in.", "ok");
    selectTab(false);
    els.loginEmail.value = email;
  } catch (err) {
    setMsg(els.authMsg, err.message, "error");
  } finally {
    setBusy(els.signupBtn, false);
  }
});

els.loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = els.loginEmail.value.trim();
  const password = els.loginPassword.value;
  if (!email || !password) return setMsg(els.authMsg, "Fill in your email and password.", "error");
  setBusy(els.loginBtn, true);
  setMsg(els.authMsg, "Logging in…");
  els.resendBtn.hidden = true;
  try {
    const data = await api("/login", { method: "POST", body: { email, password } });
    setToken(data.token);
    renderAccount(data.user);
    setMsg(els.profileMsg, "");
  } catch (err) {
    setMsg(els.authMsg, err.message, "error");
    if (err.code === "unconfirmed") els.resendBtn.hidden = false;
  } finally {
    setBusy(els.loginBtn, false);
  }
});

els.resendBtn.addEventListener("click", async () => {
  const email = els.loginEmail.value.trim();
  if (!email) return setMsg(els.authMsg, "Fill in your email above first.", "error");
  setBusy(els.resendBtn, true);
  try {
    const data = await api("/resend-confirmation", {
      method: "POST",
      body: { email, siteOrigin: window.location.origin },
    });
    setMsg(els.authMsg, data.message, "ok");
    els.resendBtn.hidden = true;
  } catch (err) {
    setMsg(els.authMsg, err.message, "error");
  } finally {
    setBusy(els.resendBtn, false);
  }
});

els.forgotBtn.addEventListener("click", async () => {
  const email = els.loginEmail.value.trim();
  if (!email) return setMsg(els.authMsg, "Type your email above first, then click “Forgot your password?”.", "error");
  setMsg(els.authMsg, "Sending reset email…");
  try {
    const data = await api("/forgot", {
      method: "POST",
      body: { email, siteOrigin: window.location.origin },
    });
    setMsg(els.authMsg, data.message, "ok");
  } catch (err) {
    setMsg(els.authMsg, err.message, "error");
  }
});

els.profileForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  setBusy(els.saveProfileBtn, true);
  setMsg(els.profileMsg, "Saving…");
  try {
    const data = await api("/profile", {
      method: "PATCH",
      auth: true,
      body: { display_name: els.displayName.value },
    });
    renderAccount(data.user);
    setMsg(els.profileMsg, "Saved.", "ok");
  } catch (err) {
    setMsg(els.profileMsg, err.message, "error");
  } finally {
    setBusy(els.saveProfileBtn, false);
  }
});

els.changePwForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (els.newPassword2.value.length < 6) {
    return setMsg(els.changePwMsg, "Use at least 6 characters.", "error");
  }
  setBusy(els.changePwBtn, true);
  try {
    await api("/change-password", {
      method: "POST",
      auth: true,
      body: {
        currentPassword: els.currentPassword.value,
        newPassword: els.newPassword2.value,
      },
    });
    els.currentPassword.value = "";
    els.newPassword2.value = "";
    setMsg(els.changePwMsg, "Password updated.", "ok");
  } catch (err) {
    setMsg(els.changePwMsg, err.message, "error");
  } finally {
    setBusy(els.changePwBtn, false);
  }
});

els.logoutBtn.addEventListener("click", logout);

els.recoveryForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (els.newPassword.value.length < 6) {
    return setMsg(els.recoveryMsg, "Use at least 6 characters.", "error");
  }
  setBusy(els.recoveryBtn, true);
  try {
    await api("/reset", {
      method: "POST",
      body: { token: resetToken, password: els.newPassword.value },
    });
    resetToken = "";
    els.newPassword.value = "";
    setToken("");
    renderSignedOut();
    selectTab(false);
    setMsg(els.authMsg, "Password updated — log in with your new password.", "ok");
    window.history.replaceState({}, "", window.location.pathname);
  } catch (err) {
    setMsg(els.recoveryMsg, err.message, "error");
  } finally {
    setBusy(els.recoveryBtn, false);
  }
});

/* ---------------- init ---------------- */
(function init() {
  const params = new URLSearchParams(window.location.search);
  const hashMatch = window.location.hash.match(/#reset=([A-Za-z0-9\-_]+)/);

  if (hashMatch) {
    resetToken = hashMatch[1];
    renderHeader(null);
    showView("recovery");
    els.newPassword.focus();
    window.history.replaceState({}, "", window.location.pathname);
    return;
  }

  if (params.has("confirmed")) {
    window.history.replaceState({}, "", window.location.pathname);
    setMsg(els.authMsg, "E-mail confirmed — log in.", "ok");
  } else if (params.get("confirm") === "invalid") {
    window.history.replaceState({}, "", window.location.pathname);
    setMsg(els.authMsg, "That confirmation link is invalid or has expired — log in and use “Resend” if needed.", "error");
  }

  if (getToken()) {
    api("/me", { auth: true })
      .then((data) => renderAccount(data.user))
      .catch(() => { setToken(""); renderSignedOut(); });
  } else {
    renderSignedOut();
  }
})();
