// Webshop account UI. Talks to the account API on the Render backend
// (custom users table in Supabase Postgres, bcrypt password hashes,
// e-mail via Resend). No Supabase Auth involved.

const cfg = window.WEBSHOP_CONFIG;
const API_BASE = (cfg.apiBase || "").replace(/\/$/, "");
const AUTH_BASE = `${API_BASE}/api/auth`;
const TOKEN_KEY = "webshop_session_token";

const $ = (id) => document.getElementById(id);
const bind = (el, event, fn) => { if (el) el.addEventListener(event, fn); };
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
  accountName: $("accountName"), accountEmail: $("accountEmail"), profileForm: $("profileForm"),
  displayName: $("displayName"), saveProfileBtn: $("saveProfileBtn"),
  memberSince: $("memberSince"), profileMsg: $("profileMsg"), logoutBtn: $("logoutBtn"),
  changePwForm: $("changePwForm"), currentPassword: $("currentPassword"),
  newPassword2: $("newPassword2"), changePwBtn: $("changePwBtn"), changePwMsg: $("changePwMsg"),
  recoveryForm: $("recoveryForm"), newPassword: $("newPassword"),
  recoveryBtn: $("recoveryBtn"), recoveryMsg: $("recoveryMsg"),
  roleBadge: $("roleBadge"), ownerPanel: $("ownerPanel"),
  usersList: $("usersList"), usersMsg: $("usersMsg"),
  ownerAddProduct: $("ownerAddProduct"), addProductForm: $("addProductForm"),
  productName: $("productName"), productPrice: $("productPrice"), productGrams: $("productGrams"),
  productThumbnail: $("productThumbnail"), variantRows: $("variantRows"),
  addVariantBtn: $("addVariantBtn"), addProductBtn: $("addProductBtn"),
  shopMsg: $("shopMsg"), shopEmpty: $("shopEmpty"), productGrid: $("productGrid"),
  productFile: $("productFile"), productFileInfo: $("productFileInfo"),
  orderMsg: $("orderMsg"), creditsAmount: $("creditsAmount"),
  cartSection: $("cartSection"), cartItems: $("cartItems"), cartEmpty: $("cartEmpty"),
  cartTotal: $("cartTotal"), cartMsg: $("cartMsg"), cartCount: $("cartCount"), cartCreditsHint: $("cartCreditsHint"),
  cartNavLink: $("cartNavLink"), checkoutBtn: $("checkoutBtn"), clearCartBtn: $("clearCartBtn"),
  cartLoginPrompt: $("cartLoginPrompt"),
  myOrdersList: $("myOrdersList"), ownerOrdersList: $("ownerOrdersList"),
  ownerOrdersMsg: $("ownerOrdersMsg"), printQueueList: $("printQueueList"),
  shopFilamentUrl: $("shopFilamentUrl"), verifyFilamentBtn: $("verifyFilamentBtn"),
  verifyResult: $("verifyResult"), verifySwatch: $("verifySwatch"),
  verifyText: $("verifyText"), verifyMeta: $("verifyMeta"),
  confirmAddFilamentBtn: $("confirmAddFilamentBtn"), cancelVerifyBtn: $("cancelVerifyBtn"),
  shopStockList: $("shopStockList"),
  shopFilamentCount: $("shopFilamentCount"),
  saveShopFilamentsBtn: $("saveShopFilamentsBtn"), shopFilamentsMsg: $("shopFilamentsMsg"),
};

let currentUser = null;
let resetToken = "";
let shopFilamentEntries = [];
let creditsBalance = 0;

const slugify = (name) => String(name || "").toLowerCase().normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const productUrl = (product) => `/product/${slugify(product.name)}`;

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
  if (!el) return;
  el.textContent = text;
  el.className = `auth-msg ${kind}`;
}

function showView(view) {
  if (els.authView) els.authView.hidden = view !== "auth";
  if (els.accountView) els.accountView.hidden = view !== "account";
  if (els.recoveryView) els.recoveryView.hidden = view !== "recovery";
}

