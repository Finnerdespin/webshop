// Webshop backend (runs on Render): serves the static site from the repo
// root and the custom account API under /api/auth/*.
//
// Accounts do NOT use Supabase Auth: users live in the `public.users`
// table in Supabase Postgres (accessed here directly over a Postgres
// connection), passwords are bcrypt hashes (pgcrypto), confirmation /
// reset / session tokens are stored hashed, and e-mail goes via Resend.
//
// Environment (Render → Environment):
//   DATABASE_URL     Supabase pooler connection string (secret, server-only)
//   RESEND_API_KEY   Resend API key (secret, server-only)
//   PORT             set automatically by Render
// No secrets live in Supabase or in the frontend.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { FILAMENT_LINES } from "../filaments.js";
import { startDiscordBot } from "./bot.js";

const { Pool } = pg;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 3000);
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const FROM = "Webshop <noreply@webshop.finnrijnhout.com>";
const DEFAULT_ORIGIN = "http://localhost:3000";
const ALLOWED_ORIGINS = new Set(["https://webshop.finnrijnhout.com"]);

const isSupabaseUrl = (process.env.DATABASE_URL || "").includes("supabase.co");
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: isSupabaseUrl ? { rejectUnauthorized: false } : undefined,
      max: 5,
    })
  : null;

if (!pool) console.warn("DATABASE_URL is not set — API routes will return 500.");

/* ---------------- helpers ---------------- */

function corsHeaders(req) {
  const origin = req.headers.origin || "";
  const allowed =
    ALLOWED_ORIGINS.has(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin)
      ? origin
      : DEFAULT_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
    Vary: "Origin",
  };
}

function sendJson(req, res, body, status = 200) {
  res.writeHead(status, { ...corsHeaders(req), "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function validSiteOrigin(value) {
  const origin = typeof value === "string" ? value : "";
  if (
    ALLOWED_ORIGINS.has(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin)
  ) {
    return origin;
  }
  return DEFAULT_ORIGIN;
}

const sha256Hex = (input) => crypto.createHash("sha256").update(input).digest("hex");
const randomToken = () => crypto.randomBytes(32).toString("base64url");

const ROLES = ["owner", "member"];

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name ?? null,
    role: row.role ?? "member",
    email_verified_at: row.email_verified_at ?? null,
    created_at: row.created_at,
  };
}

function readJson(req, maxBytes = 1_000_000) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > maxBytes) req.destroy();
    });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

async function requireDb(req, res) {
  if (pool) return true;
  sendJson(req, res, { error: "Server is missing DATABASE_URL." }, 500);
  return false;
}

/* ---------------- mail (Resend) ---------------- */

async function sendMail(to, subject, text, html) {
  if (!RESEND_API_KEY) throw new Error("RESEND_API_KEY is not set");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: FROM, to: [to], subject, text, html }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend responded ${res.status}: ${body.slice(0, 200)}`);
  }
}

const emailHtml = (intro, url, cta) =>
  `<div style="font-family:system-ui,sans-serif;color:#17191c;max-width:480px">
     <p>${intro}</p>
     <p><a href="${url}" style="display:inline-block;background:#17191c;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${cta}</a></p>
     <p style="color:#6b7280;font-size:13px">Or paste this link into your browser:<br>${url}</p>
   </div>`;

function apiBaseUrl(req) {
  const proto = (req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  const local = /^localhost(:\d+)?$|^127\.0\.0\.1(:\d+)?$/.test(host);
  return `${local ? "http" : proto}://${host}`;
}

async function makeToken(userId, kind, ttlMs, redirectOrigin) {
  const token = randomToken();
  await pool.query(
    "insert into public.auth_tokens (user_id, kind, token_hash, redirect_origin, expires_at) values ($1,$2,$3,$4, now() + ($5 || ' milliseconds')::interval)",
    [userId, kind, sha256Hex(token), redirectOrigin ?? null, String(ttlMs)],
  );
  return token;
}

async function invalidateTokens(userId, kind) {
  await pool.query(
    "update public.auth_tokens set used_at = now() where user_id = $1 and kind = $2 and used_at is null",
    [userId, kind],
  );
}

async function findToken(token, kind) {
  const { rows } = await pool.query(
    "select * from public.auth_tokens where token_hash = $1 and kind = $2 and used_at is null and expires_at > now() limit 1",
    [sha256Hex(token), kind],
  );
  return rows[0] || null;
}

async function hashPassword(password) {
  const { rows } = await pool.query("select public.hash_password($1) as hash", [password]);
  return rows[0].hash;
}

async function verifyPassword(password, hash) {
  const { rows } = await pool.query("select public.verify_password($1, $2) as ok", [password, hash]);
  return !!rows[0].ok;
}

async function getSessionUser(req) {
  const header = req.headers.authorization || "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const { rows } = await pool.query(
    "select u.* from public.sessions s join public.users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > now() limit 1",
    [sha256Hex(token)],
  );
  return rows[0] || null;
}

async function sendConfirmationEmail(req, user, origin) {
  const token = await makeToken(user.id, "confirm", 24 * 3600 * 1000, origin);
  const url = `${apiBaseUrl(req)}/api/auth/confirm?token=${token}`;
  await sendMail(
    user.email,
    "Confirm your Webshop account",
    `Welcome to the Webshop! Confirm your e-mail address (link valid 24 hours):\n\n${url}\n`,
    emailHtml("Welcome to the Webshop! Confirm your e-mail address (link valid 24 hours):", url, "Confirm my e-mail"),
  );
}

/* ---------------- API handlers ---------------- */

