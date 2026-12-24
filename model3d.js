// Shared 3D helpers (from the bambu-filament-preview viewer): filament
// materials, STL/3MF loading, normal fixing, and splitting a model
// into its two largest shells for two-part products. Used by
// preview.js (full viewer) and app.js (product-card thumbnails).

import * as THREE from "three";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { ThreeMFLoader } from "three/addons/loaders/3MFLoader.js";

export function makeFilamentMaterial(hex = "#888888") {
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(hex),
    roughness: 0.48, metalness: 0, clearcoat: 0.18,
    envMapIntensity: 0.6, side: THREE.DoubleSide,
  });
}

export function applyFinish(mat, hex, finish) {
  mat.color.set(hex);
  mat.roughness = finish.roughness;
  mat.metalness = finish.metalness;
  mat.clearcoat = finish.clearcoat;
  mat.clearcoatRoughness = 0.35;
  mat.transmission = finish.transmission;
  mat.thickness = finish.transmission > 0 ? 4 : 0;
  mat.attenuationColor = new THREE.Color(hex);
  mat.attenuationDistance = finish.transmission > 0 ? 18 : Infinity;
  mat.needsUpdate = true;
}

export function hasUsableNormals(geometry) {
  const n = geometry.attributes.normal;
  if (!n) return false;
  for (let i = 0; i < n.array.length; i++) if (n.array[i] !== 0) return true;
  return false;
}

export async function loadModelFromBuffer(buffer, format) {
  const bytes = new Uint8Array(buffer.slice(0, 2));
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip || format === "3mf") return new ThreeMFLoader().parse(buffer);
  const geometry = new STLLoader().parse(buffer);
  if (!geometry.attributes.position?.count) throw new Error("That STL appears to be empty or corrupted.");
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry);
}

export function splitTwoComponents(geometry) {
  let g = geometry.index ? geometry.toNonIndexed() : geometry;
  const pos = g.attributes.position;
  const nor = g.attributes.normal;
  const triCount = Math.floor(pos.count / 3);
  if (!triCount) return null;
  const parent = Array.from({ length: triCount }, (_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  const seen = new Map();
  const triVol = new Float64Array(triCount);
  for (let i = 0; i < triCount; i++) {
    const pts = [];
    for (let k = 0; k < 3; k++) {
      const vi = i * 3 + k;
      const x = pos.getX(vi), y = pos.getY(vi), z = pos.getZ(vi);
      pts.push([x, y, z]);
      const key = `${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)}`;
      if (seen.has(key)) {
        const a = find(i), b = find(seen.get(key));
        if (a !== b) parent[a] = b;
      } else {
        seen.set(key, i);
      }
    }
    const [a, b, c] = pts;
    triVol[i] = (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
  }
  const comps = new Map();
  for (let i = 0; i < triCount; i++) {
    const root = find(i);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(i);
  }
  if (comps.size !== 2) return null;
  const ordered = [...comps.values()]
    .map((idxs) => ({ idxs, vol: Math.abs(idxs.reduce((s, i) => s + triVol[i], 0)) }))
    .sort((x, y) => y.vol - x.vol);
  const newPos = new Float32Array(pos.count * 3);
  const newNor = nor ? new Float32Array(nor.count * 3) : null;
  let cursor = 0;
  g.clearGroups();
  ordered.forEach((comp, matIdx) => {
    const start = cursor;
    for (const ti of comp.idxs) {
      for (let k = 0; k < 3; k++) {
        const src = (ti * 3 + k) * 3;
        const dst = cursor * 3;
        newPos[dst] = pos.array[src];
        newPos[dst + 1] = pos.array[src + 1];
        newPos[dst + 2] = pos.array[src + 2];
        if (newNor) {
          newNor[dst] = nor.array[src];
          newNor[dst + 1] = nor.array[src + 1];
          newNor[dst + 2] = nor.array[src + 2];
        }
        cursor++;
      }
    }
    g.addGroup(start, cursor - start, matIdx);
  });
  g.setAttribute("position", new THREE.Float32BufferAttribute(newPos, 3));
  if (newNor) g.setAttribute("normal", new THREE.Float32BufferAttribute(newNor, 3));
  return g;
}

/**
 * Normalise every mesh in the model: fix missing/zero normals and
 * assign materials. With `twoPart`, each mesh geometry is split into
 * its two shells (groups) and gets `materials` = [part1, part2];
 * otherwise every mesh gets `materials[0]`.
 */
export function prepareModel(object, materials, twoPart = false) {
  object.traverse((child) => {
    if (!child.isMesh) return;
    if (!hasUsableNormals(child.geometry)) {
      let g = child.geometry.index ? child.geometry.toNonIndexed() : child.geometry;
      g.computeVertexNormals();
      child.geometry = g;
    }
    if (twoPart) {
      const split = splitTwoComponents(child.geometry);
      child.geometry = split || child.geometry;
      child.material = split ? materials : materials[0];
    } else {
      child.material = materials[0];
    }
    child.castShadow = true;
    child.receiveShadow = true;
  });
  return object;
}

export function modelBounds(object) {
  const box = new THREE.Box3().setFromObject(object);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  return { box, size, center, radius: size.length() / 2 || 1 };
}