function renderHeader(user) {
  els.headerAccount.replaceChildren();
  if (!user) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "header-btn";
    btn.textContent = "Log in";
    btn.addEventListener("click", () => {
      if (els.loginEmail) {
        $("account")?.scrollIntoView({ behavior: "smooth", block: "start" });
        els.loginEmail.focus();
      } else {
        window.location.href = "account.html";
      }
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
  if (els.accountName) els.accountName.textContent = user.display_name || "Your account";
  if (els.accountEmail) els.accountEmail.textContent = user.email;
  if (els.displayName) els.displayName.value = user.display_name || "";
  if (els.memberSince) els.memberSince.textContent = user.created_at
    ? `Member since ${new Date(user.created_at).toLocaleDateString("en-GB", {
        day: "numeric", month: "long", year: "numeric",
      })}`
    : "";
  const isOwner = user.role === "owner";
  if (els.roleBadge) {
    els.roleBadge.textContent = isOwner ? "Owner" : "Member";
    els.roleBadge.classList.toggle("is-owner", isOwner);
  }
  if (els.ownerPanel) els.ownerPanel.hidden = !isOwner;
  if (els.ownerAddProduct) els.ownerAddProduct.hidden = !isOwner;
  loadProducts().catch(() => {});
  loadCart().catch(() => {});
  loadMyOrders().catch(() => {});
  if (isOwner) {
    loadUsers().catch(() => {});
    loadOwnerOrders().catch(() => {});
    loadPrintQueue().catch(() => {});
    loadShopFilaments().catch(() => {});
  }
}

/* ---------------- owner: user roles ---------------- */

async function loadUsers() {
  if (!els.usersList) return;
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
      (u.email_verified_at ? "" : " · unconfirmed") +
      ` · ${formatPrice(u.credits_cents || 0)} credits`;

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

    const creditsInput = document.createElement("input");
    creditsInput.type = "number";
    creditsInput.className = "credits-input";
    creditsInput.min = "0";
    creditsInput.step = "0.01";
    creditsInput.inputMode = "decimal";
    creditsInput.placeholder = "€ top-up";
    creditsInput.setAttribute("aria-label", `Credit amount in euros for ${u.email}`);
    const creditsBtn = document.createElement("button");
    creditsBtn.type = "button";
    creditsBtn.className = "ghost-btn";
    creditsBtn.textContent = "Add credits";
    creditsBtn.addEventListener("click", () => addUserCredits(u, creditsInput, creditsBtn, 1));
    const removeCreditsBtn = document.createElement("button");
    removeCreditsBtn.type = "button";
    removeCreditsBtn.className = "ghost-btn";
    removeCreditsBtn.textContent = "Remove credits";
    removeCreditsBtn.addEventListener("click", () => addUserCredits(u, creditsInput, removeCreditsBtn, -1));

    row.append(label, creditsInput, creditsBtn, removeCreditsBtn, select);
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

async function addUserCredits(user, input, btn, sign = 1) {
  const amount = Number(input.value);
  if (!Number.isFinite(amount) || amount <= 0) {
    return setMsg(els.usersMsg, "Enter a credit amount in euros (above 0).", "error");
  }
  btn.disabled = true;
  setMsg(els.usersMsg, sign < 0 ? "Removing credits…" : "Adding credits…");
  try {
    const data = await api(`/users/${encodeURIComponent(user.id)}/credits`, {
      method: "PATCH",
      auth: true,
      body: { delta_cents: sign * Math.round(amount * 100) },
    });
    setMsg(els.usersMsg, `${data.user.email} now has ${formatPrice(data.user.credits_cents)} in credits.`, "ok");
    input.value = "";
    await loadUsers().catch(() => {});
    if (currentUser?.id === user.id) loadMyOrders().catch(() => {});
  } catch (err) {
    setMsg(els.usersMsg, err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

function renderSignedOut() {
  currentUser = null;
  renderHeader(null);
  showView("auth");
  if (els.ownerAddProduct) els.ownerAddProduct.hidden = true;
  renderCart({ items: [], item_count: 0, total_cents: 0 });
}

/* ---------------- shop: products ---------------- */

const formatPrice = (cents) =>
  new Intl.NumberFormat("nl-BE", { style: "currency", currency: "EUR" }).format(cents / 100);

async function fetchProducts() {
  const res = await fetch(`${API_BASE}/api/products`);
  if (!res.ok) throw new Error("Couldn't load the shop.");
  return (await res.json()).products || [];
}

function renderProducts(products) {
  if (!els.productGrid) return;
  els.productGrid.replaceChildren();
  els.shopEmpty.hidden = products.length > 0;
  for (const p of products) {
    const card = document.createElement("article");
    card.className = "product-card";

    let thumbImg = null;
    let thumbPlaceholderEl = null;
    if (p.has_file) {
      // Live 3D preview thumbnail for everyone (generated below, colours follow the selects).
      thumbImg = document.createElement("img");
      thumbImg.className = "product-thumb thumb-preview";
      thumbImg.alt = p.name;
      thumbImg.hidden = true;
      thumbPlaceholderEl = thumbPlaceholder(p.name);
      card.append(thumbPlaceholderEl, thumbImg);
    } else if (p.thumbnail_url) {
      const img = document.createElement("img");
      img.className = "product-thumb";
      img.src = p.thumbnail_url;
      img.alt = p.name;
      img.loading = "lazy";
      img.addEventListener("error", () => img.replaceWith(thumbPlaceholder(p.name)));
      card.append(img);
    } else {
      card.append(thumbPlaceholder(p.name));
    }

    const body = document.createElement("div");
    body.className = "product-body";
    const name = document.createElement("h3");
    name.className = "product-name";
    name.textContent = p.name;
    const price = document.createElement("p");
    price.className = "product-price";
    price.textContent = p.two_parts && p.price_other_cents !== null && p.price_other_cents !== undefined
      ? `${formatPrice(p.price_cents)} – ${formatPrice(p.price_other_cents)}`
      : formatPrice(p.price_cents);

    const swatches = document.createElement("div");
    swatches.className = "product-swatches";
    let totalStock = 0;
    for (const v of p.variants) {
      const available = availableForVariant(p, v);
      totalStock += available;
      const dot = document.createElement("span");
      dot.className = "product-swatch";
      dot.style.background = v.color_hex;
      dot.title = `${v.color_name} — ${available} in stock`;
      dot.setAttribute("aria-label", `${v.color_name}, ${available} in stock`);
      swatches.append(dot);
    }

    const stock = document.createElement("p");
    stock.className = "product-stock" + (totalStock === 0 ? " out" : "");
    stock.textContent = totalStock === 0 ? "Out of stock" : `In stock (${totalStock})`;

    if (p.two_parts) {
      body.append(name, price);
    } else {
      body.append(name, price, swatches, stock);
    }

    if (p.grams > 0) {
      const grams = document.createElement("p");
      grams.className = "product-stock";
      grams.textContent = `${p.grams} g per item`;
      body.append(grams);
    }

    if (p.has_file) {
      const preview = document.createElement("a");
      preview.className = "preview-link";
      preview.href = productUrl(p);
      preview.textContent = "View in 3D";
      body.append(preview);
    }

    if (currentUser) {
      if (p.two_parts) {
        if (shopFilamentEntries.some(isPurchasableFilamentEntry)) body.append(twoPartControls(p));
        else {
          const hint = document.createElement("p");
          hint.className = "product-stock";
          hint.textContent = "Temporarily unavailable in colour.";
          body.append(hint);
        }
      } else {
        body.append(orderControls(p));
      }
    } else {
      const hint = document.createElement("p");
      hint.className = "product-stock";
      hint.textContent = "Log in to add to your cart.";
      body.append(hint);
    }

    card.append(body);
    els.productGrid.append(card);

    if (thumbImg) {
      observeThumb(card, () => scheduleThumb(p, card, thumbImg, thumbPlaceholderEl));
      let thumbTimer = null;
      card.addEventListener("change", () => {
        clearTimeout(thumbTimer);
        thumbTimer = setTimeout(() => scheduleThumb(p, card, thumbImg, null), 250);
      });
    }
  }
}

/* ---- generated 3D thumbnails (one shared renderer, snapshots per product) ---- */

const DEFAULT_FINISH = { roughness: 0.48, metalness: 0, clearcoat: 0.18, transmission: 0 };
let threeLib = null, model3dLib = null, thumbGl = null;
let thumbGlPromise = null;
const modelTemplateCache = new Map();

function ensureThumbGl() {
  if (thumbGl) return Promise.resolve(thumbGl);
  if (thumbGlPromise) return thumbGlPromise;
  thumbGlPromise = initThumbGl().catch((e) => { thumbGlPromise = null; throw e; });
  return thumbGlPromise;
}

async function initThumbGl() {
  threeLib = await import("three");
  model3dLib = await import("./model3d.js");
  const { RoomEnvironment } = await import("three/addons/environments/RoomEnvironment.js");
  const renderer = new threeLib.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(480, 360);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = threeLib.PCFSoftShadowMap;
  renderer.toneMapping = threeLib.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  renderer.outputColorSpace = threeLib.SRGBColorSpace;
  const envTex = new threeLib.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  thumbGl = { renderer, envTex };
  return thumbGl;
}

function getModelTemplate(product) {
  if (modelTemplateCache.has(product.id)) return modelTemplateCache.get(product.id);
  const promise = loadModelTemplate(product);
  modelTemplateCache.set(product.id, promise);
  return promise;
}

async function loadModelTemplate(product) {
  const headers = {};
  if (getToken()) headers.Authorization = `Bearer ${getToken()}`;
  const res = await fetch(`${API_BASE}/api/products/${encodeURIComponent(product.id)}/file`, { headers });
  if (!res.ok) throw new Error("Couldn't load the model file.");
  const buffer = await res.arrayBuffer();
  const object = await model3dLib.loadModelFromBuffer(buffer, product.file_format);
  const dummy = model3dLib.makeFilamentMaterial("#888888");
  model3dLib.prepareModel(object, product.two_parts ? [dummy, dummy.clone()] : [dummy], !!product.two_parts);
  const geometries = [];
  object.traverse((child) => { if (child.isMesh) geometries.push(child.geometry); });
  const bounds = model3dLib.modelBounds(object);
  const template = {
    geometries,
    center: bounds.center,
    minY: bounds.box.min.y,
    sizeY: bounds.size.y,
    radius: bounds.radius,
  };
  return template;
}

function filamentForColorName(colorName) {
  return shopFilamentEntries.find(
    (f) => String(f.name).toLowerCase() === String(colorName || "").trim().toLowerCase(),
  ) || null;
}

// How many of this item can still be made: filament stock (g) / grams per item.
// Falls back to variant stock for untracked colours / products without grams.
function availableForVariant(product, variant) {
  if (!variant) return 0;
  const grams = Number(product.grams || 0);
  if (grams > 0) {
    const f = filamentForColorName(variant.color_name);
    if (f && f.purchasable === false) return 0;
    if (f && typeof f.stock_grams === "number") return Math.floor(f.stock_grams / grams);
    if (f && typeof f.stock_kg === "number") return Math.floor((f.stock_kg * 1000) / grams);
  }
  return variant.stock || 0;
}

function colorsForProduct(product, card) {
  if (product.two_parts) {
    const selects = [...card.querySelectorAll(".two-part-controls select.order-variant")];
    if (selects.length < 2) {
      // Logged out: no selects — preview with the first shop filaments.
      const entries = shopFilamentEntries.slice(0, 2);
      const fill = entries.length ? entries : [{ hex: "#888888", finish: DEFAULT_FINISH }];
      return [fill[0], fill[1] || fill[0]].map((f) => ({ hex: f.hex, finish: f.finish || DEFAULT_FINISH }));
    }
    return selects.map((sel) => {
      const [lineId, ...rest] = sel.value.split("|");
      const name = rest.join("|");
      const entry = shopFilamentEntries.find((f) => f.line_id === lineId && f.name === name);
      return entry ? { hex: entry.hex, finish: entry.finish } : { hex: "#888888", finish: DEFAULT_FINISH };
    });
  }
  const sel = card.querySelector(".order-controls select.order-variant");
  const variant =
    product.variants.find((v) => v.id === sel?.value) ||
    product.variants.find((v) => availableForVariant(product, v) > 0) ||
    product.variants[0];
  if (!variant) return [{ hex: "#888888", finish: DEFAULT_FINISH }];
  const entry = shopFilamentEntries.find(
    (f) => f.name.toLowerCase() === String(variant.color_name).toLowerCase(),
  );
  return [{ hex: variant.color_hex, finish: entry ? entry.finish : DEFAULT_FINISH }];
}

async function renderThumb(product, card, img, placeholderEl) {
  const { renderer, envTex } = await ensureThumbGl();
  const THREE3 = threeLib;
  const template = await getModelTemplate(product);
  const colors = colorsForProduct(product, card);

  const scene = new THREE3.Scene();
  scene.environment = envTex;
  const group = new THREE3.Group();
  for (const geometry of template.geometries) {
    const mats = colors.map((c) => {
      const m = model3dLib.makeFilamentMaterial(c.hex);
      model3dLib.applyFinish(m, c.hex, c.finish || DEFAULT_FINISH);
      return m;
    });
    const mesh = new THREE3.Mesh(geometry, product.two_parts && mats.length === 2 ? mats : mats[0]);
    mesh.position.set(-template.center.x, -template.minY, -template.center.z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  scene.add(group);

  const key = new THREE3.DirectionalLight(0xffffff, 1.35);
  key.position.set(template.radius * 1.4, template.radius * 2.4, template.radius * 1.5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  const sc = key.shadow.camera;
  const s = template.radius * 1.7;
  sc.left = -s; sc.right = s; sc.top = s; sc.bottom = -s; sc.near = 1; sc.far = template.radius * 10;
  key.target.position.set(0, template.sizeY / 2, 0);
  scene.add(key, key.target);
  scene.add(new THREE3.AmbientLight(0xffffff, 0.25));

  const ground = new THREE3.Mesh(
    new THREE3.PlaneGeometry(template.radius * 12, template.radius * 12),
    new THREE3.ShadowMaterial({ opacity: 0.25 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  scene.add(ground);

  const camera = new THREE3.PerspectiveCamera(38, 480 / 360, Math.max(template.radius / 100, 0.05), template.radius * 120);
  const dir = new THREE3.Vector3(1, 0.62, 1.3).normalize();
  camera.position.copy(dir.multiplyScalar(template.radius * 3.1));
  camera.lookAt(0, template.sizeY / 2, 0);

  renderer.render(scene, camera);
  img.src = renderer.domElement.toDataURL("image/png");
  img.hidden = false;
  if (placeholderEl) placeholderEl.hidden = true;
}

let thumbObserver = null;
function observeThumb(card, run) {
  if (!("IntersectionObserver" in window)) { run(); return; }
  if (!thumbObserver) {
    thumbObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          thumbObserver.unobserve(e.target);
          e.target._thumbRun?.();
        }
      }
    }, { rootMargin: "600px 0px" });
  }
  card._thumbRun = run;
  thumbObserver.observe(card);
}

function scheduleThumb(product, card, img, placeholderEl) {
  // Parallel: template fetch/parse for every card overlaps; renderThumb's
  // render+snapshot tail is synchronous, so sharing one renderer is safe.
  ensureThumbGl()
    .then(() => getModelTemplate(product))
    .then(() => renderThumb(product, card, img, placeholderEl))
    .catch((e) => console.warn("thumbnail render failed", e));
}

function thumbPlaceholder(name) {
  const div = document.createElement("div");
  div.className = "product-thumb-placeholder";
  div.textContent = (name.trim()[0] || "?").toUpperCase();
  div.setAttribute("aria-hidden", "true");
  return div;
}

async function loadProducts() {
  try {
    renderProducts(await fetchProducts());
  } catch (err) {
    if (els.shopEmpty) {
      els.shopEmpty.hidden = false;
      els.shopEmpty.textContent = err.message;
    }
  }
}

function orderControls(product) {
  const wrap = document.createElement("div");
  wrap.className = "order-controls";

  const select = document.createElement("select");
  select.className = "order-variant";
  select.setAttribute("aria-label", `Colour for ${product.name}`);
  for (const v of product.variants) {
    const available = availableForVariant(product, v);
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = `${v.color_name} — ${available} in stock`;
    opt.disabled = available === 0;
    select.append(opt);
  }
  select.disabled = product.variants.length === 0
    || product.variants.every((v) => availableForVariant(product, v) === 0);

  const qty = document.createElement("input");
  qty.type = "number";
  qty.className = "order-qty";
  qty.min = "1";
  qty.step = "1";
  qty.value = "1";
  qty.setAttribute("aria-label", "Quantity");

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "primary-btn order-btn";
  btn.textContent = "Add to cart";
  btn.disabled = select.disabled;
  btn.addEventListener("click", () => addToCart(product, select, qty, btn));

  wrap.append(select, qty, btn);
  return wrap;
}

function twoPartControls(product) {
  const wrap = document.createElement("div");
  wrap.className = "two-part-controls";

  const selects = [];
  for (let i = 0; i < 2; i++) {
    const label = document.createElement("label");
    label.className = "part-label";
    label.textContent = `Part ${i + 1} colour`;
    const select = document.createElement("select");
    select.className = "order-variant";
    select.setAttribute("aria-label", `Part ${i + 1} colour for ${product.name}`);
    shopFilamentEntries.filter(isPurchasableFilamentEntry).forEach((f, idx) => {
      const opt = document.createElement("option");
      opt.value = `${f.line_id}|${f.name}`;
      opt.textContent = `${f.line_name} ${f.name}`;
      if (idx === i) opt.selected = true;
      select.append(opt);
    });
    label.append(select);
    wrap.append(label);
    selects.push(select);
  }

  const priceInfo = document.createElement("p");
  priceInfo.className = "product-stock";
  const updatePrice = () => {
    const allBasic = selects.every((s) => s.value.startsWith("pla-basic|"));
    const unit = allBasic ? product.price_cents : product.price_other_cents;
    priceInfo.textContent = `${formatPrice(unit)}${allBasic ? " (Basic)" : " (Premium filament)"}`;
  };
  selects.forEach((s) => s.addEventListener("change", updatePrice));
  updatePrice();

  const row = document.createElement("div");
  row.className = "order-controls";
  const qty = document.createElement("input");
  qty.type = "number";
  qty.className = "order-qty";
  qty.min = "1";
  qty.step = "1";
  qty.value = "1";
  qty.setAttribute("aria-label", "Quantity");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "primary-btn order-btn";
  btn.textContent = "Add to cart";
  btn.addEventListener("click", () => addTwoPartToCart(product, selects, qty, btn));
  row.append(qty, btn);
  wrap.append(priceInfo, row);
  return wrap;
}

async function addTwoPartToCart(product, selects, qtyInput, btn) {
  const quantity = Number(qtyInput.value);
  const parts = selects.map((sel) => {
    const [lineId, ...rest] = sel.value.split("|");
    return { lineId, colorName: rest.join("|") };
  });
  setBusy(btn, true);
  try {
    const data = await ordersFetch("POST", "/api/cart/items", { productId: product.id, quantity, parts });
    setMsg(
      els.orderMsg,
      `Added ${quantity} × ${product.name} (${parts[0].colorName} + ${parts[1].colorName}) to your cart.`,
      "ok",
    );
    renderCart(data.cart);
  } catch (err) {
    setMsg(els.orderMsg, err.message, "error");
  } finally {
    setBusy(btn, false);
  }
}

async function loadShopFilamentEntries() {
  try {
    const res = await fetch(`${API_BASE}/api/shop-filaments`);
    const data = await res.json().catch(() => ({}));
    shopFilamentEntries = data.filaments || [];
  } catch {
    shopFilamentEntries = [];
  }
}

async function ordersFetch(method, path, body, extraHeaders = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getToken()}`,
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

async function addToCart(product, select, qtyInput, btn) {
  const quantity = Number(qtyInput.value);
  const variant = product.variants.find((v) => v.id === select.value);
  setBusy(btn, true);
  try {
    const data = await ordersFetch("POST", "/api/cart/items", {
      productId: product.id,
      variantId: select.value,
      quantity,
    });
    setMsg(
      els.orderMsg,
      `Added ${quantity} × ${product.name} (${variant?.color_name || ""}) to your cart.`,
      "ok",
    );
    renderCart(data.cart);
  } catch (err) {
    setMsg(els.orderMsg, err.message, "error");
  } finally {
    setBusy(btn, false);
  }
}

/* ---------------- shopping cart ---------------- */

let pendingCheckoutKey = null;

function cartItemLabel(item) {
  return item.kind === "two_part"
    ? `${item.product_name} · ${item.part1_name} + ${item.part2_name}`
    : `${item.product_name} · ${item.color_name || ""}`;
}

function renderCart(cart) {
  const items = cart?.items || [];
  const count = cart?.item_count ?? items.reduce((sum, i) => sum + i.quantity, 0);
  if (els.cartCount) els.cartCount.textContent = String(count);
  if (els.cartNavLink) els.cartNavLink.hidden = !currentUser;
  if (els.cartSection) els.cartSection.hidden = !currentUser;
  if (els.cartLoginPrompt) els.cartLoginPrompt.hidden = !!currentUser;
  if (!els.cartItems) return;
  els.cartItems.replaceChildren();
  els.cartEmpty.hidden = items.length > 0;
  if (els.cartTotal) els.cartTotal.textContent = formatPrice(cart?.total_cents || 0);
  const totalCents = cart?.total_cents || 0;
  const enoughCredits = creditsBalance >= totalCents;
  if (els.checkoutBtn) els.checkoutBtn.disabled = !items.length || items.some((i) => i.unavailable) || !enoughCredits;
  els.cartCreditsHint.textContent = items.length
    ? enoughCredits
      ? `Your credits: ${formatPrice(creditsBalance)}`
      : `Not enough credits: you have ${formatPrice(creditsBalance)}, this cart costs ${formatPrice(totalCents)}. Ask an owner to top you up.`
    : "";
  if (els.clearCartBtn) els.clearCartBtn.disabled = !items.length;

  for (const item of items) {
    const row = document.createElement("div");
    row.className = "cart-row";

    const label = document.createElement("span");
    label.className = "user-label";
    label.textContent = `${cartItemLabel(item)} × ${item.quantity}`;
    if (item.unavailable) label.textContent += " — unavailable";

    const price = document.createElement("span");
    price.className = "cart-line-price";
    price.textContent = item.line_total_cents == null ? "—" : formatPrice(item.line_total_cents);

    const qtyWrap = document.createElement("span");
    qtyWrap.className = "cart-qty";
    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "ghost-btn cart-qty-btn";
    minus.textContent = "−";
    minus.setAttribute("aria-label", `Decrease quantity of ${item.product_name}`);
    minus.addEventListener("click", () => patchCartItem(item.id, item.quantity - 1));
    const qtyLabel = document.createElement("span");
    qtyLabel.textContent = String(item.quantity);
    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "ghost-btn cart-qty-btn";
    plus.textContent = "+";
    plus.setAttribute("aria-label", `Increase quantity of ${item.product_name}`);
    plus.addEventListener("click", () => patchCartItem(item.id, item.quantity + 1));
    qtyWrap.append(minus, qtyLabel, plus);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost-btn cart-qty-btn";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => patchCartItem(item.id, 0));

    row.append(label, price, qtyWrap, remove);
    els.cartItems.append(row);
  }
}

async function loadCart() {
  if (!currentUser) {
    renderCart({ items: [], item_count: 0, total_cents: 0 });
    return;
  }
  const data = await ordersFetch("GET", "/api/cart");
  renderCart(data.cart);
}

async function patchCartItem(itemId, quantity) {
  setBusy(els.checkoutBtn, true);
  try {
    const data = await ordersFetch("PATCH", `/api/cart/items/${encodeURIComponent(itemId)}`, { quantity });
    renderCart(data.cart);
    setMsg(els.cartMsg, "");
  } catch (err) {
    setMsg(els.cartMsg, err.message, "error");
  } finally {
    setBusy(els.checkoutBtn, false);
  }
}

async function checkoutCart() {
  if (!pendingCheckoutKey) {
    pendingCheckoutKey = window.crypto?.randomUUID
      ? window.crypto.randomUUID()
      : `checkout-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
  setBusy(els.checkoutBtn, true);
  setMsg(els.cartMsg, "Placing your order…");
  try {
    const data = await ordersFetch(
      "POST", "/api/cart/checkout", {},
      { "Idempotency-Key": pendingCheckoutKey },
    );
    pendingCheckoutKey = null;
    renderCart(data.cart);
    const orderCount = data.orders?.length || 0;
    setMsg(
      els.cartMsg,
      `Order placed — ${orderCount} item${orderCount === 1 ? "" : "s"} paid with your credits (${formatPrice(data.total_cents || 0)}).`,
      "ok",
    );
    setMsg(els.orderMsg, "Order placed. See “Your orders” below.", "ok");
    await loadProducts().catch(() => {});
    await loadMyOrders().catch(() => {});
    if (currentUser?.role === "owner") {
      await loadOwnerOrders().catch(() => {});
      await loadPrintQueue().catch(() => {});
    }
  } catch (err) {
    setMsg(els.cartMsg, err.message, "error");
  } finally {
    setBusy(els.checkoutBtn, false);
  }
}

bind(els.checkoutBtn, "click", checkoutCart);
bind(els.clearCartBtn, "click", async () => {
  setBusy(els.clearCartBtn, true);
  try {
    const data = await ordersFetch("DELETE", "/api/cart");
    renderCart(data.cart);
    setMsg(els.cartMsg, "Cart cleared.");
  } catch (err) {
    setMsg(els.cartMsg, err.message, "error");
  } finally {
    setBusy(els.clearCartBtn, false);
  }
});

/* ---------------- orders in the account view ---------------- */

const statusLabel = (s) => s[0].toUpperCase() + s.slice(1);

function statusBadge(status, kind = "") {
  const badge = document.createElement("span");
  badge.className = `status-badge status-${status}` + (kind ? ` status-${kind}` : "");
  badge.textContent = statusLabel(status);
  return badge;
}

const fulfilmentOf = (order) => order.fulfilment_status
  || (order.status === "cancelled" ? "cancelled" : "queued");
const paymentOf = (order) => order.payment_status
  || (order.status === "paid" ? "paid" : order.status === "cancelled" ? "waived" : "unpaid");

function fulfillmentBadge(order) {
  return statusBadge(fulfilmentOf(order), "fulfilment");
}

function paymentBadge(order) {
  return statusBadge(paymentOf(order), "payment");
}

function orderStatusSelect(order, kind, options, current) {
  const select = document.createElement("select");
  select.className = "role-select";
  select.setAttribute("aria-label", `${kind === "fulfilment" ? "Fulfilment" : "Payment"} status for order of ${order.product_name}`);
  for (const value of options) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = statusLabel(value);
    if (current === value) opt.selected = true;
    select.append(opt);
  }
  select.disabled = fulfilmentOf(order) === "cancelled";
  select.addEventListener("change", () => setOrderField(order, kind, select));
  return select;
}

function orderRow(order, { withBuyer = false, statusSelect = false } = {}) {
  const row = document.createElement("div");
  row.className = "order-row";

  const label = document.createElement("span");
  label.className = "user-label";
  label.textContent =
    (withBuyer && order.buyer_email ? `${order.buyer_email} · ` : "") +
    (order.part1_name
      ? `${order.product_name} · ${order.part1_name} + ${order.part2_name} × ${order.quantity} — ${formatPrice(order.total_cents)}`
      : `${order.product_name} · ${order.color_name} × ${order.quantity} — ${formatPrice(order.total_cents)}`);

  row.append(label);
  if (statusSelect) {
    row.append(
      orderStatusSelect(order, "fulfilment", ["queued", "printing", "ready", "collected", "cancelled"], fulfilmentOf(order)),
      orderStatusSelect(order, "payment", ["unpaid", "paid", "waived"], paymentOf(order)),
    );
  } else {
    row.append(fulfillmentBadge(order), paymentBadge(order));
  }
  return row;
}

async function loadMyOrders() {
  if (!els.myOrdersList) return;
  if (!currentUser) return;
  const data = await ordersFetch("GET", "/api/orders");
  creditsBalance = data.credits_cents || 0;
  if (els.creditsAmount) els.creditsAmount.textContent = formatPrice(creditsBalance);
  els.myOrdersList.replaceChildren();
  if (!data.orders.length) {
    const p = document.createElement("p");
    p.className = "muted small";
    p.textContent = "No orders yet.";
    els.myOrdersList.append(p);
    loadCart().catch(() => {});
    return;
  }
  for (const order of data.orders) els.myOrdersList.append(orderRow(order));
  loadCart().catch(() => {});
}

async function loadOwnerOrders() {
  if (!els.ownerOrdersList) return;
  const data = await ordersFetch("GET", "/api/orders");
  els.ownerOrdersList.replaceChildren();
  if (!data.orders.length) {
    const p = document.createElement("p");
    p.className = "muted small";
    p.textContent = "No orders yet.";
    els.ownerOrdersList.append(p);
    return;
  }
  for (const order of data.orders) {
    els.ownerOrdersList.append(orderRow(order, { withBuyer: true, statusSelect: true }));
  }
}

async function loadPrintQueue() {
  if (!els.printQueueList) return;
  const data = await ordersFetch("GET", "/api/orders/print-queue");
  els.printQueueList.replaceChildren();
  if (!data.groups.length) {
    const p = document.createElement("p");
    p.className = "muted small";
    p.textContent = "Nothing to print right now.";
    els.printQueueList.append(p);
    return;
  }
  for (const g of data.groups) {
    const box = document.createElement("div");
    box.className = "print-group";

    const head = document.createElement("div");
    head.className = "print-group-head";
    const dot = document.createElement("span");
    dot.className = "shop-dot";
    if (g.color_hex) dot.style.background = g.color_hex;
    const name = document.createElement("p");
    name.className = "now-name";
    name.textContent = g.line_name ? `${g.line_name} ${g.color_name}` : g.color_name;
    const total = document.createElement("span");
    total.className = "print-total";
    total.textContent = `${g.total_grams} g`;
    head.append(dot, name, total);
    box.append(head);

    for (const item of g.items) {
      const row = document.createElement("div");
      row.className = "print-item";
      const label = document.createElement("span");
      label.textContent =
        `${item.quantity}× ${item.product_name}` +
        (item.part ? ` — ${item.part}` : "") +
        ` · ${item.buyer_email} (${item.fulfilment_status || item.status})`;
      const grams = document.createElement("span");
      grams.className = "grams";
      grams.textContent = `${item.grams} g`;
      row.append(label, grams);
      box.append(row);
    }
    els.printQueueList.append(box);
  }
}

async function setOrderField(order, kind, select) {
  const body = kind === "fulfilment"
    ? { fulfilment_status: select.value }
    : { payment_status: select.value };
  select.disabled = true;
  setMsg(els.ownerOrdersMsg, "Saving…");
  try {
    await ordersFetch("PATCH", `/api/orders/${encodeURIComponent(order.id)}`, body);
    setMsg(els.ownerOrdersMsg, `Order for ${order.product_name} updated.`, "ok");
    await loadOwnerOrders().catch(() => {});
    await loadPrintQueue().catch(() => {});
    await loadMyOrders().catch(() => {});
    await loadProducts().catch(() => {});
  } catch (err) {
    setMsg(els.ownerOrdersMsg, err.message, "error");
    select.disabled = false;
    select.value = kind === "fulfilment" ? fulfilmentOf(order) : paymentOf(order);
  }
}

/* ---------------- shop: add item (owner only) ---------------- */

function addVariantRow({ colorName = "", colorHex = "#888888", stock = 10 } = {}) {
  if (!els.variantRows) return;
  const row = document.createElement("div");
  row.className = "variant-row";

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "variant-color-name";
  nameInput.placeholder = "Colour e.g. Red";
  nameInput.maxLength = 60;
  nameInput.value = colorName;
  nameInput.setAttribute("aria-label", "Colour name");

  const hexInput = document.createElement("input");
  hexInput.type = "color";
  hexInput.className = "variant-color-hex";
  hexInput.value = /^#[0-9a-f]{6}$/i.test(colorHex) ? colorHex : "#888888";
  hexInput.setAttribute("aria-label", "Colour");

  const stockInput = document.createElement("input");
  stockInput.type = "number";
  stockInput.className = "variant-stock";
  stockInput.min = "0";
  stockInput.step = "1";
  stockInput.value = String(stock);
  stockInput.setAttribute("aria-label", "Stock");

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "variant-remove";
  removeBtn.textContent = "×";
  removeBtn.setAttribute("aria-label", "Remove variant");
  removeBtn.addEventListener("click", () => {
    if (els.variantRows.children.length <= 1) {
      setMsg(els.shopMsg, "An item needs at least one colour variant.", "error");
      return;
    }
    row.remove();
  });

  row.append(nameInput, hexInput, stockInput, removeBtn);
  els.variantRows.append(row);
  return row;
}

function readVariantRows() {
  return [...els.variantRows.querySelectorAll(".variant-row")].map((row) => ({
    colorName: row.querySelector(".variant-color-name").value.trim(),
    colorHex: row.querySelector(".variant-color-hex").value,
    stock: Number(row.querySelector(".variant-stock").value),
  }));
}

bind(els.addVariantBtn, "click", () => addVariantRow());

bind(els.productFile, "change", () => {
  const file = els.productFile.files[0];
  els.productFileInfo.textContent = file
    ? `${file.name} · ${(file.size / 1024).toFixed(0)} KB`
    : "No file chosen — members can't preview this item in 3D.";
});

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn't read the model file."));
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.readAsDataURL(file);
  });
}

bind(els.addProductForm, "submit", async (e) => {
  e.preventDefault();
  const payload = {
    name: els.productName.value.trim(),
    price: els.productPrice.value,
    grams: els.productGrams.value === "" ? 0 : Number(els.productGrams.value),
    thumbnailUrl: els.productThumbnail.value.trim(),
    variants: readVariantRows(),
  };
  const modelFile = els.productFile.files[0];
  if (modelFile) {
    payload.fileName = modelFile.name;
    try {
      payload.fileBase64 = await fileToBase64(modelFile);
    } catch (err) {
      setMsg(els.shopMsg, err.message, "error");
      return;
    }
  }
  setBusy(els.addProductBtn, true);
  setMsg(els.shopMsg, "Adding item…");
  try {
    const res = await fetch(`${API_BASE}/api/products`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${getToken()}`,
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't add the item.");
    setMsg(els.shopMsg, `Added “${data.product.name}”.`, "ok");
    els.addProductForm.reset();
    els.productFileInfo.textContent = "No file chosen — members can't preview this item in 3D.";
    els.variantRows.replaceChildren();
    addVariantRow();
    await loadProducts();
  } catch (err) {
    setMsg(els.shopMsg, err.message, "error");
  } finally {
    setBusy(els.addProductBtn, false);
  }
});

async function logout() {
  try { await api("/logout", { method: "POST", auth: true }); } catch { /* already gone */ }
  setToken("");
  renderSignedOut();
  loadProducts().catch(() => {});
}

/* ---------------- tabs ---------------- */
function selectTab(signup) {
  if (!els.tabLogin || !els.tabSignup) return;
  els.tabLogin.classList.toggle("active", !signup);
  els.tabSignup.classList.toggle("active", signup);
  els.tabLogin.setAttribute("aria-selected", String(!signup));
  els.tabSignup.setAttribute("aria-selected", String(signup));
  els.loginForm.hidden = signup;
  els.signupForm.hidden = !signup;
  setMsg(els.authMsg, "");
}
bind(els.tabLogin, "click", () => selectTab(false));
bind(els.tabSignup, "click", () => selectTab(true));

function setBusy(btn, busy) {
  btn.disabled = busy;
}

/* ---------------- forms ---------------- */
bind(els.signupForm, "submit", async (e) => {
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

bind(els.loginForm, "submit", async (e) => {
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

bind(els.resendBtn, "click", async () => {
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

bind(els.forgotBtn, "click", async () => {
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

bind(els.profileForm, "submit", async (e) => {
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

bind(els.changePwForm, "submit", async (e) => {
  e.preventDefault();
  if (els.newPassword2.value.length < 10) {
    return setMsg(els.changePwMsg, "Use at least 10 characters.", "error");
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

bind(els.logoutBtn, "click", logout);

bind(els.recoveryForm, "submit", async (e) => {
  e.preventDefault();
  if (els.newPassword.value.length < 10) {
    return setMsg(els.recoveryMsg, "Use at least 10 characters.", "error");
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

/* ---------------- owner: shop-wide filaments (URL only, double-verified) ---------------- */

let shopEntries = []; // {line_id, line_name, name, hex, finish, stock_kg}
let pendingVerified = null;

const FILAMENT_STATE_OPTIONS = [
  ["opened", "Opened"],
  ["closed_can_open", "Closed (can be opened)"],
  ["closed_wont_open", "Closed (won't open)"],
];

function isPurchasableFilamentEntry(f) {
  return f.purchasable !== false && f.state !== "closed_wont_open";
}

function shopFilamentPayload() {
  return shopEntries.map((f) => ({
    lineId: f.line_id,
    colorName: f.name,
    stock_kg: typeof f.stock_kg === "number" ? f.stock_kg : null,
    state: FILAMENT_STATE_OPTIONS.some(([v]) => v === f.state) ? f.state : "closed_can_open",
  }));
}

function renderShopFilamentRows() {
  if (!els.shopStockList) return;
  els.shopStockList.replaceChildren();
  for (const f of shopEntries) {
    const row = document.createElement("div");
    row.className = "shop-stock-row";

    const dot = document.createElement("span");
    dot.className = "shop-dot";
    dot.style.background = f.hex;

    const label = document.createElement("span");
    label.className = "user-label";
    const stateLabel = FILAMENT_STATE_OPTIONS.find(([v]) => v === f.state)?.[1] || "Closed (can be opened)";
    label.textContent = `${f.line_name} · ${f.name}${f.state === "closed_wont_open" ? " · not orderable" : ""}`;
    if (f.state === "closed_wont_open") dot.style.opacity = "0.35";

    const input = document.createElement("input");
    input.type = "number";
    input.className = "shop-stock-input";
    input.min = "0";
    input.step = "0.001";
    input.inputMode = "decimal";
    input.placeholder = "kg (empty = untracked)";
    input.value = typeof f.stock_kg === "number" ? String(f.stock_kg) : "";
    input.setAttribute("aria-label", `Kilograms in stock of ${f.name}`);
    input.addEventListener("input", () => {
      f.stock_kg = input.value === "" ? null : Number(input.value);
    });

    const stateSelect = document.createElement("select");
    stateSelect.className = "filament-state-select";
    stateSelect.setAttribute("aria-label", `Open state of ${f.name}`);
    for (const [value, text] of FILAMENT_STATE_OPTIONS) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = text;
      if (f.state === value || (!f.state && value === "closed_can_open")) opt.selected = true;
      stateSelect.append(opt);
    }
    stateSelect.addEventListener("change", () => {
      f.state = stateSelect.value;
      renderShopFilamentRows();
    });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "shop-remove";
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", () => removeShopFilament(f));

    row.append(dot, label, stateSelect, input, removeBtn);
    els.shopStockList.append(row);
  }
  const n = shopEntries.length;
  els.shopFilamentCount.textContent = n
    ? `${n} shop filament${n === 1 ? "" : "s"} — apply to every product preview.`
    : "None yet — previews offer the full Bambu Lab catalogue. Add one with a verified link above.";
}

async function loadShopFilaments() {
  if (!els.shopStockList) return;
  const res = await fetch(`${API_BASE}/api/shop-filaments`);
  const data = await res.json().catch(() => ({}));
  shopEntries = data.filaments || [];
  renderShopFilamentRows();
}

async function saveShopFilaments(okMsg) {
  const data = await ordersFetch("PUT", "/api/shop-filaments", { filaments: shopFilamentPayload() });
  shopEntries = data.filaments || [];
  renderShopFilamentRows();
  if (okMsg) setMsg(els.shopFilamentsMsg, okMsg, "ok");
  return data;
}

async function removeShopFilament(entry) {
  shopEntries = shopEntries.filter((f) => f !== entry);
  renderShopFilamentRows();
  try {
    await saveShopFilaments(`Removed ${entry.line_name} ${entry.name}.`);
  } catch (err) {
    setMsg(els.shopFilamentsMsg, err.message, "error");
    loadShopFilaments().catch(() => {});
  }
}

bind(els.saveShopFilamentsBtn, "click", async () => {
  setBusy(els.saveShopFilamentsBtn, true);
  setMsg(els.shopFilamentsMsg, "Saving…");
  try {
    await saveShopFilaments("Kilo's saved.");
  } catch (err) {
    setMsg(els.shopFilamentsMsg, err.message, "error");
  } finally {
    setBusy(els.saveShopFilamentsBtn, false);
  }
});

function hideVerifyResult() {
  pendingVerified = null;
  els.verifyResult.hidden = true;
}

async function verifyFilamentFromUrl() {
  const url = els.shopFilamentUrl.value.trim();
  if (!url) return setMsg(els.shopFilamentsMsg, "Paste a Bambu Lab PLA product link first.", "error");
  setBusy(els.verifyFilamentBtn, true);
  setMsg(els.shopFilamentsMsg, "Verifying link against the store page…");
  hideVerifyResult();
  try {
    const data = await ordersFetch("POST", "/api/shop-filaments/resolve", { url });
    pendingVerified = data;
    const f = data.filament;
    els.verifySwatch.style.background = f.hex;
    els.verifyText.textContent = `${f.line_name} · ${f.name} (${f.hex.toUpperCase()})`;
    els.verifyMeta.textContent = `${data.product_title} · variant ${data.variant_id} — verified against the live store page and the official catalogue.`;
    els.verifyResult.hidden = false;
    setMsg(els.shopFilamentsMsg, "");
  } catch (err) {
    setMsg(els.shopFilamentsMsg, err.message, "error");
  } finally {
    setBusy(els.verifyFilamentBtn, false);
  }
}

bind(els.verifyFilamentBtn, "click", verifyFilamentFromUrl);
bind(els.shopFilamentUrl, "keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); verifyFilamentFromUrl(); }
});
bind(els.cancelVerifyBtn, "click", () => {
  hideVerifyResult();
  els.shopFilamentUrl.value = "";
  setMsg(els.shopFilamentsMsg, "");
});
bind(els.confirmAddFilamentBtn, "click", async () => {
  if (!pendingVerified) return;
  const f = pendingVerified.filament;
  if (shopEntries.some((x) => x.line_id === f.line_id && x.name === f.name)) {
    setMsg(els.shopFilamentsMsg, `${f.line_name} ${f.name} is already a shop filament.`, "error");
    return;
  }
  setBusy(els.confirmAddFilamentBtn, true);
  try {
    shopEntries = [...shopEntries, { ...f, stock_kg: null }];
    await saveShopFilaments(`Added ${f.line_name} ${f.name} — applies to every product preview.`);
    hideVerifyResult();
    els.shopFilamentUrl.value = "";
  } catch (err) {
    setMsg(els.shopFilamentsMsg, err.message, "error");
    loadShopFilaments().catch(() => {});
  } finally {
    setBusy(els.confirmAddFilamentBtn, false);
  }
});
renderShopFilamentRows();

/* ---------------- hero 3D showcase & owner console tabs ---------------- */

const heroEl = document.querySelector(".hero");
const heroStage = $("heroStage");
const heroSwatches = $("heroSwatches");
const heroFilamentCount = $("heroFilamentCount");
const heroPreviewLink = $("heroPreviewLink");
const heroFeatureName = $("heroFeatureName");
const heroFeaturePrice = $("heroFeaturePrice");
const heroGrams = $("heroGrams");
const heroGramsLabel = $("heroGramsLabel");
const heroProgressBar = $("heroProgressBar");
const heroPrintStatus = $("heroPrintStatus");
const heroReplayBtn = $("heroReplayBtn");
const heroActiveSwatch = $("heroActiveSwatch");
const heroActiveName = $("heroActiveName");
const heroActiveHex = $("heroActiveHex");
const heroPartToggle = $("heroPartToggle");
const heroPartButtons = [...document.querySelectorAll(".part-toggle-btn")];
let heroStarted = false;
let heroFeature = null;
let heroPart = 0;
let heroSelected = [0, 1];
let heroMaterials = []; // one materials array per hero mesh
const heroPrint = { plane: null, ring: null, maxHeight: 1, progress: 1, phase: "complete", looping: false, holdUntil: 0, lastPercent: -1 };

function heroFinish(index) {
  const f = shopFilamentEntries[index];
  return f
    ? { hex: f.hex, finish: f.finish || DEFAULT_FINISH, name: f.name, line: f.line_name || "PLA" }
    : { hex: "#9aa7b5", finish: DEFAULT_FINISH, name: "Default", line: "PLA" };
}

function renderHeroFilaments() {
  if (!heroSwatches) return;
  heroSwatches.replaceChildren();
  for (let i = 0; i < shopFilamentEntries.length; i++) {
    const f = shopFilamentEntries[i];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hero-swatch";
    btn.style.background = f.hex;
    btn.title = `${f.line_name} ${f.name}`;
    btn.setAttribute("aria-label", `${f.line_name} ${f.name}`);
    btn.addEventListener("click", () => {
      heroSelected[heroPart] = i;
      updateHeroSelection();
    });
    heroSwatches.append(btn);
  }
  heroFilamentCount.textContent = shopFilamentEntries.length
    ? String(shopFilamentEntries.length)
    : "All";
  updateHeroSelection();
}

function updateHeroSelection() {
  const twoParts = !!(heroFeature && heroFeature.two_parts);
  const a = heroFinish(heroSelected[0]);
  const b = heroFinish(heroSelected[1]);
  const active = twoParts && heroPart === 1 ? b : a;
  heroActiveSwatch.style.background = active.hex;
  heroActiveName.textContent = twoParts ? `${a.name} + ${b.name}` : a.name;
  heroActiveHex.textContent = twoParts
    ? `${a.line} · ${b.line}`
    : a.line;
  heroEl.style.setProperty("--hero-glow", `color-mix(in srgb, ${active.hex} 22%, transparent)`);
  heroEl.style.setProperty("--active-hex", active.hex);
  if (heroPrint.ring) heroPrint.ring.material.color.set(active.hex);
  [...heroSwatches.children].forEach((btn, idx) => {
    btn.setAttribute("aria-pressed", String(idx === heroSelected[twoParts ? heroPart : 0]));
  });
  for (const mats of heroMaterials) {
    model3dLib.applyFinish(mats[0], a.hex, a.finish);
    if (mats.length > 1) model3dLib.applyFinish(mats[1], b.hex, b.finish);
  }
}

for (const btn of heroPartButtons) {
  btn.addEventListener("click", () => {
    heroPart = Number(btn.dataset.heroPart);
    for (const b of heroPartButtons) {
      const on = b === btn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    }
    updateHeroSelection();
  });
}

async function initHero(products) {
  if (!heroStage || heroStarted) return;
  const featured = products.find((p) => p.has_file);
  if (!featured) return;
  heroStarted = true;
  heroFeature = featured;
  heroPartToggle.hidden = !featured.two_parts;
  heroFeatureName.textContent = featured.name;
  heroFeaturePrice.textContent = featured.two_parts && featured.price_other_cents != null
    ? `${formatPrice(featured.price_cents)} – ${formatPrice(featured.price_other_cents)}`
    : formatPrice(featured.price_cents);
  if (featured.grams > 0) {
    heroGrams.textContent = `${featured.grams} g`;
    heroGramsLabel.textContent = "filament per print";
  }
  heroPreviewLink.href = productUrl(featured);
  heroPreviewLink.hidden = false;
  try {
    await ensureThumbGl(); // loads threeLib and model3dLib once for thumbnails + hero
    const THREE = threeLib;
    const { OrbitControls } = await import("three/addons/controls/OrbitControls.js");
    const { RoomEnvironment } = await import("three/addons/environments/RoomEnvironment.js");
    const template = await getModelTemplate(featured);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.localClippingEnabled = true;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    heroStage.append(renderer.domElement);

    const scene = new THREE.Scene();
    scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;

    // Keep only the layers already printed: y <= clipPlane.constant.
    const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), template.sizeY + 0.05);
    heroMaterials = [];
    const group = new THREE.Group();
    for (const geometry of template.geometries) {
      const mats = [model3dLib.makeFilamentMaterial("#9aa7b5")];
      if (featured.two_parts) mats.push(model3dLib.makeFilamentMaterial("#9aa7b5"));
      for (const m of mats) { m.clippingPlanes = [clipPlane]; m.clipShadows = true; }
      heroMaterials.push(mats);
      const mesh = new THREE.Mesh(geometry, mats.length === 2 ? mats : mats[0]);
      mesh.position.set(-template.center.x, -template.minY, -template.center.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    scene.add(group);

    // Bambu-style square build plate with subtle grid + a layer-height ring.
    const plateSize = template.radius * 2.4;
    const plateThickness = Math.max(template.radius * 0.035, 0.02);
    const plate = new THREE.Mesh(
      new THREE.BoxGeometry(plateSize, plateThickness, plateSize),
      new THREE.MeshStandardMaterial({ color: 0x1b1f26, roughness: 0.82, metalness: 0.22 }),
    );
    plate.position.y = -plateThickness / 2;
    plate.receiveShadow = true;
    scene.add(plate);
    const grid = new THREE.GridHelper(plateSize, 16, 0x606a78, 0x333b46);
    grid.position.y = 0.002;
    grid.material.transparent = true;
    grid.material.opacity = 0.45;
    grid.material.depthWrite = false;
    scene.add(grid);

    const layerRing = new THREE.Mesh(
      new THREE.TorusGeometry(template.radius * 0.78, Math.max(template.radius * 0.007, 0.01), 8, 72),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8 }),
    );
    layerRing.rotation.x = Math.PI / 2;
    scene.add(layerRing);

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    Object.assign(heroPrint, {
      plane: clipPlane,
      ring: layerRing,
      maxHeight: template.sizeY + 0.05,
      progress: reduceMotion ? 1 : 0,
      phase: reduceMotion ? "complete" : "printing",
      looping: !reduceMotion,
      holdUntil: 0,
      lastPercent: -1,
    });
    function applyHeroPrint() {
      const h = 0.015 + heroPrint.progress * heroPrint.maxHeight;
      heroPrint.plane.constant = heroPrint.progress >= 1 ? heroPrint.maxHeight + 0.1 : h;
      heroPrint.ring.visible = heroPrint.phase === "printing";
      heroPrint.ring.position.y = h;
      heroPrint.ring.material.opacity = 0.85 - 0.25 * heroPrint.progress;
      const pct = Math.round(heroPrint.progress * 100);
      heroProgressBar.style.width = `${pct}%`;
      if (pct !== heroPrint.lastPercent) {
        heroPrint.lastPercent = pct;
        heroPrintStatus.textContent = heroPrint.phase === "printing"
          ? `Printing layer… ${pct}%`
          : "Print complete · drag to rotate";
        heroReplayBtn.hidden = heroPrint.phase === "printing";
      }
    }
    renderHeroFilaments();
    applyHeroPrint();

    heroReplayBtn.addEventListener("click", () => {
      heroPrint.looping = false;
      heroPrint.progress = 0;
      heroPrint.phase = "printing";
      heroPrint.lastPercent = -1;
      applyHeroPrint();
    });

    const key = new THREE.DirectionalLight(0xffffff, 1.55);
    key.position.set(template.radius * 1.4, template.radius * 2.4, template.radius * 1.5);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    const sc = key.shadow.camera;
    const s = template.radius * 1.7;
    sc.left = -s; sc.right = s; sc.top = s; sc.bottom = -s; sc.near = 1; sc.far = template.radius * 10;
    key.target.position.set(0, template.sizeY / 2, 0);
    const rim = new THREE.DirectionalLight(0xc7d8ff, 0.55);
    rim.position.set(-template.radius * 1.6, template.radius * 1.2, -template.radius * 1.8);
    scene.add(key, key.target, rim, new THREE.AmbientLight(0xffffff, 0.35));

    const camera = new THREE.PerspectiveCamera(36, 1, Math.max(template.radius / 100, 0.05), template.radius * 120);
    camera.position.set(template.radius * 2.2, template.radius * 1.6, template.radius * 2.4);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, template.sizeY / 2, 0);
    controls.enableDamping = true;
    controls.enablePan = false;
    controls.autoRotate = !reduceMotion;
    controls.autoRotateSpeed = 0.9;
    controls.minDistance = template.radius * 1.7;
    controls.maxDistance = template.radius * 5.5;
    controls.addEventListener("start", () => {
      heroPrint.looping = false;
      if (heroPrint.phase === "printing") {
        heroPrint.progress = 1;
        heroPrint.phase = "complete";
        applyHeroPrint();
      }
    });
    controls.update();

    function resizeHero() {
      const w = heroStage.clientWidth, h = heroStage.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    new ResizeObserver(resizeHero).observe(heroStage);
    resizeHero();

    // Pause rendering (and the print animation clock) while off-screen.
    let heroVisible = true;
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(
        ([entry]) => { heroVisible = entry.isIntersecting; },
        { threshold: 0.02 },
      ).observe(heroStage);
    }

    const PRINT_SECONDS = 5.5;
    const HOLD_SECONDS = 5;
    let lastFrame = performance.now();
    (function animateHero(now) {
      requestAnimationFrame(animateHero);
      if (!heroVisible) { lastFrame = now; return; }
      const dt = Math.min((now - lastFrame) / 1000, 0.1);
      lastFrame = now;
      if (heroPrint.phase === "printing") {
        heroPrint.progress = Math.min(1, heroPrint.progress + dt / PRINT_SECONDS);
        if (heroPrint.progress >= 1) {
          heroPrint.phase = "complete";
          if (heroPrint.looping) heroPrint.holdUntil = now + HOLD_SECONDS * 1000;
        }
        applyHeroPrint();
      } else if (heroPrint.looping && heroPrint.holdUntil && now >= heroPrint.holdUntil) {
        heroPrint.progress = 0;
        heroPrint.phase = "printing";
        heroPrint.lastPercent = -1;
        applyHeroPrint();
      }
      controls.update();
      renderer.render(scene, camera);
    })(lastFrame);
  } catch (e) {
    console.warn("hero 3D stage failed", e);
    heroStage.dataset.heroError = String(e);
  }
}

const adminTabButtons = [...document.querySelectorAll(".admin-tab")];
const adminPanes = [...document.querySelectorAll(".admin-pane")];
function selectAdminTab(name) {
  for (const btn of adminTabButtons) {
    const active = btn.dataset.adminTab === name;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const pane of adminPanes) pane.hidden = pane.dataset.adminPane !== name;
}
for (const btn of adminTabButtons) {
  btn.addEventListener("click", () => selectAdminTab(btn.dataset.adminTab));
}
selectAdminTab("queue");

/* ---------------- init ---------------- */
addVariantRow();
renderHeroFilaments();
loadShopFilamentEntries()
  .catch(() => {})
  .then(async () => {
    renderHeroFilaments();
    try {
      const products = await fetchProducts();
      initHero(products);
      renderProducts(products);
    } catch (err) {
      if (els.shopEmpty) {
        els.shopEmpty.hidden = false;
        els.shopEmpty.textContent = err.message;
      }
    }
  });
(function init() {
  if (window.location.pathname === "/shop") {
    requestAnimationFrame(() => {
      document.getElementById("shop")?.scrollIntoView({ block: "start" });
    });
  }
  const params = new URLSearchParams(window.location.search);
  const hashMatch = window.location.hash.match(/#reset=([A-Za-z0-9\-_]+)/);

  if (hashMatch) {
    resetToken = hashMatch[1];
    renderHeader(null);
    showView("recovery");
    els.newPassword?.focus();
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