async function handleSignup(req, res) {
  const body = await readJson(req);
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const displayName = String(body.displayName ?? "").trim().slice(0, 60) || null;
  const origin = validSiteOrigin(body.siteOrigin);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(req, res, { error: "That e-mail address doesn't look right." }, 400);
  if (password.length < 6) return sendJson(req, res, { error: "Use a password of at least 6 characters." }, 400);

  const existing = await pool.query("select id from public.users where email = $1", [email]);
  if (existing.rows[0]) return sendJson(req, res, { error: "An account with that e-mail already exists — try logging in." }, 409);

  const hash = await hashPassword(password);
  // Bootstrap: the first account becomes owner when none exists yet;
  // everyone else signs up as member.
  const { rows } = await pool.query(
    `insert into public.users (email, password_hash, display_name, role)
     values ($1,$2,$3, case when exists (select 1 from public.users where role = 'owner') then 'member' else 'owner' end)
     returning *`,
    [email, hash, displayName],
  );
  const user = rows[0];

  try {
    await sendConfirmationEmail(req, user, origin);
  } catch (e) {
    console.error("confirmation mail failed", e);
    await pool.query("delete from public.users where id = $1", [user.id]);
    return sendJson(req, res, { error: "Couldn't send the confirmation e-mail. Please try again." }, 502);
  }
  return sendJson(req, res, { message: "confirm", user: publicUser(user) }, 201);
}

async function handleLogin(req, res) {
  const body = await readJson(req);
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");

  const { rows } = await pool.query("select * from public.users where email = $1", [email]);
  const user = rows[0];
  if (!user) return sendJson(req, res, { error: "E-mail or password is incorrect." }, 401);
  if (!(await verifyPassword(password, user.password_hash))) {
    return sendJson(req, res, { error: "E-mail or password is incorrect." }, 401);
  }
  if (!user.email_verified_at) {
    return sendJson(req, res, { error: "Please confirm your e-mail first — check your inbox.", code: "unconfirmed" }, 403);
  }

  const token = randomToken();
  await pool.query(
    "insert into public.sessions (user_id, token_hash, expires_at) values ($1,$2, now() + interval '30 days')",
    [user.id, sha256Hex(token)],
  );
  return sendJson(req, res, { token, user: publicUser(user) });
}

async function handleResendConfirmation(req, res) {
  const body = await readJson(req);
  const email = String(body.email ?? "").trim().toLowerCase();
  const origin = validSiteOrigin(body.siteOrigin);
  const { rows } = await pool.query("select * from public.users where email = $1", [email]);
  const user = rows[0];
  if (user && !user.email_verified_at) {
    await invalidateTokens(user.id, "confirm");
    try { await sendConfirmationEmail(req, user, origin); } catch (e) { console.error("resend failed", e); }
  }
  return sendJson(req, res, { message: "If an unconfirmed account exists for that e-mail, a new confirmation link is on its way." });
}

async function handleForgot(req, res) {
  const body = await readJson(req);
  const email = String(body.email ?? "").trim().toLowerCase();
  const origin = validSiteOrigin(body.siteOrigin);
  const { rows } = await pool.query("select * from public.users where email = $1", [email]);
  const user = rows[0];
  if (user) {
    await invalidateTokens(user.id, "reset");
    try {
      const token = await makeToken(user.id, "reset", 3600 * 1000, origin);
      const url = `${origin}/#reset=${token}`;
      await sendMail(
        email,
        "Reset your Webshop password",
        `Reset your Webshop password (link valid 1 hour):\n\n${url}\n`,
        emailHtml("Reset your Webshop password (link valid 1 hour):", url, "Choose a new password"),
      );
    } catch (e) { console.error("reset mail failed", e); }
  }
  return sendJson(req, res, { message: "If an account exists for that e-mail, a reset link is on its way." });
}

async function handleReset(req, res) {
  const body = await readJson(req);
  const token = String(body.token ?? "");
  const password = String(body.password ?? "");
  if (password.length < 6) return sendJson(req, res, { error: "Use a password of at least 6 characters." }, 400);

  const row = await findToken(token, "reset");
  if (!row) return sendJson(req, res, { error: "This reset link is invalid or has expired. Request a new one." }, 400);

  const hash = await hashPassword(password);
  await pool.query("update public.users set password_hash = $1 where id = $2", [hash, row.user_id]);
  await pool.query("update public.auth_tokens set used_at = now() where id = $1", [row.id]);
  await pool.query("delete from public.sessions where user_id = $1", [row.user_id]);
  return sendJson(req, res, { message: "Password updated — log in with your new password." });
}

async function handleConfirm(req, res, url) {
  const token = url.searchParams.get("token") ?? "";
  const row = token ? await findToken(token, "confirm") : null;
  const origin = validSiteOrigin(row?.redirect_origin ?? DEFAULT_ORIGIN);
  if (!row) {
    res.writeHead(302, { Location: `${origin}/?confirm=invalid` });
    return res.end();
  }
  await pool.query("update public.users set email_verified_at = now() where id = $1", [row.user_id]);
  await pool.query("update public.auth_tokens set used_at = now() where id = $1", [row.id]);
  res.writeHead(302, { Location: `${origin}/?confirmed=1` });
  return res.end();
}

async function handleMe(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Not logged in." }, 401);
  return sendJson(req, res, { user: { ...publicUser(user), debt_cents: await debtForUser(user.id) } });
}

async function handleProfile(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Not logged in." }, 401);
  const body = await readJson(req);
  const displayName = String(body.display_name ?? "").trim().slice(0, 60) || null;
  const { rows } = await pool.query(
    "update public.users set display_name = $1 where id = $2 returning *",
    [displayName, user.id],
  );
  return sendJson(req, res, { user: publicUser(rows[0]) });
}

async function handleChangePassword(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Not logged in." }, 401);
  const body = await readJson(req);
  const current = String(body.currentPassword ?? "");
  const next = String(body.newPassword ?? "");
  if (next.length < 6) return sendJson(req, res, { error: "Use a password of at least 6 characters." }, 400);
  if (!(await verifyPassword(current, user.password_hash))) {
    return sendJson(req, res, { error: "Current password is wrong." }, 401);
  }
  const hash = await hashPassword(next);
  await pool.query("update public.users set password_hash = $1 where id = $2", [hash, user.id]);
  return sendJson(req, res, { message: "Password updated." });
}

