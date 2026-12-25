// 3D preview page: loads a shop item's STL/3MF and renders it in the
// chosen Bambu Lab filament colour. Viewer + filament catalogue are
// reused from the bambu-filament-preview project (Three.js loaders,
// official hex values in filaments.js).

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { FILAMENT_LINES } from "./filaments.js";
import {
  applyFinish,
  loadModelFromBuffer,
  makeFilamentMaterial,
  prepareModel,
} from "./model3d.js";

const $ = (id) => document.getElementById(id);
const els = {
  stage: $("stage"), title: $("previewTitle"), meta: $("previewMeta"),
  lineSelect: $("lineSelect"), searchInput: $("searchInput"),
  swatches: $("swatches"), swatchCount: $("swatchCount"),
  nowSwatch: $("nowSwatch"), nowName: $("nowName"), nowHex: $("nowHex"),
  error: $("previewError"), resetView: $("resetView"), spinToggle: $("spinToggle"),
  partPickers: $("partPickers"), part1Swatches: $("part1Swatches"), part2Swatches: $("part2Swatches"),
  productOrder: $("productOrder"), orderPrice: $("orderPrice"), orderAvailability: $("orderAvailability"),
  orderQty: $("orderQty"), addToCartBtn: $("addToCartBtn"), orderMsg: $("orderMsg"),
  orderLoginHint: $("orderLoginHint"), orderCartLink: $("orderCartLink"),
  cartNavLink: $("cartNavLink"), cartCount: $("cartCount"),
};

const cfg = window.WEBSHOP_CONFIG;
const API_BASE = (cfg.apiBase || "").replace(/\/$/, "");
const TOKEN_KEY = "webshop_session_token";

const formatPrice = (cents) =>
  new Intl.NumberFormat("nl-BE", { style: "currency", currency: "EUR" }).format(cents / 100);

function isPurchasableFilamentEntry(f) {
  return !!f && f.purchasable !== false && f.state !== "closed_wont_open";
}

function showError(msg) {
  els.error.textContent = msg;
  els.error.hidden = !msg;
}

/* ---------------- filament picker ---------------- */

let selectedLine = FILAMENT_LINES[0];
let selected = { name: "Bambu Green", hex: "#00AE42", finish: FILAMENT_LINES[0].finish, lineName: FILAMENT_LINES[0].name };

const material = makeFilamentMaterial(selected.hex);
const partMaterials = [makeFilamentMaterial(), makeFilamentMaterial()];
let twoPartMode = false;
let shopEntriesCache = [];
let selectedParts = [null, null];
let currentProduct = null;
let isLoggedIn = false;

function applyToMaterial(mat, hex, finish) {
  applyFinish(mat, hex, finish || selectedLine.finish);
}

function applyFilament() {
  applyToMaterial(material, selected.hex, selected.finish || selectedLine.finish);
  els.nowSwatch.style.background = selected.hex;
  els.nowName.textContent = `${selected.lineName || selectedLine.name} · ${selected.name}`;
  els.nowHex.textContent = selected.lineName || selectedLine.name;
  updateOrderPanel();
}

function applyPartFilaments() {
  selectedParts.forEach((entry, i) => {
    if (entry) applyToMaterial(partMaterials[i], entry.hex, entry.finish);
  });
  const [a, b] = selectedParts;
  if (a && b) {
    els.nowSwatch.style.background = a.hex;
    els.nowName.textContent = `Part 1: ${a.line_name} ${a.name} · Part 2: ${b.line_name} ${b.name}`;
    els.nowHex.textContent = `${a.line_name} + ${b.line_name}`;
  }
  updateOrderPanel();
}

function getToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

function updateCartCount(cart) {
  if (els.cartNavLink) els.cartNavLink.hidden = !isLoggedIn;
  if (els.cartCount) els.cartCount.textContent = String(cart?.item_count ?? 0);
}

function selectedVariant() {
  if (!currentProduct || twoPartMode) return null;
  if (!selected?.name) return null;
  return (currentProduct.variants || []).find(
    (v) => String(v.color_name).toLowerCase() === String(selected.name).trim().toLowerCase(),
  ) || null;
}

