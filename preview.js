// 3D preview page: loads a shop item's STL/3MF and renders it in the
// chosen Bambu Lab filament colour. Viewer + filament catalogue are
// reused from the bambu-filament-preview project (Three.js loaders,
// official hex values in filaments.js).

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { ThreeMFLoader } from "three/addons/loaders/3MFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { FILAMENT_LINES } from "./filaments.js";

const $ = (id) => document.getElementById(id);
const els = {
  stage: $("stage"), title: $("previewTitle"), meta: $("previewMeta"),
  lineSelect: $("lineSelect"), searchInput: $("searchInput"),
  swatches: $("swatches"), swatchCount: $("swatchCount"),
  nowSwatch: $("nowSwatch"), nowName: $("nowName"), nowHex: $("nowHex"),
  error: $("previewError"), resetView: $("resetView"), spinToggle: $("spinToggle"),
};

const cfg = window.WEBSHOP_CONFIG;
const API_BASE = (cfg.apiBase || "").replace(/\/$/, "");
const TOKEN_KEY = "webshop_session_token";

function showError(msg) {
  els.error.textContent = msg;
  els.error.hidden = !msg;
}

/* ---------------- filament picker ---------------- */

let selectedLine = FILAMENT_LINES[0];
let selected = { name: "Bambu Green", hex: "#00AE42", finish: FILAMENT_LINES[0].finish, lineName: FILAMENT_LINES[0].name };

const material = new THREE.MeshPhysicalMaterial({
  color: new THREE.Color(selected.hex),
  roughness: 0.48, metalness: 0, clearcoat: 0.18,
  envMapIntensity: 0.6, side: THREE.DoubleSide,
});

function applyFilament() {
  const f = selected.finish || selectedLine.finish;
  material.color.set(selected.hex);
  material.roughness = f.roughness;
  material.metalness = f.metalness;
  material.clearcoat = f.clearcoat;
  material.clearcoatRoughness = 0.35;
  material.transmission = f.transmission;
  material.thickness = f.transmission > 0 ? 4 : 0;
  material.attenuationColor = new THREE.Color(selected.hex);
  material.attenuationDistance = f.transmission > 0 ? 18 : Infinity;
  material.needsUpdate = true;
  els.nowSwatch.style.background = selected.hex;
  els.nowName.textContent = `${selected.lineName || selectedLine.name} · ${selected.name}`;
  els.nowHex.textContent = selected.hex.toUpperCase();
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
    btn.setAttribute("aria-label", `${selectedLine.name} ${name}, ${hex}`);
    const tip = document.createElement("span");
    tip.className = "tip";
    tip.textContent = `${name} · ${hex}`;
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
    btn.setAttribute("aria-label", `${f.line_name} ${f.name}, ${f.hex}`);
    const tip = document.createElement("span");
    tip.className = "tip";
    tip.textContent = `${f.line_name} · ${f.name} · ${f.hex}` + (typeof f.stock_kg === "number" ? ` · ${f.stock_kg} kg in stock` : "");
    btn.append(tip);
    btn.addEventListener("click", () => {
      selected = { name: f.name, hex: f.hex, finish: f.finish, lineName: f.line_name };
      renderShopSwatches(entries);
      applyFilament();
    });
    els.swatches.append(btn);
  }
  els.swatchCount.textContent = `${entries.length} shop filament${entries.length === 1 ? "" : "s"} — set by the shop owner, applies to every item.`;
}

async function setupPicker() {
  try {
    const res = await fetch(`${API_BASE}/api/shop-filaments`);
    const data = await res.json().catch(() => ({}));
    const entries = data.filaments || [];
    if (entries.length) {
      shopFilamentsMode = true;
      $("lineLabel").hidden = true;
      $("searchLabel").hidden = true;
      els.lineSelect.hidden = true;
      els.searchInput.hidden = true;
      const first = entries[0];
      selected = { name: first.name, hex: first.hex, finish: first.finish, lineName: first.line_name };
      renderShopSwatches(entries);
      applyFilament();
      return;
    }
  } catch { /* fall through to the full catalogue */ }
  renderSwatches();
  applyFilament();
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

function hasUsableNormals(geometry) {
  const n = geometry.attributes.normal;
  if (!n) return false;
  for (let i = 0; i < n.array.length; i++) if (n.array[i] !== 0) return true;
  return false;
}

function restyle(object) {
  object.traverse((child) => {
    if (child.isMesh) {
      if (!hasUsableNormals(child.geometry)) {
        let g = child.geometry.index ? child.geometry.toNonIndexed() : child.geometry;
        g.computeVertexNormals();
        child.geometry = g;
      }
      child.material = material;
      child.castShadow = true;
      child.receiveShadow = true;
    }
  });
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

async function init() {
  const productId = new URLSearchParams(window.location.search).get("product");
  if (!productId) {
    showError("No item selected — open a preview from the shop.");
    els.meta.textContent = "";
    return;
  }
  const token = localStorage.getItem(TOKEN_KEY) || "";
  if (!token) {
    showError("Log in on the shop page first — previews are for members.");
    els.meta.textContent = "";
    return;
  }
  try {
    const listRes = await fetch(`${API_BASE}/api/products`);
    const list = await listRes.json().catch(() => ({}));
    const product = (list.products || []).find((p) => p.id === productId);
    if (!product) throw new Error("That item doesn't exist (anymore).");
    els.title.textContent = product.name;
    els.meta.textContent = product.has_file
      ? `${product.file_name} · ${new Intl.NumberFormat("nl-BE", { style: "currency", currency: "EUR" }).format(product.price_cents / 100)}`
      : "This item has no model file to preview.";
    if (!product.has_file) return;

    const res = await fetch(`${API_BASE}/api/products/${encodeURIComponent(productId)}/file`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || "Couldn't load the model file.");
    }
    const buffer = await res.arrayBuffer();
    const bytes = new Uint8Array(buffer.slice(0, 2));
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    let object;
    if (isZip || product.file_format === "3mf") {
      object = new ThreeMFLoader().parse(buffer);
    } else {
      const geometry = new STLLoader().parse(buffer);
      if (!geometry.attributes.position?.count) throw new Error("That STL appears to be empty or corrupted.");
      object = new THREE.Mesh(geometry);
    }
    restyle(object);
    setModel(object);
  } catch (err) {
    console.error(err);
    showError(err.message || "Couldn't load the preview.");
    els.meta.textContent = "";
  }
}

setupPicker();
init();