/* ---------------- roles (owner = shop admin, member = customer) ---------------- */

async function requireOwner(req, res) {
  const user = await getSessionUser(req);
  if (!user) {
    sendJson(req, res, { error: "Not logged in." }, 401);
    return null;
  }
  if (user.role !== "owner") {
    sendJson(req, res, { error: "Only the owner can do that." }, 403);
    return null;
  }
  return user;
}

async function handleListUsers(req, res) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const { rows } = await pool.query(
    "select id, email, display_name, role, email_verified_at, created_at from public.users order by created_at asc",
  );
  return sendJson(req, res, { users: rows.map(publicUser) });
}

async function handleSetUserRole(req, res, userId) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
    return sendJson(req, res, { error: "User not found." }, 404);
  }
  const body = await readJson(req);
  const role = String(body.role ?? "");
  if (!ROLES.includes(role)) {
    return sendJson(req, res, { error: "Role must be 'owner' or 'member'." }, 400);
  }
  const { rows: targetRows } = await pool.query("select * from public.users where id = $1", [userId]);
  const target = targetRows[0];
  if (!target) return sendJson(req, res, { error: "User not found." }, 404);
  if (target.role === "owner" && role === "member") {
    const { rows: countRows } = await pool.query(
      "select count(*)::int as owners from public.users where role = 'owner'",
    );
    if (countRows[0].owners <= 1) {
      return sendJson(req, res, { error: "Can't demote the last owner." }, 400);
    }
  }
  const { rows } = await pool.query(
    "update public.users set role = $1 where id = $2 returning *",
    [role, userId],
  );
  return sendJson(req, res, { user: publicUser(rows[0]) });
}

/* ---------------- products (owner adds items, anyone can browse) ---------------- */

function publicProduct(row, variants) {
  return {
    id: row.id,
    name: row.name,
    price_cents: row.price_cents,
    price: row.price_cents / 100,
    price_other_cents: row.price_other_cents ?? null,
    two_parts: !!row.two_parts,
    part1_grams: row.part1_grams ?? 0,
    part2_grams: row.part2_grams ?? 0,
    grams: row.grams ?? 0,
    thumbnail_url: row.thumbnail_url ?? null,
    has_file: !!row.has_file,
    file_name: row.file_name ?? null,
    file_format: row.file_format ?? null,
    created_at: row.created_at,
    variants: variants.map((v) => ({
      id: v.id,
      color_name: v.color_name,
      color_hex: v.color_hex,
      stock: v.stock,
    })),
  };
}

async function listProducts() {
  const { rows: products } = await pool.query(
    `select p.*, pf.file_name, pf.file_format, (pf.product_id is not null) as has_file
     from public.products p
     left join public.product_files pf on pf.product_id = p.id
     order by p.created_at desc`,
  );
  if (!products.length) return [];
  const { rows: variants } = await pool.query(
    "select * from public.product_variants order by sort_order asc, created_at asc",
  );
  const byProduct = new Map();
  for (const v of variants) {
    if (!byProduct.has(v.product_id)) byProduct.set(v.product_id, []);
    byProduct.get(v.product_id).push(v);
  }
  return products.map((p) => publicProduct(p, byProduct.get(p.id) || []));
}