function availableCount() {
  if (!currentProduct) return 0;
  if (twoPartMode) {
    if (!selectedParts[0] || !selectedParts[1]) return 0;
    const grams = [currentProduct.part1_grams || 0, currentProduct.part2_grams || 0];
    let min = 99;
    for (let i = 0; i < 2; i++) {
      if (grams[i] > 0 && typeof selectedParts[i].stock_grams === "number") {
        min = Math.min(min, Math.floor(selectedParts[i].stock_grams / grams[i]));
      }
    }
    return min;
  }
  const variant = selectedVariant();
  if (!variant) return 0;
  const grams = Number(currentProduct.grams || 0);
  if (grams > 0) {
    const entry = shopEntriesCache.find(
      (f) => String(f.name).toLowerCase() === String(selected.name).trim().toLowerCase(),
    );
    if (entry && typeof entry.stock_grams === "number") {
      return Math.floor(entry.stock_grams / grams);
    }
  }
  return variant.stock || 0;
}

function canOrder() {
  if (!currentProduct) return false;
  if (twoPartMode) return shopFilamentsMode && !!selectedParts[0] && !!selectedParts[1];
  return !!selectedVariant();
}

function updateOrderPanel() {
  if (!els.productOrder) return;
  if (!currentProduct) { els.productOrder.hidden = true; return; }
  els.productOrder.hidden = false;

  let priceText;
  if (twoPartMode && selectedParts[0] && selectedParts[1]) {
    const allBasic = selectedParts.every((f) => f.line_id === "pla-basic");
    priceText = formatPrice(allBasic ? currentProduct.price_cents : currentProduct.price_other_cents);
  } else if (currentProduct.two_parts && currentProduct.price_other_cents != null) {
    priceText = `${formatPrice(currentProduct.price_cents)} – ${formatPrice(currentProduct.price_other_cents)}`;
  } else {
    priceText = formatPrice(currentProduct.price_cents);
  }
  if (els.orderPrice) els.orderPrice.textContent = priceText;

  const available = availableCount();
  if (els.orderAvailability) {
    els.orderAvailability.textContent = !canOrder()
      ? "Pick a colour to order."
      : available > 0 ? `${available} available` : "Out of stock";
  }
  if (els.orderQty) {
    els.orderQty.max = String(Math.max(1, available || 1));
    if (available > 0 && Number(els.orderQty.value) > available) {
      els.orderQty.value = String(available);
    }
  }
  if (els.addToCartBtn) {
    els.addToCartBtn.disabled = !isLoggedIn || !canOrder() || available <= 0;
  }
  if (els.orderLoginHint) els.orderLoginHint.hidden = isLoggedIn;
}

