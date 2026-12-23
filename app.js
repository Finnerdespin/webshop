import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const cfg = window.WEBSHOP_CONFIG;
const supabase = createClient(cfg.supabaseUrl, cfg.supabasePublishableKey);

const $ = (id) => document.getElementById(id);
const els = {
  headerAccount: $("headerAccount"),
  authView: $("authView"), accountView: $("accountView"), recoveryView: $("recoveryView"),
  tabLogin: $("tabLogin"), tabSignup: $("tabSignup"),
  loginForm: $("loginForm"), signupForm: $("signupForm"),
  loginEmail: $("loginEmail"), loginPassword: $("loginPassword"),
  signupName: $("signupName"), signupEmail: $("signupEmail"), signupPassword: $("signupPassword"),
  loginBtn: $("loginBtn"), signupBtn: $("signupBtn"), forgotBtn: $("forgotBtn"),
  authMsg: $("authMsg"),
  accountEmail: $("accountEmail"), profileForm: $("profileForm"),
  displayName: $("displayName"), saveProfileBtn: $("saveProfileBtn"),
  memberSince: $("memberSince"), profileMsg: $("profileMsg"), logoutBtn: $("logoutBtn"),
  recoveryForm: $("recoveryForm"), newPassword: $("newPassword"),
  recoveryBtn: $("recoveryBtn"), recoveryMsg: $("recoveryMsg"),
};

let currentUser = null;
let recovering = false;

function setMsg(el, text, kind = "") {
  el.textContent = text;
  el.className = `auth-msg ${kind}`;
}

function friendlyError(error, fallback) {
  const msg = error?.message || "";
  if (/invalid login credentials/i.test(msg)) return "Email or password is incorrect.";
  if (/email not confirmed/i.test(msg)) return "Please confirm your email first — check your inbox.";
  if (/already registered/i.test(msg)) return "An account with that email already exists — try logging in.";
  if (/password should be/i.test(msg)) return "That password doesn't meet the requirements (at least 6 characters).";
  if (/rate limit/i.test(msg)) return "Too many attempts — wait a moment and try again.";
  return msg || fallback;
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
  name.textContent = user.email;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "header-btn";
  btn.textContent = "Log out";
  btn.addEventListener("click", logout);
  els.headerAccount.append(name, " ", btn);
}

async function loadProfile(user) {
  const { data, error } = await supabase
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();
  if (error) {
    console.error(error);
    return null;
  }
  if (data) return data;
  // No profile row yet (e.g. created before the trigger existed) — make one.
  const displayName = user.user_metadata?.display_name || null;
  const { data: created } = await supabase
    .from("profiles")
    .insert({ id: user.id, display_name: displayName })
    .select("*")
    .single();
  return created;
}

async function renderSession(session) {
  currentUser = session?.user ?? null;
  renderHeader(currentUser);
  if (recovering) return;
  if (!currentUser) {
    showView("auth");
    return;
  }
  showView("account");
  els.accountEmail.textContent = currentUser.email;
  els.memberSince.textContent = "";
  const userAtStart = currentUser;
  const profile = await loadProfile(currentUser);
  if (!profile || currentUser?.id !== userAtStart.id) return;
  els.displayName.value = profile.display_name || "";
  if (profile.created_at) {
    const since = new Date(profile.created_at).toLocaleDateString("en-GB", {
      day: "numeric", month: "long", year: "numeric",
    });
    els.memberSince.textContent = `Member since ${since}`;
  }
}

async function logout() {
  await supabase.auth.signOut();
  // onAuthStateChange renders the signed-out view.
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
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: { display_name: displayName || undefined },
      emailRedirectTo: window.location.origin + "/",
    },
  });
  setBusy(els.signupBtn, false);
  if (error) return setMsg(els.authMsg, friendlyError(error, "Sign-up failed."), "error");
  if (data.session) {
    setMsg(els.authMsg, "Account created — welcome!", "ok");
  } else {
    setMsg(els.authMsg, "Account created — check your inbox to confirm your email, then log in.", "ok");
  }
});

els.loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = els.loginEmail.value.trim();
  const password = els.loginPassword.value;
  if (!email || !password) return setMsg(els.authMsg, "Fill in your email and password.", "error");
  setBusy(els.loginBtn, true);
  setMsg(els.authMsg, "Logging in…");
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  setBusy(els.loginBtn, false);
  if (error) setMsg(els.authMsg, friendlyError(error, "Log-in failed."), "error");
  // Success: onAuthStateChange switches to the account view.
});

els.forgotBtn.addEventListener("click", async () => {
  const email = els.loginEmail.value.trim();
  if (!email) return setMsg(els.authMsg, "Type your email above first, then click “Forgot your password?”.", "error");
  setMsg(els.authMsg, "Sending reset email…");
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + "/",
  });
  if (error) return setMsg(els.authMsg, friendlyError(error, "Couldn't send the reset email."), "error");
  setMsg(els.authMsg, "Password reset email sent — check your inbox.", "ok");
});

els.profileForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  setBusy(els.saveProfileBtn, true);
  setMsg(els.profileMsg, "Saving…");
  const displayName = els.displayName.value.trim() || null;
  const { error } = await supabase
    .from("profiles")
    .update({ display_name: displayName })
    .eq("id", currentUser.id);
  setBusy(els.saveProfileBtn, false);
  if (error) return setMsg(els.profileMsg, friendlyError(error, "Couldn't save."), "error");
  setMsg(els.profileMsg, "Saved.", "ok");
});

els.logoutBtn.addEventListener("click", logout);

els.recoveryForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = els.newPassword.value;
  if (password.length < 6) return setMsg(els.recoveryMsg, "Use at least 6 characters.", "error");
  setBusy(els.recoveryBtn, true);
  const { error } = await supabase.auth.updateUser({ password });
  setBusy(els.recoveryBtn, false);
  if (error) return setMsg(els.recoveryMsg, friendlyError(error, "Couldn't update the password."), "error");
  recovering = false;
  els.newPassword.value = "";
  const { data } = await supabase.auth.getSession();
  await renderSession(data.session);
  if (currentUser) setMsg(els.profileMsg, "Password updated.", "ok");
});

/* ---------------- session wiring ---------------- */
const { data: { session } } = await supabase.auth.getSession();
renderSession(session);

supabase.auth.onAuthStateChange((event, newSession) => {
  if (event === "PASSWORD_RECOVERY") {
    recovering = true;
    currentUser = newSession?.user ?? null;
    renderHeader(currentUser);
    showView("recovery");
    els.newPassword.focus();
    return;
  }
  if (event === "SIGNED_OUT") recovering = false;
  renderSession(newSession);
});

// Clean ?code=… from the URL after a reset/confirm redirect (session is already stored).
if (window.location.search.includes("code=")) {
  window.history.replaceState({}, "", window.location.pathname);
}