async function handleListProducts(req, res) {
  return sendJson(req, res, { products: await listProducts() });
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;

async function handleCreateProduct(req, res) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const body = await readJson(req, 16_000_000);

  const name = String(body.name ?? "").trim().slice(0, 120);
  if (!name) return sendJson(req, res, { error: "Give the item a name." }, 400);

  const priceValue = Number(body.price);
  if (!Number.isFinite(priceValue) || priceValue < 0) {
    return sendJson(req, res, { error: "Price must be a number (e.g. 12.95)." }, 400);
  }
  const priceCents = Math.round(priceValue * 100);

  const grams = Number(body.grams ?? 0);
  if (!Number.isInteger(grams) || grams < 0) {
    return sendJson(req, res, { error: "Grams per item must be a whole number (0 = unknown)." }, 400);
  }

  const twoParts = body.twoParts === true;
  let priceOtherCents = null, part1Grams = 0, part2Grams = 0;
  if (twoParts) {
    const po = Number(body.priceOther);
    if (!Number.isFinite(po) || po < 0) {
      return sendJson(req, res, { error: "Two-part items need a price for other filaments." }, 400);
    }
    priceOtherCents = Math.round(po * 100);
    part1Grams = Number(body.part1Grams ?? 0);
    part2Grams = Number(body.part2Grams ?? 0);
    if (!Number.isInteger(part1Grams) || part1Grams < 0 || !Number.isInteger(part2Grams) || part2Grams < 0) {
      return sendJson(req, res, { error: "Part grams must be whole numbers (0 or more)." }, 400);
    }
  }

  let thumbnailUrl = String(body.thumbnailUrl ?? "").trim();
  if (thumbnailUrl) {
    try {
      const u = new URL(thumbnailUrl);
      if (!["http:", "https:"].includes(u.protocol)) throw new Error("bad protocol");
      thumbnailUrl = u.toString();
    } catch {
      return sendJson(req, res, { error: "Thumbnail must be an http(s) image URL." }, 400);
    }
    if (thumbnailUrl.length > 2000) return sendJson(req, res, { error: "Thumbnail URL is too long." }, 400);
  } else {
    thumbnailUrl = null;
  }

  const rawVariants = Array.isArray(body.variants) ? body.variants : [];
  if (!rawVariants.length || rawVariants.length > 20) {
    return sendJson(req, res, { error: "Add at least one colour variant (max 20)." }, 400);
  }
  const variants = [];
  const seenColors = new Set();
  for (const raw of rawVariants) {
    const colorName = String(raw?.colorName ?? "").trim().slice(0, 60);
    if (!colorName) return sendJson(req, res, { error: "Every variant needs a colour name." }, 400);
    const key = colorName.toLowerCase();
    if (seenColors.has(key)) return sendJson(req, res, { error: `Duplicate colour variant: ${colorName}.` }, 400);
    seenColors.add(key);
    let colorHex = String(raw?.colorHex ?? "#888888").trim();
    if (!/^#[0-9a-f]{6}$/i.test(colorHex)) {
      return sendJson(req, res, { error: `Colour ${colorName} needs a hex like #C12E1F.` }, 400);
    }
    colorHex = colorHex.toUpperCase();
    const stock = Number(raw?.stock);
    if (!Number.isInteger(stock) || stock < 0) {
      return sendJson(req, res, { error: `Stock for ${colorName} must be a whole number (0 or more).` }, 400);
    }
    variants.push({ colorName, colorHex, stock });
  }

  // Optional model file (.stl/.3mf), sent base64-encoded by the owner form.
  let modelFile = null;
  if (body.fileBase64 !== undefined || body.fileName !== undefined) {
    const fileName = String(body.fileName ?? "").trim().slice(0, 200);
    const ext = fileName.split(".").pop()?.toLowerCase();
    if (!fileName || (ext !== "stl" && ext !== "3mf")) {
      return sendJson(req, res, { error: "Model file must be a .stl or .3mf file." }, 400);
    }
    const b64 = String(body.fileBase64 ?? "").replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return sendJson(req, res, { error: "Model file data is invalid." }, 400);
    }
    const data = Buffer.from(b64, "base64");
    if (!data.length) return sendJson(req, res, { error: "Model file is empty." }, 400);
    if (data.length > MAX_FILE_BYTES) {
      return sendJson(req, res, { error: "Model file is too large (max 10 MB)." }, 400);
    }
    modelFile = { fileName, format: ext, data };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "insert into public.products (name, price_cents, thumbnail_url, grams, price_other_cents, two_parts, part1_grams, part2_grams) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *",
      [name, priceCents, thumbnailUrl, grams, priceOtherCents, twoParts, part1Grams, part2Grams],
    );
    const product = rows[0];
    const inserted = [];
    for (let i = 0; i < variants.length; i++) {
      const v = variants[i];
      const { rows: vrows } = await client.query(
        "insert into public.product_variants (product_id, color_name, color_hex, stock, sort_order) values ($1,$2,$3,$4,$5) returning *",
        [product.id, v.colorName, v.colorHex, v.stock, i],
      );
      inserted.push(vrows[0]);
    }
    if (modelFile) {
      await client.query(
        "insert into public.product_files (product_id, file_name, file_format, file_data) values ($1,$2,$3,$4)",
        [product.id, modelFile.fileName, modelFile.format, modelFile.data],
      );
    }
    await client.query("COMMIT");
    if (modelFile) {
      product.has_file = true;
      product.file_name = modelFile.fileName;
      product.file_format = modelFile.format;
    }
    return sendJson(req, res, { product: publicProduct(product, inserted) }, 201);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ---------------- orders (logged-in users order; pending = debt) ---------------- */

const ORDER_STATUSES = ["pending", "paid", "cancelled"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicOrder(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    buyer_email: row.buyer_email ?? null,
    product_id: row.product_id,
    variant_id: row.variant_id,
    product_name: row.product_name,
    color_name: row.color_name,
    color_hex: row.color_hex,
    unit_price_cents: row.unit_price_cents,
    quantity: row.quantity,
    total_cents: row.total_cents,
    filament_grams: row.filament_grams ?? 0,
    part1_name: row.part1_name ?? null,
    part1_hex: row.part1_hex ?? null,
    part2_name: row.part2_name ?? null,
    part2_hex: row.part2_hex ?? null,
    status: row.status,
    created_at: row.created_at,
  };
}

async function debtForUser(userId) {
  const { rows } = await pool.query(
    "select coalesce(sum(total_cents), 0)::int as debt_cents from public.orders where user_id = $1 and status = 'pending'",
    [userId],
  );
  return rows[0].debt_cents;
}