async function refreshAuthState() {
  const token = getToken();
  if (!token) {
    isLoggedIn = false;
    updateCartCount(null);
    updateOrderPanel();
    return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/cart`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error("not logged in");
    const data = await res.json().catch(() => ({}));
    isLoggedIn = true;
    updateCartCount(data.cart);
  } catch {
    localStorage.removeItem(TOKEN_KEY);
    isLoggedIn = false;
    updateCartCount(null);
  }
  updateOrderPanel();
}

async function addCurrentToCart() {
  if (!currentProduct || !canOrder()) return;
  const quantity = Math.max(1, Number(els.orderQty?.value || 1));
  const body = twoPartMode
    ? {
        productId: currentProduct.id,
        quantity,
        parts: selectedParts.map((f) => ({ lineId: f.line_id, colorName: f.name })),
      }
    : { productId: currentProduct.id, variantId: selectedVariant().id, quantity };

  if (els.addToCartBtn) els.addToCartBtn.disabled = true;
  if (els.orderMsg) { els.orderMsg.textContent = "Adding to cart…"; els.orderMsg.className = "auth-msg"; }
  try {
    const res = await fetch(`${API_BASE}/api/cart/items`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't add to cart.");
    if (els.orderMsg) {
      els.orderMsg.textContent = "Added to your cart.";
      els.orderMsg.className = "auth-msg ok";
    }
    if (els.orderCartLink) els.orderCartLink.hidden = false;
    updateCartCount(data.cart);
  } catch (err) {
    if (els.orderMsg) {
      els.orderMsg.textContent = err.message;
      els.orderMsg.className = "auth-msg error";
    }
  } finally {
    updateOrderPanel();
  }
}
els.addToCartBtn?.addEventListener("click", addCurrentToCart);

function renderPartSwatches() {
  [els.part1Swatches, els.part2Swatches].forEach((container, partIdx) => {
    container.replaceChildren();
    for (const f of shopEntriesCache) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "swatch";
      btn.style.background = f.hex;
      const cur = selectedParts[partIdx];
      btn.setAttribute("aria-checked", String(!!cur && cur.line_id === f.line_id && cur.name === f.name));
      btn.setAttribute("aria-label", `${f.line_name} ${f.name}`);
      const tip = document.createElement("span");
      tip.className = "tip";
      tip.textContent = `${f.line_name} · ${f.name}`;
      btn.append(tip);
      btn.addEventListener("click", () => {
        selectedParts[partIdx] = f;
        applyPartFilaments();
        renderPartSwatches();
      });
      container.append(btn);
    }
  });
}

function renderSwatches() {
  const q = els.searchInput.value.trim().toLowerCase();
  const matches = selectedLine.colors.filter(([name]) => !q || name.toLowerCase().includes(q));
  els.swatches.replaceChildren();
  for (const [name, hex] of matches) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "swatch";
    btn.style.background = hex;
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(selected.name === name && selected.hex.toLowerCase() === hex.toLowerCase()));
    btn.setAttribute("aria-label", `${selectedLine.name} ${name}`);
    const tip = document.createElement("span");
    tip.className = "tip";
    tip.textContent = `${selectedLine.name} · ${name}`;
    btn.append(tip);
    btn.addEventListener("click", () => {
      selected = { name, hex, finish: selectedLine.finish, lineName: selectedLine.name };
      renderSwatches();
      applyFilament();
    });
    els.swatches.append(btn);
  }
  els.swatchCount.textContent = matches.length
    ? `${matches.length} colour${matches.length === 1 ? "" : "s"} in ${selectedLine.name}`
    : "No colours match that search.";
}

for (const line of FILAMENT_LINES) {
  const opt = document.createElement("option");
  opt.value = line.id;
  opt.textContent = `${line.name} (${line.colors.length} colours)`;
  els.lineSelect.append(opt);
}
els.lineSelect.addEventListener("change", () => {
  selectedLine = FILAMENT_LINES.find((l) => l.id === els.lineSelect.value);
  const first = selectedLine.colors[0];
  selected = { name: first[0], hex: first[1], finish: selectedLine.finish, lineName: selectedLine.name };
  renderSwatches();
  applyFilament();
});

/* Shop-wide filaments (owner-set) replace the catalogue picker when configured. */
let shopFilamentsMode = false;
function renderShopSwatches(entries) {
  els.swatches.replaceChildren();
  for (const f of entries) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "swatch";
    btn.style.background = f.hex;
    const isSel = selected.lineName === f.line_name && selected.name === f.name;
    btn.setAttribute("aria-checked", String(isSel));
    btn.setAttribute("aria-label", `${f.line_name} ${f.name}`);
    const tip = document.createElement("span");
    tip.className = "tip";
    tip.textContent = `${f.line_name} · ${f.name}`;
    btn.append(tip);
    btn.addEventListener("click", () => {
      selected = { name: f.name, hex: f.hex, finish: f.finish, lineName: f.line_name };
      renderShopSwatches(entries);
      applyFilament();
    });
    els.swatches.append(btn);
  }
  els.swatchCount.textContent = `${entries.length} colour${entries.length === 1 ? "" : "s"} available`;
}

async function setupPicker() {
  try {
    const res = await fetch(`${API_BASE}/api/shop-filaments`);
    const data = await res.json().catch(() => ({}));
    const allEntries = data.filaments || [];
    const entries = allEntries.filter(isPurchasableFilamentEntry);
    if (allEntries.length) {
      shopFilamentsMode = true;
      shopEntriesCache = entries;
      $("lineLabel").hidden = true;
      $("searchLabel").hidden = true;
      els.lineSelect.hidden = true;
      els.searchInput.hidden = true;
      const first = entries[0];
      if (first) {
        selected = { name: first.name, hex: first.hex, finish: first.finish, lineName: first.line_name };
      } else {
        selected = { name: "", hex: "#888888", finish: selectedLine.finish, lineName: "" };
      }
      renderShopSwatches(entries);
      applyFilament();
      return entries;
    }
  } catch { /* fall through to the full catalogue */ }
  renderSwatches();
  applyFilament();
  return [];
}
els.searchInput.addEventListener("input", renderSwatches);

/* ---------------- three.js scene ---------------- */

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;
renderer.outputColorSpace = THREE.SRGBColorSpace;
els.stage.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
scene.add(new THREE.AmbientLight(0xffffff, 0.25));

const camera = new THREE.PerspectiveCamera(42, 1, 0.5, 100000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.autoRotateSpeed = 1.6;

const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.bias = -0.0002;
scene.add(keyLight);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(100000, 100000), new THREE.ShadowMaterial({ opacity: 0.32 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);
}
animate();

function resize() {
  const w = els.stage.clientWidth, h = els.stage.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(els.stage);
resize();

let modelRadius = 100, modelHeight = 60;
function frameCamera() {
  const dir = new THREE.Vector3(1, 0.62, 1.3).normalize();
  camera.position.copy(dir.multiplyScalar(modelRadius * 3.3));
  camera.near = Math.max(modelRadius / 100, 0.05);
  camera.far = modelRadius * 120;
  camera.updateProjectionMatrix();
  controls.target.set(0, modelHeight * 0.5, 0);
  controls.update();
  const s = modelRadius * 1.7;
  keyLight.position.set(modelRadius * 1.4, modelRadius * 2.4, modelRadius * 1.5);
  const sc = keyLight.shadow.camera;
  sc.left = -s; sc.right = s; sc.top = s; sc.bottom = -s; sc.near = 1; sc.far = modelRadius * 10;
  sc.updateProjectionMatrix();
}
els.resetView.addEventListener("click", frameCamera);
function setSpin(on) {
  controls.autoRotate = on;
  els.spinToggle.textContent = `Auto-rotate: ${on ? "on" : "off"}`;
  els.spinToggle.setAttribute("aria-pressed", String(on));
}
els.spinToggle.addEventListener("click", () => setSpin(!controls.autoRotate));
setSpin(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);

/* ---------------- load the item's model ---------------- */

function restyle(object) {
  prepareModel(object, twoPartMode ? partMaterials : [material], twoPartMode);
}

function setModel(object) {
  const box = new THREE.Box3().setFromObject(object);
  if (!isFinite(box.min.x) || box.isEmpty()) throw new Error("No geometry found in that file.");
  const center = box.getCenter(new THREE.Vector3());
  object.position.x = -center.x;
  object.position.z = -center.z;
  object.position.y = -box.min.y;
  const size = box.getSize(new THREE.Vector3());
  modelRadius = size.length() / 2 || 1;
  modelHeight = size.y || 1;
  scene.add(object);
  frameCamera();
}

const slugify = (name) => String(name || "").toLowerCase().normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

async function init() {
  const pathMatch = window.location.pathname.match(/^\/product\/([^/]+)\/?$/);
  const productRef = pathMatch
    ? decodeURIComponent(pathMatch[1])
    : new URLSearchParams(window.location.search).get("product");
  const productId = productRef;
  if (!productId) {
    showError("No item selected — open a preview from the shop.");
    els.meta.textContent = "";
    return;
  }
  try {
    const listRes = await fetch(`${API_BASE}/api/products`);
    const list = await listRes.json().catch(() => ({}));
    const product = (list.products || []).find(
      (p) => p.id === productId || slugify(p.name) === String(productId).toLowerCase(),
    );
    if (!product) throw new Error("That item doesn't exist (anymore).");
    currentProduct = product;
    document.title = `Webshop — ${product.name}`;
    els.title.textContent = product.name;
    els.meta.textContent = product.has_file
      ? `${new Intl.NumberFormat("nl-BE", { style: "currency", currency: "EUR" }).format(product.price_cents / 100)}${product.grams ? ` · ${product.grams} g` : ""}`
      : "This item can't be previewed in 3D (yet).";
    if (product.two_parts && shopEntriesCache.length) {
      twoPartMode = true;
      els.swatches.hidden = true;
      els.swatchCount.hidden = true;
      els.partPickers.hidden = false;
      selectedParts = [shopEntriesCache[0], shopEntriesCache[1] || shopEntriesCache[0]];
      renderPartSwatches();
      applyPartFilaments();
      els.meta.textContent += " · two parts — pick a colour per part";
    } else if (product.two_parts) {
      els.meta.textContent += " · two parts";
    }

    updateOrderPanel();
    refreshAuthState();
    if (!product.has_file) return;

    const res = await fetch(`${API_BASE}/api/products/${encodeURIComponent(product.id)}/file`);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || "Couldn't load the model file.");
    }
    const buffer = await res.arrayBuffer();
    const object = await loadModelFromBuffer(buffer, product.file_format);
    restyle(object);
    setModel(object);
  } catch (err) {
    console.error(err);
    showError(err.message || "Couldn't load the preview.");
    els.meta.textContent = "";
  }
}

setupPicker().then(() => init()).catch(() => init());