async function handleCreateOrder(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to place an order." }, 401);
  const body = await readJson(req);
  const productId = String(body.productId ?? "");
  const variantId = String(body.variantId ?? "");
  const quantity = Number(body.quantity ?? 1);
  if (Array.isArray(body.parts)) return handleCreateTwoPartOrder(req, res, user, body, quantity);
  if (!UUID_RE.test(productId) || !UUID_RE.test(variantId)) {
    return sendJson(req, res, { error: "Pick a product and a colour variant." }, 400);
  }
  if (!Number.isInteger(quantity) || quantity < 1) {
    return sendJson(req, res, { error: "Quantity must be 1 or more." }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `select p.name as product_name, p.price_cents, p.grams, v.id as variant_id, v.color_name, v.color_hex, v.stock
       from public.product_variants v join public.products p on p.id = v.product_id
       where v.id = $1 and v.product_id = $2 for update of v`,
      [variantId, productId],
    );
    const variant = rows[0];
    if (!variant) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That variant doesn't exist for this product." }, 400);
    }
    if (variant.stock < quantity) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: `Only ${variant.stock} in stock for ${variant.color_name}.` }, 400);
    }
    await client.query("update public.product_variants set stock = stock - $1 where id = $2", [quantity, variantId]);

    // Filament consumption: if the product has grams and a shop filament
    // with a tracked stock_kg matches the variant colour, deduct it.
    let filamentLineId = null, filamentName = null, filamentGrams = 0;
    if ((variant.grams || 0) > 0) {
      const { rows: srows } = await client.query(
        "select filaments from public.shop_settings where id = 1 for update",
      );
      const filaments = srows[0]?.filaments || [];
      const idx = filaments.findIndex(
        (f) => typeof f.stock_kg === "number" &&
          String(f.name).toLowerCase() === String(variant.color_name).trim().toLowerCase(),
      );
      if (idx >= 0) {
        filamentGrams = variant.grams * quantity;
        const neededKg = filamentGrams / 1000;
        if (filaments[idx].stock_kg < neededKg) {
          await client.query("ROLLBACK");
          return sendJson(req, res, {
            error: `Not enough ${filaments[idx].line_name} ${filaments[idx].name} filament: need ${filamentGrams} g, have ${Math.round(filaments[idx].stock_kg * 1000)} g.`,
          }, 400);
        }
        filaments[idx] = {
          ...filaments[idx],
          stock_kg: Math.round((filaments[idx].stock_kg - neededKg) * 1000) / 1000,
        };
        await client.query(
          "update public.shop_settings set filaments = $1::jsonb where id = 1",
          [JSON.stringify(filaments)],
        );
        filamentLineId = filaments[idx].line_id;
        filamentName = filaments[idx].name;
      }
    }

    const { rows: orows } = await client.query(
      `insert into public.orders (user_id, product_id, variant_id, product_name, color_name, color_hex, unit_price_cents, quantity, total_cents, filament_line_id, filament_name, filament_grams)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning *`,
      [
        user.id, productId, variantId, variant.product_name, variant.color_name, variant.color_hex,
        variant.price_cents, quantity, variant.price_cents * quantity,
        filamentLineId, filamentName, filamentGrams,
      ],
    );
    await client.query("COMMIT");
    return sendJson(req, res, { order: publicOrder(orows[0]), debt_cents: await debtForUser(user.id) }, 201);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function handleCreateTwoPartOrder(req, res, user, body, quantity) {
  const productId = String(body.productId ?? "");
  if (!UUID_RE.test(productId)) return sendJson(req, res, { error: "Pick a product." }, 400);
  if (!Number.isInteger(quantity) || quantity < 1) {
    return sendJson(req, res, { error: "Quantity must be 1 or more." }, 400);
  }
  if (body.parts.length !== 2) {
    return sendJson(req, res, { error: "Choose a filament for both parts." }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: prows } = await client.query("select * from public.products where id = $1 for update", [productId]);
    const product = prows[0];
    if (!product) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That product doesn't exist." }, 404);
    }
    if (!product.two_parts) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "This item isn't made of two parts." }, 400);
    }

    const { rows: srows } = await client.query(
      "select filaments from public.shop_settings where id = 1 for update",
    );
    const filaments = srows[0]?.filaments || [];

    const parts = [];
    for (const raw of body.parts) {
      const lineId = String(raw?.lineId ?? "");
      const colorName = String(raw?.colorName ?? "").trim();
      const entry = filaments.find(
        (f) => f.line_id === lineId && String(f.name).toLowerCase() === colorName.toLowerCase(),
      );
      if (!entry) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `${colorName || "That filament"} isn't one of the shop filaments.` }, 400);
      }
      parts.push(entry);
    }

    const allBasic = parts.every((p) => p.line_id === "pla-basic");
    const unitPrice = allBasic ? product.price_cents : product.price_other_cents;
    if (unitPrice === null || unitPrice === undefined) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "No price set for this combination." }, 400);
    }

    const partGrams = [product.part1_grams || 0, product.part2_grams || 0];
    const consumed = [0, 0];
    let settingsChanged = false;
    for (let i = 0; i < 2; i++) {
      const entry = parts[i];
      const idx = filaments.findIndex((f) => f.line_id === entry.line_id && f.name === entry.name);
      if (idx < 0 || typeof filaments[idx].stock_kg !== "number") continue;
      const needKg = (partGrams[i] * quantity) / 1000;
      if (filaments[idx].stock_kg < needKg) {
        await client.query("ROLLBACK");
        return sendJson(req, res, {
          error: `Not enough ${entry.line_name} ${entry.name} filament for part ${i + 1}: need ${partGrams[i] * quantity} g, have ${Math.round(filaments[idx].stock_kg * 1000)} g.`,
        }, 400);
      }
      filaments[idx] = { ...filaments[idx], stock_kg: Math.round((filaments[idx].stock_kg - needKg) * 1000) / 1000 };
      consumed[i] = partGrams[i] * quantity;
      settingsChanged = true;
    }
    if (settingsChanged) {
      await client.query("update public.shop_settings set filaments = $1::jsonb where id = 1", [JSON.stringify(filaments)]);
    }

    const { rows: orows } = await client.query(
      `insert into public.orders (user_id, product_id, variant_id, product_name, color_name, color_hex, unit_price_cents, quantity, total_cents,
        filament_line_id, filament_name, filament_grams,
        part1_line_id, part1_name, part1_hex, part2_line_id, part2_name, part2_hex, part1_grams, part2_grams)
       values ($1,$2,null,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) returning *`,
      [
        user.id, productId, product.name,
        `${parts[0].name} + ${parts[1].name}`, parts[0].hex,
        unitPrice, quantity, unitPrice * quantity,
        parts[0].line_id, parts[0].name, consumed[0] + consumed[1],
        parts[0].line_id, parts[0].name, parts[0].hex,
        parts[1].line_id, parts[1].name, parts[1].hex,
        consumed[0], consumed[1],
      ],
    );
    await client.query("COMMIT");
    return sendJson(req, res, { order: publicOrder(orows[0]), debt_cents: await debtForUser(user.id) }, 201);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function handleListOrders(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Not logged in." }, 401);
  const isOwner = user.role === "owner";
  const { rows } = isOwner
    ? await pool.query(
        `select o.*, u.email as buyer_email from public.orders o
         join public.users u on u.id = o.user_id order by o.created_at desc`,
      )
    : await pool.query(
        `select o.*, u.email as buyer_email from public.orders o
         join public.users u on u.id = o.user_id
         where o.user_id = $1 order by o.created_at desc`,
        [user.id],
      );
  return sendJson(req, res, {
    orders: rows.map(publicOrder),
    debt_cents: await debtForUser(user.id),
    is_owner: isOwner,
  });
}

async function handleSetOrderStatus(req, res, orderId) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  if (!UUID_RE.test(orderId)) return sendJson(req, res, { error: "Order not found." }, 404);
  const body = await readJson(req);
  const status = String(body.status ?? "");
  if (!ORDER_STATUSES.includes(status)) {
    return sendJson(req, res, { error: "Status must be 'pending', 'paid' or 'cancelled'." }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("select * from public.orders where id = $1 for update", [orderId]);
    const order = rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Order not found." }, 404);
    }
    if (order.status === "cancelled") {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Cancelled orders can't be changed." }, 400);
    }
    if (status === "cancelled" && order.variant_id) {
      await client.query(
        "update public.product_variants set stock = stock + $1 where id = $2",
        [order.quantity, order.variant_id],
      );
    }
    if (status === "cancelled" && (order.filament_grams || 0) > 0 && order.filament_line_id && !order.part1_line_id) {
      const { rows: srows } = await client.query(
        "select filaments from public.shop_settings where id = 1 for update",
      );
      const filaments = srows[0]?.filaments || [];
      const idx = filaments.findIndex(
        (f) => f.line_id === order.filament_line_id && f.name === order.filament_name && typeof f.stock_kg === "number",
      );
      if (idx >= 0) {
        filaments[idx] = {
          ...filaments[idx],
          stock_kg: Math.round((filaments[idx].stock_kg + order.filament_grams / 1000) * 1000) / 1000,
        };
        await client.query(
          "update public.shop_settings set filaments = $1::jsonb where id = 1",
          [JSON.stringify(filaments)],
        );
      }
    }
    if (status === "cancelled" && order.part1_line_id) {
      const { rows: srows } = await client.query(
        "select filaments from public.shop_settings where id = 1 for update",
      );
      const filaments = srows[0]?.filaments || [];
      let changed = false;
      const partsRefund = [
        { lineId: order.part1_line_id, name: order.part1_name, grams: order.part1_grams || 0 },
        { lineId: order.part2_line_id, name: order.part2_name, grams: order.part2_grams || 0 },
      ];
      for (const part of partsRefund) {
        if (!part.grams || !part.lineId) continue;
        const idx = filaments.findIndex(
          (f) => f.line_id === part.lineId && f.name === part.name && typeof f.stock_kg === "number",
        );
        if (idx >= 0) {
          filaments[idx] = {
            ...filaments[idx],
            stock_kg: Math.round((filaments[idx].stock_kg + part.grams / 1000) * 1000) / 1000,
          };
          changed = true;
        }
      }
      if (changed) {
        await client.query(
          "update public.shop_settings set filaments = $1::jsonb where id = 1",
          [JSON.stringify(filaments)],
        );
      }
    }
    const { rows: updated } = await client.query(
      "update public.orders set status = $1 where id = $2 returning *",
      [status, orderId],
    );
    await client.query("COMMIT");
    const { rows: withEmail } = await pool.query(
      "select o.*, u.email as buyer_email from public.orders o join public.users u on u.id = o.user_id where o.id = $1",
      [orderId],
    );
    return sendJson(req, res, { order: publicOrder(withEmail[0] || updated[0]) });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function handleGetProductFile(req, res, productId) {
  // Public on purpose: previews + card thumbnails work without login.
  // (Ordering still requires an account; model files act like product photos.)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)) {
    return sendJson(req, res, { error: "Item not found." }, 404);
  }
  const { rows } = await pool.query(
    "select file_name, file_format, file_data from public.product_files where product_id = $1",
    [productId],
  );
  const file = rows[0];
  if (!file) return sendJson(req, res, { error: "This item has no model file." }, 404);
  const type = file.file_format === "3mf" ? "model/3mf" : "model/stl";
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": file.file_data.length,
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.file_name)}`,
  });
  return res.end(file.file_data);
}

/* ---------------- shop-wide filaments (owner sets, applies to every product preview) ---------------- */

const FILAMENT_BY_KEY = new Map();
for (const line of FILAMENT_LINES) {
  for (const [name, hex] of line.colors) {
    FILAMENT_BY_KEY.set(`${line.id}:${name.toLowerCase()}`, {
      line_id: line.id,
      line_name: line.name,
      name,
      hex,
      finish: line.finish,
    });
  }
}

async function handleGetShopFilaments(req, res) {
  const { rows } = await pool.query("select filaments from public.shop_settings where id = 1");
  return sendJson(req, res, { filaments: rows[0]?.filaments ?? [] });
}

async function handleSetShopFilaments(req, res) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const body = await readJson(req);
  const raw = Array.isArray(body.filaments) ? body.filaments : null;
  if (!raw || raw.length > 50) {
    return sendJson(req, res, { error: "Send a list of at most 50 filaments." }, 400);
  }
  const picked = [];
  const seen = new Set();
  for (const entry of raw) {
    const lineId = String(entry?.lineId ?? "");
    const colorName = String(entry?.colorName ?? "").trim();
    const found = FILAMENT_BY_KEY.get(`${lineId}:${colorName.toLowerCase()}`);
    if (!found) {
      return sendJson(req, res, { error: `Unknown filament: ${lineId} / ${colorName}.` }, 400);
    }
    const key = `${found.line_id}:${found.name.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      let stockKg = entry?.stock_kg ?? entry?.stockKg ?? null;
      if (stockKg !== null && stockKg !== "") {
        stockKg = Number(stockKg);
        if (!Number.isFinite(stockKg) || stockKg < 0) {
          return sendJson(req, res, { error: `Stock for ${found.name} must be kg (0 or more).` }, 400);
        }
        stockKg = Math.round(stockKg * 1000) / 1000;
      } else {
        stockKg = null;
      }
      picked.push({ ...found, stock_kg: stockKg });
    }
  }
  const { rows } = await pool.query(
    "update public.shop_settings set filaments = $1::jsonb where id = 1 returning filaments",
    [JSON.stringify(picked)],
  );
  return sendJson(req, res, { filaments: rows[0].filaments });
}

/* ---- add shop filament by URL, verified twice: live store page + catalogue ---- */

const LINE_BY_HANDLE = new Map();
for (const line of FILAMENT_LINES) {
  const m = String(line.storeUrl || "").match(/\/products\/([^/?]+)/);
  if (m) LINE_BY_HANDLE.set(m[1], line);
  if (line.handle) LINE_BY_HANDLE.set(line.handle, line);
}
for (const [alias, id] of [["pla-silk-filament", "pla-silk"], ["pla-matte-filament", "pla-matte"]]) {
  const line = FILAMENT_LINES.find((l) => l.id === id);
  if (line) LINE_BY_HANDLE.set(alias, line);
}

const normalizeName = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function colorNameFromVariant(variantName) {
  let s = String(variantName || "").split(" / ")[0].trim();
  s = s.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const dash = s.indexOf(" - ");
  return dash >= 0 ? s.slice(dash + 3).trim() : s;
}

async function fetchStoreVariants(host, handle) {
  const url = `https://${host}/en/products/${handle}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      "Accept-Language": "en",
    },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`store page responded ${res.status}`);
  const html = await res.text();

  const variants = [];
  const seen = new Set();
  let title = "";
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    if (node["@type"] === "Product" && node.hasVariant && typeof node.name === "string" && !title) {
      title = node.name;
    }
    for (const v of node.hasVariant || []) {
      const id = String(v.sku || "");
      if (id && !seen.has(id)) {
        seen.add(id);
        variants.push({ id, name: v.name || "", image: v.image || "" });
      }
    }
    Object.values(node).forEach(visit);
  };
  for (const block of html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(block[1])); } catch { /* not usable JSON-LD */ }
  }
  if (!variants.length) {
    const flat = html.replace(/\\"/g, '"');
    const re = /"sku":\s*"(\d+)"[^}]*?"image":\s*"([^"]+)"[^}]*?"name":\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(flat)) !== null) {
      if (!seen.has(m[1])) { seen.add(m[1]); variants.push({ id: m[1], image: m[2], name: m[3] }); }
    }
  }
  if (!title && variants.length) {
    const first = String(variants[0].name).split(" / ")[0].replace(/\s*\([^)]*\)\s*$/, "");
    title = first.split(" - ")[0].trim();
  }
  return { title, variants };
}

async function handleResolveShopFilament(req, res) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const body = await readJson(req);
  let url;
  try {
    url = new URL(String(body.url ?? "").trim());
  } catch {
    return sendJson(req, res, { error: "That doesn't look like a link — paste the full Bambu Lab product URL." }, 400);
  }
  const host = url.hostname.toLowerCase();
  if (!/(^|\.)bambulab\.com$/.test(host)) {
    return sendJson(req, res, { error: "That link isn't from bambulab.com — verification failed." }, 400);
  }
  const handle = url.pathname.match(/\/products\/([a-z0-9-]+)/i)?.[1]?.toLowerCase();
  const variantId = url.searchParams.get("id") || "";
  if (!handle) return sendJson(req, res, { error: "Couldn't find a product in that link — it should look like …/products/pla-marble?id=…" }, 400);
  if (!variantId) {
    return sendJson(req, res, { error: "The URL needs an exact variant (?id=…) — open the colour on the store page and copy that link." }, 400);
  }
  const fetchHost = host === "bambulab.com" ? "eu.store.bambulab.com" : host;

  let product;
  try {
    product = await fetchStoreVariants(fetchHost, handle);
  } catch (e) {
    console.error("store fetch failed", e);
    return sendJson(req, res, { error: "Couldn't load that product page — verification failed." }, 502);
  }
  if (!product.variants.length) {
    return sendJson(req, res, { error: "No variants found on that page — verification failed." }, 400);
  }
  const title = product.title || handle;
  if (!/pla/i.test(handle) && !/\bPLA\b/.test(title)) {
    return sendJson(req, res, { error: `"${title}" isn't PLA — only PLA filament links can be added.` }, 400);
  }
  const variant = product.variants.find((v) => v.id === variantId);
  if (!variant) {
    return sendJson(req, res, { error: `Variant id ${variantId} wasn't found on that page — verification failed.` }, 400);
  }
  const line = LINE_BY_HANDLE.get(handle);
  if (!line) {
    return sendJson(req, res, { error: `"${title}" isn't in the verified catalogue yet (no official hex) — can't add it.` }, 400);
  }
  const colorName = colorNameFromVariant(variant.name);
  const color = line.colors.find(([n]) => normalizeName(n) === normalizeName(colorName));
  if (!color) {
    return sendJson(req, res, { error: `Colour “${colorName}” isn't in the ${line.name} catalogue — verification failed.` }, 400);
  }
  return sendJson(req, res, {
    filament: {
      line_id: line.id,
      line_name: line.name,
      name: color[0],
      hex: color[1],
      finish: line.finish,
    },
    variant_id: variantId,
    product_title: title,
    store_url: `https://${fetchHost}/en/products/${handle}?id=${variantId}`,
  });
}

/* ---------------- print queue (owner): pending+paid orders grouped per filament colour ---------------- */

const LINE_NAME_BY_ID = new Map(FILAMENT_LINES.map((l) => [l.id, l.name]));

async function handlePrintQueue(req, res) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const { rows } = await pool.query(
    `select o.*, u.email as buyer_email,
            p.grams as product_grams, p.part1_grams, p.part2_grams, p.two_parts
     from public.orders o
     join public.users u on u.id = o.user_id
     left join public.products p on p.id = o.product_id
     where o.status in ('pending', 'paid')
     order by o.created_at asc`,
  );
  const { rows: srows } = await pool.query("select filaments from public.shop_settings where id = 1");
  const shopFilaments = srows[0]?.filaments || [];

  const groups = new Map();
  const addItem = (key, lineId, lineName, colorName, colorHex, item) => {
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        line_id: lineId ?? null,
        line_name: lineName ?? null,
        color_name: colorName,
        color_hex: colorHex ?? null,
        total_grams: 0,
        items: [],
      });
    }
    const g = groups.get(key);
    g.total_grams += item.grams;
    g.items.push(item);
  };

  for (const o of rows) {
    const baseItem = {
      order_id: o.id,
      product_name: o.product_name,
      quantity: o.quantity,
      status: o.status,
      buyer_email: o.buyer_email,
      created_at: o.created_at,
    };
    if (o.part1_line_id || o.part2_line_id) {
      const parts = [
        { lineId: o.part1_line_id, name: o.part1_name, hex: o.part1_hex, grams: (o.part1_grams || 0) * o.quantity, label: "Part 1" },
        { lineId: o.part2_line_id, name: o.part2_name, hex: o.part2_hex, grams: (o.part2_grams || 0) * o.quantity, label: "Part 2" },
      ];
      for (const part of parts) {
        if (!part.lineId) continue;
        addItem(
          `${part.lineId}:${String(part.name).toLowerCase()}`,
          part.lineId,
          LINE_NAME_BY_ID.get(part.lineId) || part.lineId,
          part.name,
          part.hex,
          { ...baseItem, part: part.label, grams: part.grams },
        );
      }
    } else {
      const grams = o.filament_grams > 0 ? o.filament_grams : (o.product_grams || 0) * o.quantity;
      let lineId = o.filament_line_id || null;
      let lineName = lineId ? LINE_NAME_BY_ID.get(lineId) || lineId : null;
      let hex = o.color_hex;
      if (!lineId) {
        const match = shopFilaments.find((f) => String(f.name).toLowerCase() === String(o.color_name).toLowerCase());
        if (match) {
          lineId = match.line_id;
          lineName = match.line_name;
          hex = match.hex;
        }
      }
      addItem(
        lineId ? `${lineId}:${String(o.color_name).toLowerCase()}` : `color:${String(o.color_name).toLowerCase()}`,
        lineId,
        lineName,
        o.color_name,
        hex,
        { ...baseItem, part: null, grams },
      );
    }
  }

  const sorted = [...groups.values()].sort((a, b) => b.total_grams - a.total_grams);
  return sendJson(req, res, {
    groups: sorted,
    total_grams: sorted.reduce((s, g) => s + g.total_grams, 0),
  });
}

async function handleLogout(req, res) {
  const header = req.headers.authorization || "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (token) await pool.query("delete from public.sessions where token_hash = $1", [sha256Hex(token)]);
  return sendJson(req, res, { message: "Logged out." });
}

const apiRoutes = {
  "POST /api/auth/signup": handleSignup,
  "POST /api/auth/login": handleLogin,
  "POST /api/auth/resend-confirmation": handleResendConfirmation,
  "POST /api/auth/forgot": handleForgot,
  "POST /api/auth/reset": handleReset,
  "GET /api/auth/confirm": handleConfirm,
  "GET /api/auth/me": handleMe,
  "PATCH /api/auth/profile": handleProfile,
  "POST /api/auth/change-password": handleChangePassword,
  "POST /api/auth/logout": handleLogout,
  "GET /api/auth/users": handleListUsers,
  "GET /api/products": handleListProducts,
  "POST /api/products": handleCreateProduct,
  "POST /api/orders": handleCreateOrder,
  "GET /api/orders": handleListOrders,
  "GET /api/orders/print-queue": handlePrintQueue,
  "GET /api/shop-filaments": handleGetShopFilaments,
  "PUT /api/shop-filaments": handleSetShopFilaments,
  "POST /api/shop-filaments/resolve": handleResolveShopFilament,
};

/* ---------------- static site ---------------- */

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/config.js", ["config.js", "text/javascript; charset=utf-8"]],
  ["/preview.html", ["preview.html", "text/html; charset=utf-8"]],
  ["/preview.js", ["preview.js", "text/javascript; charset=utf-8"]],
  ["/filaments.js", ["filaments.js", "text/javascript; charset=utf-8"]],
  ["/model3d.js", ["model3d.js", "text/javascript; charset=utf-8"]],
]);

function serveStatic(req, res, pathname) {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) return false;
  const [file, type] = entry;
  fs.readFile(path.join(ROOT, file), (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" });
    res.end(data);
  });
  return true;
}

/* ---------------- server ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }
  if (route === "GET /api/health") return sendJson(req, res, { ok: true });

  const fileMatch = url.pathname.match(/^\/api\/products\/([^/]+)\/file$/);
  if (req.method === "GET" && fileMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handleGetProductFile(req, res, decodeURIComponent(fileMatch[1]));
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  const orderMatch = url.pathname.match(/^\/api\/orders\/([^/]+)$/);
  if (req.method === "PATCH" && orderMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handleSetOrderStatus(req, res, decodeURIComponent(orderMatch[1]));
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  const roleMatch = url.pathname.match(/^\/api\/auth\/users\/([^/]+)\/role$/);
  if (req.method === "PATCH" && roleMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handleSetUserRole(req, res, decodeURIComponent(roleMatch[1]));
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  const handler = apiRoutes[route];
  if (handler) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handler(req, res, url);
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  if (req.method === "GET" && serveStatic(req, res, url.pathname)) return;

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Webshop listening on port ${PORT} (DATABASE_URL ${pool ? "set" : "MISSING"}, RESEND_API_KEY ${RESEND_API_KEY ? "set" : "MISSING"})`);
  if (pool) {
    // Same instance: the Discord bot shares this process (and DB pool).
    startDiscordBot(pool).catch((e) => console.error("Discord bot failed to start:", e));
  }
});
