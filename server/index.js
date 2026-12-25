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
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { FILAMENT_LINES } from "../filaments.js";
import { startDiscordBot } from "./bot.js";
import {
  buildPrintQueue as buildPrintQueueDomain,
  checkRateLimit,
  cleanupExpiredAuthData,
  deductFilamentStock,
  domainError,
  fulfilmentOf,
  getShopFilament,
  isPurchasableFilament,
  insertAudit,
  FILAMENT_STATES,
  listShopFilamentsWithFallback,
  paymentOf,
  setUserCredits,
  syncFilamentMirror,
  transitionOrder,
  upsertShopFilaments,
} from "./domain.js";
import { emailHtml, notifyLowFilament, notifyOrderReady, sendMail } from "./notify.js";

const { Pool } = pg;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 3000);
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const FROM = "Webshop <noreply@webshop.finnrijnhout.com>";
const DEFAULT_ORIGIN = "http://localhost:3000";
const ALLOWED_ORIGINS = new Set(["https://webshop.finnrijnhout.com"]);
const SERVICE_VERSION = "1.1.0";
const MIN_PASSWORD_LENGTH = 10;
const MAX_QUANTITY_PER_ORDER = Number(process.env.MAX_QUANTITY_PER_ORDER || 99);
const MAX_ORDER_TOTAL_CENTS = Number(process.env.MAX_ORDER_TOTAL_CENTS || 1_000_000);
const HOUR_MS = 3600 * 1000;
const FIFTEEN_MIN_MS = 15 * 60 * 1000;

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
    "Access-Control-Allow-Headers": "authorization, content-type, idempotency-key",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    Vary: "Origin",
  };
}

function securityHeaders(req) {
  const proto = String(req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http"))
    .split(",")[0].trim();
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net 'sha256-JdScvVUA/cDmBCFIYLh+HW5jutDgoIZymbVEtFkzU6k='; style-src 'self'; " +
      "img-src 'self' data: https:; connect-src 'self' https://cdn.jsdelivr.net; " +
      "font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  };
  if (proto === "https") {
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  }
  return headers;
}

function sendJson(req, res, body, status = 200) {
  res.writeHead(status, { ...corsHeaders(req), ...securityHeaders(req), "Content-Type": "application/json" });
  res.end(req.method === "HEAD" ? undefined : JSON.stringify(body));
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket?.remoteAddress || "unknown";
}

async function enforceRateLimit(req, res, { scope, keyParts = [], limit, windowMs }) {
  try {
    const result = await checkRateLimit(pool, {
      key: [scope, clientIp(req), ...keyParts].join(":").toLowerCase(),
      limit,
      windowMs,
    });
    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfterSeconds));
      sendJson(req, res, { error: "Too many attempts — please wait a moment and try again.", code: "rate_limited" }, 429);
      return false;
    }
    return true;
  } catch (e) {
    console.error("rate limit check failed", e);
    return true;
  }
}

function idempotencyKeyFrom(req, body) {
  const raw = String(req.headers["idempotency-key"] || body?.idempotencyKey || "").trim();
  if (!raw) return null;
  if (raw.length > 128 || !/^[A-Za-z0-9:_-]+$/.test(raw)) return "__invalid__";
  return raw;
}

async function findOrderByIdempotency(userId, key) {
  if (!key || key === "__invalid__") return null;
  const { rows } = await pool.query(
    "select * from public.orders where user_id = $1 and idempotency_key = $2 limit 1",
    [userId, key],
  );
  return rows[0] || null;
}

function validateQuantity(req, res, quantity) {
  if (!Number.isInteger(quantity) || quantity < 1) {
    sendJson(req, res, { error: "Quantity must be 1 or more." }, 400);
    return false;
  }
  if (quantity > MAX_QUANTITY_PER_ORDER) {
    sendJson(req, res, { error: `Quantity is limited to ${MAX_QUANTITY_PER_ORDER} per order.` }, 400);
    return false;
  }
  return true;
}

function validateOrderTotal(req, res, totalCents) {
  if (totalCents > MAX_ORDER_TOTAL_CENTS) {
    sendJson(req, res, { error: "That order total is too large." }, 400);
    return false;
  }
  return true;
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
    credits_cents: row.credits_cents ?? 0,
    email_verified_at: row.email_verified_at ?? null,
    created_at: row.created_at,
  };
}

function readJson(req, maxBytes = 1_000_000) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let done = false;
    const finish = (value) => {
      if (!done) { done = true; resolve(value); }
    };
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        req.destroy();
        finish({});
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const data = Buffer.concat(chunks).toString("utf8");
      try { finish(data ? JSON.parse(data) : {}); } catch { finish({}); }
    });
    req.on("error", () => finish({}));
  });
}

async function requireDb(req, res) {
  if (pool) return true;
  sendJson(req, res, { error: "Server is missing DATABASE_URL." }, 500);
  return false;
}

/* ---------------- mail (Resend) — sendMail/emailHtml live in notify.js ---------------- */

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

function passwordTooShort(password) {
  return String(password || "").length < MIN_PASSWORD_LENGTH;
}

async function handleSignup(req, res) {
  const body = await readJson(req);
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const displayName = String(body.displayName ?? "").trim().slice(0, 60) || null;
  const origin = validSiteOrigin(body.siteOrigin);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(req, res, { error: "That e-mail address doesn't look right." }, 400);
  if (passwordTooShort(password)) return sendJson(req, res, { error: `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.` }, 400);
  if (!(await enforceRateLimit(req, res, { scope: "signup", keyParts: [email], limit: 5, windowMs: HOUR_MS }))) return;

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
  if (!(await enforceRateLimit(req, res, { scope: "login", keyParts: [email], limit: 10, windowMs: FIFTEEN_MIN_MS }))) return;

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
  if (!(await enforceRateLimit(req, res, { scope: "resend-confirmation", keyParts: [email], limit: 3, windowMs: HOUR_MS }))) return;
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
  if (!(await enforceRateLimit(req, res, { scope: "forgot", keyParts: [email], limit: 3, windowMs: HOUR_MS }))) return;
  const { rows } = await pool.query("select * from public.users where email = $1", [email]);
  const user = rows[0];
  if (user) {
    await invalidateTokens(user.id, "reset");
    try {
      const token = await makeToken(user.id, "reset", 3600 * 1000, origin);
      const url = `${origin}/account.html#reset=${token}`;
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
  if (passwordTooShort(password)) return sendJson(req, res, { error: `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.` }, 400);
  if (!(await enforceRateLimit(req, res, { scope: "reset", limit: 10, windowMs: HOUR_MS }))) return;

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
  return sendJson(req, res, { user: { ...publicUser(user), credits_cents: await creditsForUser(user.id) } });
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
  if (passwordTooShort(next)) return sendJson(req, res, { error: `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.` }, 400);
  if (!(await enforceRateLimit(req, res, { scope: "change-password", keyParts: [user.id], limit: 5, windowMs: HOUR_MS }))) return;
  if (!(await verifyPassword(current, user.password_hash))) {
    return sendJson(req, res, { error: "Current password is wrong." }, 401);
  }
  const hash = await hashPassword(next);
  await pool.query("update public.users set password_hash = $1 where id = $2", [hash, user.id]);
  // Revoke every other session; keep the current one usable.
  const header = req.headers.authorization || "";
  const currentTokenHash = sha256Hex(header.replace(/^Bearer\s+/i, "").trim());
  if (currentTokenHash) {
    await pool.query(
      "delete from public.sessions where user_id = $1 and token_hash <> $2",
      [user.id, currentTokenHash],
    );
  } else {
    await pool.query("delete from public.sessions where user_id = $1", [user.id]);
  }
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
    estimated_minutes: row.estimated_minutes ?? 0,
    archived_at: row.archived_at ?? null,
    thumbnail_url: row.thumbnail_url ?? null,
    has_file: !!row.has_file,
    file_name: row.file_name ?? null,
    file_format: row.file_format ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at ?? null,
    variants: variants.map((v) => ({
      id: v.id,
      color_name: v.color_name,
      color_hex: v.color_hex,
      stock: v.stock,
      archived_at: v.archived_at ?? null,
    })),
  };
}

async function listProducts({ includeArchived = false } = {}) {
  const { rows: products } = await pool.query(
    `select p.*, pf.file_name, pf.file_format, (pf.product_id is not null) as has_file
     from public.products p
     left join public.product_files pf on pf.product_id = p.id
     where ($1::boolean or p.archived_at is null)
     order by p.created_at desc`,
    [includeArchived],
  );
  if (!products.length) return [];
  const { rows: variants } = await pool.query(
    `select * from public.product_variants
     where ($1::boolean or archived_at is null)
     order by sort_order asc, created_at asc`,
    [includeArchived],
  );
  const byProduct = new Map();
  for (const v of variants) {
    if (!byProduct.has(v.product_id)) byProduct.set(v.product_id, []);
    byProduct.get(v.product_id).push(v);
  }
  return products.map((p) => publicProduct(p, byProduct.get(p.id) || []));
}

async function handleListProducts(req, res, url) {
  const user = await getSessionUser(req).catch(() => null);
  const includeArchived = user?.role === "owner"
    && ["1", "true"].includes(String(url?.searchParams?.get("include_archived") || "").toLowerCase());
  return sendJson(req, res, { products: await listProducts({ includeArchived }) });
}

function parseEstimatedMinutes(value) {
  const n = Number(value ?? 0);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function parseModelFile(body) {
  if (body.fileBase64 === undefined && body.fileName === undefined) return null;
  const fileName = String(body.fileName ?? "").trim().slice(0, 200);
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (!fileName || (ext !== "stl" && ext !== "3mf")) {
    throw domainError("Model file must be a .stl or .3mf file.");
  }
  const b64 = String(body.fileBase64 ?? "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw domainError("Model file data is invalid.");
  const data = Buffer.from(b64, "base64");
  if (!data.length) throw domainError("Model file is empty.");
  if (data.length > MAX_FILE_BYTES) throw domainError("Model file is too large (max 10 MB).");
  return {
    fileName,
    format: ext,
    data,
    sha256: sha256Hex(data),
    sizeBytes: data.length,
  };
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
  const estimatedMinutes = parseEstimatedMinutes(body.estimatedMinutes ?? body.estimated_minutes);
  if (estimatedMinutes === null) {
    return sendJson(req, res, { error: "Estimated minutes must be a whole number (0 = unknown)." }, 400);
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
  try {
    modelFile = parseModelFile(body);
  } catch (e) {
    return sendJson(req, res, { error: e.message }, e.statusCode || 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "insert into public.products (name, price_cents, thumbnail_url, grams, estimated_minutes, price_other_cents, two_parts, part1_grams, part2_grams) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *",
      [name, priceCents, thumbnailUrl, grams, estimatedMinutes, priceOtherCents, twoParts, part1Grams, part2Grams],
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
        "insert into public.product_files (product_id, file_name, file_format, file_data, file_sha256, file_size_bytes) values ($1,$2,$3,$4,$5,$6)",
        [product.id, modelFile.fileName, modelFile.format, modelFile.data, modelFile.sha256, modelFile.sizeBytes],
      );
    }
    await insertAudit(client, {
      actorType: "user", actorId: owner.id, action: "product.created",
      entityType: "product", entityId: product.id, after: { name: product.name, price_cents: product.price_cents },
      metadata: { actorEmail: owner.email },
    });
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

/* ---------------- catalogue management (owner edits/archives) ---------------- */

function normalizeThumbnailUrl(value) {
  let thumbnailUrl = String(value ?? "").trim();
  if (!thumbnailUrl) return null;
  const u = new URL(thumbnailUrl);
  if (!["http:", "https:"].includes(u.protocol)) throw domainError("Thumbnail must be an http(s) image URL.");
  thumbnailUrl = u.toString();
  if (thumbnailUrl.length > 2000) throw domainError("Thumbnail URL is too long.");
  return thumbnailUrl;
}

async function handlePatchProduct(req, res, productId) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  if (!UUID_RE.test(productId)) return sendJson(req, res, { error: "Item not found." }, 404);
  const body = await readJson(req, MAX_FILE_BYTES * 2);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("select * from public.products where id = $1 for update", [productId]);
    const product = rows[0];
    if (!product) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Item not found." }, 404);
    }
    const next = { ...product };
    if (body.name !== undefined) {
      next.name = String(body.name ?? "").trim().slice(0, 120);
      if (!next.name) throw domainError("Give the item a name.");
    }
    if (body.price !== undefined) {
      const v = Number(body.price);
      if (!Number.isFinite(v) || v < 0) throw domainError("Price must be 0 or more.");
      next.price_cents = Math.round(v * 100);
    }
    if (body.priceCents !== undefined) {
      const v = Number(body.priceCents);
      if (!Number.isInteger(v) || v < 0) throw domainError("Price cents must be a whole number (0 or more).");
      next.price_cents = v;
    }
    if (body.priceOther !== undefined) {
      if (body.priceOther === null) next.price_other_cents = null;
      else {
        const v = Number(body.priceOther);
        if (!Number.isFinite(v) || v < 0) throw domainError("Other-filament price must be 0 or more.");
        next.price_other_cents = Math.round(v * 100);
      }
    }
    if (body.grams !== undefined) {
      const v = Number(body.grams);
      if (!Number.isInteger(v) || v < 0) throw domainError("Grams must be a whole number (0 or more).");
      next.grams = v;
    }
    if (body.part1Grams !== undefined || body.part1_grams !== undefined) {
      const v = Number(body.part1Grams ?? body.part1_grams);
      if (!Number.isInteger(v) || v < 0) throw domainError("Part grams must be whole numbers (0 or more).");
      next.part1_grams = v;
    }
    if (body.part2Grams !== undefined || body.part2_grams !== undefined) {
      const v = Number(body.part2Grams ?? body.part2_grams);
      if (!Number.isInteger(v) || v < 0) throw domainError("Part grams must be whole numbers (0 or more).");
      next.part2_grams = v;
    }
    if (body.twoParts !== undefined) next.two_parts = body.twoParts === true;
    const est = body.estimatedMinutes !== undefined ? body.estimatedMinutes : body.estimated_minutes;
    if (est !== undefined) {
      const v = parseEstimatedMinutes(est);
      if (v === null) throw domainError("Estimated minutes must be a whole number (0 or more).");
      next.estimated_minutes = v;
    }
    if (body.thumbnailUrl !== undefined || body.thumbnail_url !== undefined) {
      next.thumbnail_url = normalizeThumbnailUrl(body.thumbnailUrl ?? body.thumbnail_url);
    }
    if (body.archived !== undefined) {
      next.archived_at = body.archived ? new Date().toISOString() : null;
    }
    if (body.archived_at !== undefined) next.archived_at = body.archived_at || null;
    if (next.two_parts && (next.price_other_cents === null || next.price_other_cents === undefined)) {
      throw domainError("Two-part items need a price for other filaments.");
    }

    const { rows: updated } = await client.query(
      `update public.products set name = $1, price_cents = $2, thumbnail_url = $3, grams = $4,
         estimated_minutes = $5, price_other_cents = $6, two_parts = $7, part1_grams = $8,
         part2_grams = $9, archived_at = $10 where id = $11 returning *`,
      [next.name, next.price_cents, next.thumbnail_url, next.grams, next.estimated_minutes,
       next.price_other_cents, next.two_parts, next.part1_grams, next.part2_grams,
       next.archived_at, productId],
    );

    let modelFile = null;
    if (body.fileBase64 !== undefined || body.fileName !== undefined) {
      modelFile = parseModelFile(body);
      await client.query(
        `insert into public.product_files (product_id, file_name, file_format, file_data, file_sha256, file_size_bytes)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (product_id) do update set file_name = excluded.file_name,
           file_format = excluded.file_format, file_data = excluded.file_data,
           file_sha256 = excluded.file_sha256, file_size_bytes = excluded.file_size_bytes`,
        [productId, modelFile.fileName, modelFile.format, modelFile.data, modelFile.sha256, modelFile.sizeBytes],
      );
    }
    if (body.removeFile === true) {
      await client.query("delete from public.product_files where product_id = $1", [productId]);
      modelFile = null;
    }
    await insertAudit(client, {
      actorType: "user", actorId: owner.id, action: "product.updated",
      entityType: "product", entityId: productId, before: product, after: updated[0],
      metadata: { actorEmail: owner.email, fileReplaced: !!modelFile },
    });
    await client.query("COMMIT");
    const result = updated[0];
    result.has_file = !!modelFile || (body.removeFile ? false : undefined);
    const variantsRes = await pool.query(
      "select * from public.product_variants where product_id = $1 order by sort_order asc, created_at asc", [productId],
    );
    const fileRes = await pool.query(
      "select file_name, file_format from public.product_files where product_id = $1", [productId],
    );
    result.has_file = !!fileRes.rows[0];
    result.file_name = fileRes.rows[0]?.file_name ?? null;
    result.file_format = fileRes.rows[0]?.file_format ?? null;
    return sendJson(req, res, { product: publicProduct(result, variantsRes.rows) });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e instanceof TypeError && /Invalid URL/.test(e.message)) {
      return sendJson(req, res, { error: "Thumbnail must be an http(s) image URL." }, 400);
    }
    return sendJson(req, res, { error: e.message || "Something went wrong." }, e.statusCode || 400);
  } finally {
    client.release();
  }
}

async function handlePatchVariant(req, res, productId, variantId) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  if (!UUID_RE.test(productId) || !UUID_RE.test(variantId)) {
    return sendJson(req, res, { error: "Variant not found." }, 404);
  }
  const body = await readJson(req);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "select * from public.product_variants where id = $1 and product_id = $2 for update",
      [variantId, productId],
    );
    const variant = rows[0];
    if (!variant) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Variant not found." }, 404);
    }
    const next = { ...variant };
    if (body.colorName !== undefined || body.color_name !== undefined) {
      next.color_name = String(body.colorName ?? body.color_name ?? "").trim().slice(0, 60);
      if (!next.color_name) throw domainError("Every variant needs a colour name.");
    }
    if (body.colorHex !== undefined || body.color_hex !== undefined) {
      let hex = String(body.colorHex ?? body.color_hex ?? "").trim();
      if (!/^#[0-9a-f]{6}$/i.test(hex)) throw domainError("Colour needs a hex like #C12E1F.");
      next.color_hex = hex.toUpperCase();
    }
    if (body.stock !== undefined) {
      const v = Number(body.stock);
      if (!Number.isInteger(v) || v < 0) throw domainError("Stock must be a whole number (0 or more).");
      next.stock = v;
    }
    if (body.archived !== undefined) next.archived_at = body.archived ? new Date().toISOString() : null;
    if (body.archived_at !== undefined) next.archived_at = body.archived_at || null;
    const { rows: updated } = await client.query(
      "update public.product_variants set color_name = $1, color_hex = $2, stock = $3, archived_at = $4 where id = $5 returning *",
      [next.color_name, next.color_hex, next.stock, next.archived_at, variantId],
    );
    await insertAudit(client, {
      actorType: "user", actorId: owner.id, action: "product_variant.updated",
      entityType: "product_variant", entityId: variantId, before: variant, after: updated[0],
      metadata: { actorEmail: owner.email, productId },
    });
    await client.query("COMMIT");
    return sendJson(req, res, { variant: updated[0] });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    return sendJson(req, res, { error: e.message || "Something went wrong." }, e.statusCode || 400);
  } finally {
    client.release();
  }
}

async function handleListAuditLogs(req, res, url) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
  const entityType = url.searchParams.get("entity_type") || "";
  const params = [limit];
  let where = "";
  if (entityType) { params.push(entityType); where = "where entity_type = $2"; }
  const { rows } = await pool.query(
    `select * from public.audit_logs ${where} order by created_at desc limit $1`, params,
  );
  return sendJson(req, res, { audit_logs: rows });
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
    part1_line_id: row.part1_line_id ?? null,
    part2_line_id: row.part2_line_id ?? null,
    part1_grams: row.part1_grams ?? 0,
    part2_grams: row.part2_grams ?? 0,
    filament_line_id: row.filament_line_id ?? null,
    filament_name: row.filament_name ?? null,
    status: row.status,
    fulfilment_status: fulfilmentOf(row),
    payment_status: paymentOf(row),
    estimated_minutes: row.estimated_minutes ?? 0,
    printing_started_at: row.printing_started_at ?? null,
    ready_at: row.ready_at ?? null,
    collected_at: row.collected_at ?? null,
    paid_at: row.paid_at ?? null,
    cancelled_at: row.cancelled_at ?? null,
    waived_at: row.waived_at ?? null,
    credits_paid_cents: row.credits_paid_cents ?? 0,
    created_at: row.created_at,
    updated_at: row.updated_at ?? null,
  };
}

async function creditsForUser(userId) {
  const { rows } = await pool.query(
    "select credits_cents from public.users where id = $1", [userId],
  );
  return rows[0]?.credits_cents ?? 0;
}

async function lockUserCredits(client, userId) {
  const { rows } = await client.query(
    "select credits_cents from public.users where id = $1 for update", [userId],
  );
  return rows[0]?.credits_cents ?? 0;
}

async function deductUserCredits(client, userId, amountCents) {
  const { rows } = await client.query(
    "update public.users set credits_cents = credits_cents - $1 where id = $2 returning credits_cents",
    [amountCents, userId],
  );
  return rows[0]?.credits_cents ?? 0;
}

function insufficientCreditsError(needCents, haveCents) {
  const fmt = (c) => `€ ${(c / 100).toFixed(2).replace(".", ",")}`;
  return domainError(
    `Not enough credits: this order costs ${fmt(needCents)}, you have ${fmt(haveCents)}. Ask an owner to top you up.`,
    402,
  );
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
  if (!validateQuantity(req, res, quantity)) return;
  const idempotencyKey = idempotencyKeyFrom(req, body);
  if (idempotencyKey === "__invalid__") {
    return sendJson(req, res, { error: "Idempotency key is invalid." }, 400);
  }
  if (idempotencyKey) {
    const existing = await findOrderByIdempotency(user.id, idempotencyKey);
    if (existing && existing.product_id === productId && existing.variant_id === variantId && existing.quantity === quantity) {
      return sendJson(req, res, { order: publicOrder(existing), credits_cents: await creditsForUser(user.id), idempotent_replay: true }, 200);
    }
    if (existing) {
      return sendJson(req, res, { error: "This idempotency key was already used for a different order." }, 409);
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const creditsCents = await lockUserCredits(client, user.id);
    const { rows } = await client.query(
      `select p.name as product_name, p.price_cents, p.grams, p.estimated_minutes,
              p.archived_at as product_archived_at,
              v.id as variant_id, v.color_name, v.color_hex, v.stock, v.archived_at as variant_archived_at
       from public.product_variants v join public.products p on p.id = v.product_id
       where v.id = $1 and v.product_id = $2 for update of v`,
      [variantId, productId],
    );
    const variant = rows[0];
    if (!variant || variant.product_archived_at || variant.variant_archived_at) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That variant doesn't exist for this product." }, 400);
    }
    if (!validateOrderTotal(req, res, variant.price_cents * quantity)) {
      await client.query("ROLLBACK");
      return;
    }
    if (creditsCents < variant.price_cents * quantity) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: insufficientCreditsError(variant.price_cents * quantity, creditsCents).message, code: "insufficient_credits", credits_cents: creditsCents }, 402);
    }

    // Availability is filament-driven when tracked: how many items the
    // filament stock (grams) still allows = floor(stock_g / grams_each).
    // Variant stock only remains as fallback for untracked colours.
    let match = null;
    if ((variant.grams || 0) > 0) {
      const shop = await listShopFilamentsWithFallback(client);
      const anyMatch = shop.find(
        (f) => String(f.name).toLowerCase() === String(variant.color_name).trim().toLowerCase(),
      ) || null;
      if (anyMatch && !isPurchasableFilament(anyMatch)) {
        throw domainError(
          `${anyMatch.line_name} ${anyMatch.name} is closed (won't open) and cannot be ordered.`,
        );
      }
      match = anyMatch && anyMatch.stock_grams != null ? anyMatch : null;
    }
    const filamentGrams = match ? variant.grams * quantity : 0;
    if (match) {
      const available = Math.floor(match.stock_grams / variant.grams);
      if (quantity > available) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `Only ${available} x ${variant.product_name} can be made from the ${match.stock_grams} g of ${match.line_name} ${match.name} in stock.` }, 400);
      }
    } else {
      if (variant.stock < quantity) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `Only ${variant.stock} in stock for ${variant.color_name}.` }, 400);
      }
      await client.query("update public.product_variants set stock = stock - $1 where id = $2", [quantity, variantId]);
    }

    const { rows: orows } = await client.query(
      `insert into public.orders (user_id, product_id, variant_id, product_name, color_name, color_hex,
         unit_price_cents, quantity, total_cents, filament_line_id, filament_name, filament_grams,
         fulfilment_status, payment_status, status, estimated_minutes, idempotency_key, paid_at, credits_paid_cents)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'queued','paid','paid',$13,$14, now(), $15) returning *`,
      [
        user.id, productId, variantId, variant.product_name, variant.color_name, variant.color_hex,
        variant.price_cents, quantity, variant.price_cents * quantity,
        match?.line_id ?? null, match ? (match.color_name || match.name) : null, filamentGrams,
        (variant.estimated_minutes || 0) * quantity, idempotencyKey,
        variant.price_cents * quantity,
      ],
    );
    const order = orows[0];

    let deductedFilament = null;
    if (match && filamentGrams > 0) {
      const r = await deductFilamentStock(client, {
        lineId: match.line_id, name: match.color_name || match.name,
        grams: filamentGrams, orderId: order.id,
        actor: { type: "user", id: user.id }, reason: "order",
      });
      deductedFilament = r.filament;
      await syncFilamentMirror(client);
    }
    await deductUserCredits(client, user.id, order.total_cents);
    await insertAudit(client, {
      actorType: "user", actorId: user.id, action: "order.created",
      entityType: "order", entityId: order.id, after: publicOrder(order),
      metadata: { actorEmail: user.email, idempotencyKey, creditsPaidCents: order.total_cents },
    });
    await client.query("COMMIT");
    if (deductedFilament) notifyLowFilament(deductedFilament).catch(() => {});
    return sendJson(req, res, { order: publicOrder(order), credits_cents: await creditsForUser(user.id) }, 201);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.code === "23505" && idempotencyKey) {
      const existing = await findOrderByIdempotency(user.id, idempotencyKey);
      if (existing) {
        return sendJson(req, res, { order: publicOrder(existing), credits_cents: await creditsForUser(user.id), idempotent_replay: true }, 200);
      }
    }
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }
}

async function handleCreateTwoPartOrder(req, res, user, body, quantity) {
  const productId = String(body.productId ?? "");
  if (!UUID_RE.test(productId)) return sendJson(req, res, { error: "Pick a product." }, 400);
  if (!validateQuantity(req, res, quantity)) return;
  if (body.parts.length !== 2) {
    return sendJson(req, res, { error: "Choose a filament for both parts." }, 400);
  }
  const idempotencyKey = idempotencyKeyFrom(req, body);
  if (idempotencyKey === "__invalid__") {
    return sendJson(req, res, { error: "Idempotency key is invalid." }, 400);
  }
  if (idempotencyKey) {
    const existing = await findOrderByIdempotency(user.id, idempotencyKey);
    if (existing) {
      return sendJson(req, res, { order: publicOrder(existing), credits_cents: await creditsForUser(user.id), idempotent_replay: true }, 200);
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const creditsCents = await lockUserCredits(client, user.id);
    const { rows: prows } = await client.query("select * from public.products where id = $1 for update", [productId]);
    const product = prows[0];
    if (!product) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That product doesn't exist." }, 404);
    }
    if (!product.two_parts || product.archived_at) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: product.archived_at ? "That product doesn't exist." : "This item isn't made of two parts." }, product.archived_at ? 404 : 400);
    }

    const parts = [];
    for (const raw of body.parts) {
      const lineId = String(raw?.lineId ?? "");
      const colorName = String(raw?.colorName ?? "").trim();
      let entry = await getShopFilament(client, lineId, colorName, { includeInactive: true }).catch(() => null);
      if (!entry) {
        // Legacy JSON fallback (pre-migration safety).
        const shop = await listShopFilamentsWithFallback(client);
        const legacy = shop.find(
          (f) => f.line_id === lineId && String(f.name).toLowerCase() === colorName.toLowerCase(),
        );
        entry = legacy ? { ...legacy, color_name: legacy.color_name || legacy.name } : null;
      }
      if (!entry) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `${colorName || "That filament"} isn't one of the shop filaments.` }, 400);
      }
      parts.push({
        line_id: entry.line_id,
        line_name: entry.line_name,
        name: entry.color_name || entry.name,
        hex: entry.hex,
        stock_grams: entry.stock_grams ?? null,
      });
    }

    const allBasic = parts.every((p) => p.line_id === "pla-basic");
    const unitPrice = allBasic ? product.price_cents : product.price_other_cents;
    if (unitPrice === null || unitPrice === undefined) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "No price set for this combination." }, 400);
    }

    if (!validateOrderTotal(req, res, unitPrice * quantity)) {
      await client.query("ROLLBACK");
      return;
    }
    if (creditsCents < unitPrice * quantity) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: insufficientCreditsError(unitPrice * quantity, creditsCents).message, code: "insufficient_credits", credits_cents: creditsCents }, 402);
    }
    const partGrams = [product.part1_grams || 0, product.part2_grams || 0];
    // Pre-check tracked stock for a clear part-specific error.
    for (let i = 0; i < 2; i++) {
      if (parts[i].stock_grams != null && parts[i].stock_grams < partGrams[i] * quantity) {
        await client.query("ROLLBACK");
        return sendJson(req, res, {
          error: `Not enough ${parts[i].line_name} ${parts[i].name} filament for part ${i + 1}: need ${partGrams[i] * quantity} g, have ${parts[i].stock_grams} g.`,
        }, 400);
      }
    }

    const { rows: orows } = await client.query(
      `insert into public.orders (user_id, product_id, variant_id, product_name, color_name, color_hex, unit_price_cents, quantity, total_cents,
        filament_line_id, filament_name, filament_grams,
        part1_line_id, part1_name, part1_hex, part2_line_id, part2_name, part2_hex, part1_grams, part2_grams,
        fulfilment_status, payment_status, status, estimated_minutes, idempotency_key, paid_at, credits_paid_cents)
       values ($1,$2,null,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'queued','paid','paid',$20,$21, now(), $22) returning *`,
      [
        user.id, productId, product.name,
        `${parts[0].name} + ${parts[1].name}`, parts[0].hex,
        unitPrice, quantity, unitPrice * quantity,
        parts[0].line_id, parts[0].name, 0,
        parts[0].line_id, parts[0].name, parts[0].hex,
        parts[1].line_id, parts[1].name, parts[1].hex,
        partGrams[0] * quantity, partGrams[1] * quantity,
        (product.estimated_minutes || 0) * quantity, idempotencyKey,
        unitPrice * quantity,
      ],
    );
    const order = orows[0];
    const consumed = [0, 0];
    const deductedFilaments = [];
    for (let i = 0; i < 2; i++) {
      if (!partGrams[i]) continue;
      try {
        const r = await deductFilamentStock(client, {
          lineId: parts[i].line_id, name: parts[i].name,
          grams: partGrams[i] * quantity, orderId: order.id,
          actor: { type: "user", id: user.id }, reason: "order",
        });
        consumed[i] = r.deducted || 0;
        if (r.filament) deductedFilaments.push(r.filament);
      } catch (e) {
        throw domainError(`Not enough ${parts[i].line_name} ${parts[i].name} filament for part ${i + 1}: need ${partGrams[i] * quantity} g.`);
      }
    }
    if (consumed[0] + consumed[1] !== 0) {
      await client.query(
        "update public.orders set filament_grams = $1, part1_grams = $2, part2_grams = $3 where id = $4",
        [consumed[0] + consumed[1], consumed[0], consumed[1], order.id],
      );
      order.filament_grams = consumed[0] + consumed[1];
      order.part1_grams = consumed[0];
      order.part2_grams = consumed[1];
      await syncFilamentMirror(client);
    }
    await deductUserCredits(client, user.id, unitPrice * quantity);
    await insertAudit(client, {
      actorType: "user", actorId: user.id, action: "order.created",
      entityType: "order", entityId: order.id, after: publicOrder(order),
      metadata: { actorEmail: user.email, idempotencyKey, creditsPaidCents: unitPrice * quantity },
    });
    await client.query("COMMIT");
    for (const f of deductedFilaments) notifyLowFilament(f).catch(() => {});
    return sendJson(req, res, { order: publicOrder(order), credits_cents: await creditsForUser(user.id) }, 201);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.code === "23505" && idempotencyKey) {
      const existing = await findOrderByIdempotency(user.id, idempotencyKey);
      if (existing) {
        return sendJson(req, res, { order: publicOrder(existing), credits_cents: await creditsForUser(user.id), idempotent_replay: true }, 200);
      }
    }
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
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
    credits_cents: await creditsForUser(user.id),
    is_owner: isOwner,
  });
}

async function handleSetOrderStatus(req, res, orderId) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  if (!UUID_RE.test(orderId)) return sendJson(req, res, { error: "Order not found." }, 404);
  const body = await readJson(req);
  const target = {};
  if (body.status !== undefined) {
    if (!ORDER_STATUSES.includes(String(body.status))) {
      return sendJson(req, res, { error: "Status must be 'pending', 'paid' or 'cancelled'." }, 400);
    }
    target.status = String(body.status);
  }
  if (body.fulfilment_status !== undefined) target.fulfilment_status = String(body.fulfilment_status);
  if (body.fulfilmentStatus !== undefined) target.fulfilment_status = String(body.fulfilmentStatus);
  if (body.payment_status !== undefined) target.payment_status = String(body.payment_status);
  if (body.paymentStatus !== undefined) target.payment_status = String(body.paymentStatus);
  if (!Object.keys(target).length) {
    return sendJson(req, res, { error: "Send a status, fulfilment_status and/or payment_status." }, 400);
  }

  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("select * from public.orders where id = $1 for update", [orderId]);
    const order = rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Order not found." }, 404);
    }
    result = await transitionOrder(client, order, target, {
      type: "user", id: owner.id,
    });
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }

  const { rows: withEmail } = await pool.query(
    "select o.*, u.email as buyer_email from public.orders o join public.users u on u.id = o.user_id where o.id = $1",
    [orderId],
  );
  const updated = withEmail[0] || result.order;
  if (result.becameReady) {
    notifyOrderReady({ order: result.order, buyerEmail: updated.buyer_email }).catch(() => {});
  }
  return sendJson(req, res, { order: publicOrder(updated) });
}

const gzipCache = new Map();

async function handleGetProductFile(req, res, productId) {
  // Public on purpose: previews + card thumbnails work without login.
  // (Ordering still requires an account; model files act like product photos.)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)) {
    return sendJson(req, res, { error: "Item not found." }, 404);
  }
  const { rows } = await pool.query(
    "select file_name, file_format, file_data, file_sha256, file_size_bytes from public.product_files where product_id = $1",
    [productId],
  );
  const file = rows[0];
  if (!file) return sendJson(req, res, { error: "This item has no model file." }, 404);
  const type = file.file_format === "3mf" ? "model/3mf" : "model/stl";
  const hash = file.file_sha256 || sha256Hex(file.file_data);
  const etag = `"${hash}"`;
  const headers = {
    ...corsHeaders(req),
    ...securityHeaders(req),
    "Content-Type": type,
    "Content-Length": file.file_size_bytes ?? file.file_data.length,
    "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.file_name)}`,
    ETag: etag,
    "Cache-Control": "public, max-age=86400, immutable",
  };
  const ifNoneMatch = String(req.headers["if-none-match"] || "");
  if (ifNoneMatch && ifNoneMatch.split(",").map((s) => s.trim()).includes(etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const wantsGzip = /(?:^|,)\s*gzip\b/.test(String(req.headers["accept-encoding"] || ""));
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    return res.end();
  }
  if (wantsGzip) {
    let gz = gzipCache.get(productId);
    if (!gz || gz.hash !== hash) {
      gz = { hash, body: zlib.gzipSync(file.file_data, { level: 6 }) };
      gzipCache.set(productId, gz);
    }
    res.writeHead(200, {
      ...headers,
      "Content-Type": type,
      "Content-Length": gz.body.length,
      "Content-Encoding": "gzip",
      Vary: "Accept-Encoding",
    });
    return res.end(gz.body);
  }
  res.writeHead(200, headers);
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
  const filaments = await listShopFilamentsWithFallback(pool);
  return sendJson(req, res, { filaments });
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
      let stockGrams = null;
      let stockKg = null;
      const gramsRaw = entry?.stock_grams ?? entry?.stockGrams ?? null;
      const kgRaw = entry?.stock_kg ?? entry?.stockKg ?? null;
      if (gramsRaw !== null && gramsRaw !== "") {
        stockGrams = Number(gramsRaw);
        if (!Number.isFinite(stockGrams) || stockGrams < 0) {
          return sendJson(req, res, { error: `Stock for ${found.name} must be grams (0 or more).` }, 400);
        }
        stockGrams = Math.round(stockGrams);
        stockKg = stockGrams / 1000;
      } else if (kgRaw !== null && kgRaw !== "") {
        stockKg = Number(kgRaw);
        if (!Number.isFinite(stockKg) || stockKg < 0) {
          return sendJson(req, res, { error: `Stock for ${found.name} must be kg (0 or more).` }, 400);
        }
        stockKg = Math.round(stockKg * 1000) / 1000;
        stockGrams = Math.round(stockKg * 1000);
      }
      let lowStockGrams = entry?.low_stock_grams ?? entry?.lowStockGrams ?? null;
      if (lowStockGrams !== null && lowStockGrams !== "") {
        lowStockGrams = Number(lowStockGrams);
        if (!Number.isFinite(lowStockGrams) || lowStockGrams < 0) {
          return sendJson(req, res, { error: `Low-stock threshold for ${found.name} must be grams (0 or more).` }, 400);
        }
        lowStockGrams = Math.round(lowStockGrams);
      } else {
        lowStockGrams = null;
      }
      const stateRaw = String(entry?.state ?? "").trim();
      if (stateRaw && !FILAMENT_STATES.includes(stateRaw)) {
        return sendJson(req, res, { error: `State for ${found.name} must be opened, closed_can_open or closed_wont_open.` }, 400);
      }
      picked.push({ ...found, stock_kg: stockKg, stock_grams: stockGrams, low_stock_grams: lowStockGrams, state: stateRaw || undefined });
    }
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const filaments = await upsertShopFilaments(client, picked, { type: "user", id: owner.id });
    await insertAudit(client, {
      actorType: "user", actorId: owner.id, action: "shop_filaments.replaced",
      entityType: "shop_filaments", entityId: "shop", after: { count: filaments.length },
      metadata: { actorEmail: owner.email },
    });
    await client.query("COMMIT");
    return sendJson(req, res, { filaments });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }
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
  const queue = await buildPrintQueueDomain(pool);
  return sendJson(req, res, queue);
}

/* ---------------- cart (logged-in users; checkout creates orders) ---------------- */

async function getOrCreateCart(client, userId) {
  const { rows } = await client.query(
    `insert into public.carts (user_id) values ($1)
     on conflict (user_id) do update set updated_at = now() returning *`,
    [userId],
  );
  return rows[0];
}

function publicCartItem(row) {
  const twoPart = row.kind === "two_part";
  const unit = row.unit_price_cents ?? null;
  return {
    id: row.id,
    product_id: row.product_id,
    product_name: row.product_name,
    variant_id: row.variant_id ?? null,
    kind: row.kind,
    quantity: row.quantity,
    unit_price_cents: unit,
    line_total_cents: unit == null ? null : unit * row.quantity,
    estimated_minutes: (row.estimated_minutes || 0) * row.quantity,
    unavailable: !!row.unavailable,
    color_name: row.variant_color_name ?? null,
    color_hex: row.variant_color_hex ?? null,
    part1_line_id: row.part1_line_id ?? null,
    part1_name: row.part1_name ?? null,
    part1_hex: row.part1_hex ?? null,
    part2_line_id: row.part2_line_id ?? null,
    part2_name: row.part2_name ?? null,
    part2_hex: row.part2_hex ?? null,
    created_at: row.created_at,
  };
}

async function loadCartItems(client, cartId) {
  const { rows } = await client.query(
    `select ci.*, p.name as product_name, p.price_cents, p.price_other_cents,
            p.two_parts as product_two_parts, p.estimated_minutes,
            p.archived_at as product_archived_at,
            v.color_name as variant_color_name, v.color_hex as variant_color_hex,
            v.stock as variant_stock, v.archived_at as variant_archived_at
     from public.cart_items ci
     join public.products p on p.id = ci.product_id
     left join public.product_variants v on v.id = ci.variant_id
     where ci.cart_id = $1
     order by ci.created_at asc`,
    [cartId],
  );
  return rows.map((row) => {
    let unit = null;
    if (row.kind === "two_part") {
      const allBasic = row.part1_line_id === "pla-basic" && row.part2_line_id === "pla-basic";
      unit = allBasic ? row.price_cents : row.price_other_cents;
    } else {
      unit = row.price_cents;
    }
    const unavailable = !!row.product_archived_at
      || (row.kind === "single" && (!row.variant_id || !!row.variant_archived_at))
      || unit === null || unit === undefined;
    return { ...row, unit_price_cents: unit, unavailable };
  });
}

async function buildCartPayload(client, userId) {
  const cart = await getOrCreateCart(client, userId);
  const { rows: urows } = await client.query(
    "select credits_cents from public.users where id = $1", [userId],
  );
  const creditsCents = urows[0]?.credits_cents ?? 0;
  const rows = await loadCartItems(client, cart.id);
  const items = rows.map(publicCartItem);
  return {
    cart: {
      id: cart.id,
      items,
      item_count: items.reduce((s, i) => s + i.quantity, 0),
      total_cents: items.reduce((s, i) => s + (i.line_total_cents || 0), 0),
      unavailable_count: items.filter((i) => i.unavailable).length,
      credits_cents: creditsCents,
    },
  };
}

async function resolveCartShopFilament(client, lineId, colorName) {
  let entry = await getShopFilament(client, lineId, colorName).catch(() => null);
  if (entry) {
    return {
      line_id: entry.line_id, line_name: entry.line_name,
      name: entry.color_name, hex: entry.hex, stock_grams: entry.stock_grams ?? null,
      state: entry.state || "closed_can_open",
    };
  }
  const shop = await listShopFilamentsWithFallback(client);
  const legacy = shop.find(
    (f) => f.line_id === lineId && String(f.name).toLowerCase() === String(colorName).trim().toLowerCase(),
  );
  return legacy ? { ...legacy, name: legacy.color_name || legacy.name } : null;
}

function assertFilamentAvailable(parts, partGrams, quantity) {
  for (let i = 0; i < parts.length; i++) {
    if (!isPurchasableFilament(parts[i])) {
      throw domainError(
        `${parts[i].line_name} ${parts[i].name} is closed (won't open) and cannot be ordered.`,
      );
    }
    const need = (partGrams[i] || 0) * quantity;
    if (need > 0 && parts[i].stock_grams != null && parts[i].stock_grams < need) {
      throw domainError(
        `Not enough ${parts[i].line_name} ${parts[i].name} filament for part ${i + 1}: need ${need} g, have ${parts[i].stock_grams} g.`,
      );
    }
  }
}

async function handleGetCart(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to view your cart." }, 401);
  return sendJson(req, res, await buildCartPayload(pool, user.id));
}

async function handleAddCartItem(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to add items to your cart." }, 401);
  const body = await readJson(req);
  const quantity = Number(body.quantity ?? 1);
  if (!validateQuantity(req, res, quantity)) return;
  const productId = String(body.productId ?? "");
  if (!UUID_RE.test(productId)) return sendJson(req, res, { error: "Pick a product." }, 400);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cart = await getOrCreateCart(client, user.id);
    await client.query("select * from public.carts where id = $1 for update", [cart.id]);
    const { rows: prows } = await client.query(
      "select * from public.products where id = $1 for update", [productId],
    );
    const product = prows[0];
    if (!product || product.archived_at) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That product doesn't exist." }, 404);
    }

    if (Array.isArray(body.parts)) {
      if (!product.two_parts) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: "This item isn't made of two parts." }, 400);
      }
      if (body.parts.length !== 2) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: "Choose a filament for both parts." }, 400);
      }
      const parts = [];
      for (const raw of body.parts) {
        const lineId = String(raw?.lineId ?? "");
        const colorName = String(raw?.colorName ?? "").trim();
        const entry = await resolveCartShopFilament(client, lineId, colorName);
        if (!entry) {
          await client.query("ROLLBACK");
          return sendJson(req, res, { error: `${colorName || "That filament"} isn't one of the shop filaments.` }, 400);
        }
        parts.push(entry);
      }
      const allBasic = parts.every((p) => p.line_id === "pla-basic");
      if (!allBasic && (product.price_other_cents === null || product.price_other_cents === undefined)) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: "No price set for this combination." }, 400);
      }
      const { rows: existingRows } = await client.query(
        `select * from public.cart_items where cart_id = $1 and product_id = $2 and kind = 'two_part'
           and part1_line_id = $3 and lower(part1_name) = lower($4)
           and part2_line_id = $5 and lower(part2_name) = lower($6) for update`,
        [cart.id, productId, parts[0].line_id, parts[0].name, parts[1].line_id, parts[1].name],
      );
      const resultingQty = (existingRows[0]?.quantity || 0) + quantity;
      if (resultingQty > MAX_QUANTITY_PER_ORDER) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `Quantity is limited to ${MAX_QUANTITY_PER_ORDER} per order.` }, 400);
      }
      assertFilamentAvailable(parts, [product.part1_grams || 0, product.part2_grams || 0], resultingQty);

      let item;
      if (existingRows[0]) {
        const { rows } = await client.query(
          "update public.cart_items set quantity = $1 where id = $2 returning *",
          [resultingQty, existingRows[0].id],
        );
        item = rows[0];
      } else {
        const { rows } = await client.query(
          `insert into public.cart_items (cart_id, product_id, variant_id, kind, quantity,
             part1_line_id, part1_name, part1_hex, part2_line_id, part2_name, part2_hex)
           values ($1,$2,null,'two_part',$3,$4,$5,$6,$7,$8,$9) returning *`,
          [cart.id, productId, resultingQty, parts[0].line_id, parts[0].name, parts[0].hex,
           parts[1].line_id, parts[1].name, parts[1].hex],
        );
        item = rows[0];
      }
      await insertAudit(client, {
        actorType: "user", actorId: user.id, action: "cart.item_added",
        entityType: "cart_item", entityId: item.id, after: item,
        metadata: { actorEmail: user.email },
      });
      await client.query("COMMIT");
      const payload = await buildCartPayload(pool, user.id);
      return sendJson(req, res, { ...payload, item: payload.cart.items.find((i) => i.id === item.id) || null }, 201);
    }

    const variantId = String(body.variantId ?? "");
    if (!UUID_RE.test(variantId)) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Pick a colour variant." }, 400);
    }
    if (product.two_parts) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "This item is ordered by choosing a filament per part." }, 400);
    }
    const { rows: vrows } = await client.query(
      "select * from public.product_variants where id = $1 and product_id = $2 for update",
      [variantId, productId],
    );
    const variant = vrows[0];
    if (!variant || variant.archived_at) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That variant doesn't exist for this product." }, 400);
    }
    const { rows: existingRows } = await client.query(
      "select * from public.cart_items where cart_id = $1 and product_id = $2 and variant_id = $3 and kind = 'single' for update",
      [cart.id, productId, variantId],
    );
    const resultingQty = (existingRows[0]?.quantity || 0) + quantity;
    if (resultingQty > MAX_QUANTITY_PER_ORDER) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: `Quantity is limited to ${MAX_QUANTITY_PER_ORDER} per order.` }, 400);
    }
    // Filament-driven availability when a tracked filament matches the colour.
    let trackedMatch = null;
    if ((product.grams || 0) > 0) {
      const shop = await listShopFilamentsWithFallback(client);
      const anyMatch = shop.find(
        (f) => String(f.name).toLowerCase() === String(variant.color_name).trim().toLowerCase(),
      ) || null;
      if (anyMatch && !isPurchasableFilament(anyMatch)) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `${anyMatch.line_name} ${anyMatch.name} is closed (won't open) and cannot be ordered.` }, 400);
      }
      trackedMatch = anyMatch && anyMatch.stock_grams != null ? anyMatch : null;
    }
    if (trackedMatch) {
      const available = Math.floor(trackedMatch.stock_grams / product.grams);
      if (resultingQty > available) {
        await client.query("ROLLBACK");
        return sendJson(req, res, { error: `Only ${available} x ${product.name} can be made from the ${trackedMatch.stock_grams} g of ${trackedMatch.line_name} ${trackedMatch.name} in stock.` }, 400);
      }
    } else if (variant.stock < resultingQty) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: `Only ${variant.stock} in stock for ${variant.color_name}.` }, 400);
    }

    let item;
    if (existingRows[0]) {
      const { rows } = await client.query(
        "update public.cart_items set quantity = $1 where id = $2 returning *",
        [resultingQty, existingRows[0].id],
      );
      item = rows[0];
    } else {
      const { rows } = await client.query(
        `insert into public.cart_items (cart_id, product_id, variant_id, kind, quantity)
         values ($1,$2,$3,'single',$4) returning *`,
        [cart.id, productId, variantId, resultingQty],
      );
      item = rows[0];
    }
    await insertAudit(client, {
      actorType: "user", actorId: user.id, action: "cart.item_added",
      entityType: "cart_item", entityId: item.id, after: item,
      metadata: { actorEmail: user.email },
    });
    await client.query("COMMIT");
    const payload = await buildCartPayload(pool, user.id);
    return sendJson(req, res, { ...payload, item: payload.cart.items.find((i) => i.id === item.id) || null }, 201);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }
}

async function handlePatchCartItem(req, res, itemId) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to edit your cart." }, 401);
  if (!UUID_RE.test(itemId)) return sendJson(req, res, { error: "Cart item not found." }, 404);
  const body = await readJson(req);
  const quantity = Number(body.quantity ?? 1);
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY_PER_ORDER) {
    return sendJson(req, res, { error: `Quantity must be 0–${MAX_QUANTITY_PER_ORDER}.` }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const cart = await getOrCreateCart(client, user.id);
    const { rows } = await client.query(
      "select ci.* from public.cart_items ci join public.carts c on c.id = ci.cart_id where ci.id = $1 and c.user_id = $2 for update of ci",
      [itemId, user.id],
    );
    const item = rows[0];
    if (!item) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Cart item not found." }, 404);
    }
    if (quantity === 0) {
      await client.query("delete from public.cart_items where id = $1", [itemId]);
    } else {
      const { rows: prows } = await client.query("select * from public.products where id = $1", [item.product_id]);
      const product = prows[0];
      if (item.kind === "single" && item.variant_id) {
        const { rows: vrows } = await client.query(
          "select stock, color_name from public.product_variants where id = $1", [item.variant_id],
        );
        let available = vrows[0]?.stock ?? 0;
        if (product && (product.grams || 0) > 0 && vrows[0]) {
          const shop = await listShopFilamentsWithFallback(client);
          const f = shop.find(
            (x) => String(x.name).toLowerCase() === String(vrows[0].color_name).trim().toLowerCase(),
          );
          if (f && typeof f.stock_grams === "number") {
            available = isPurchasableFilament(f) ? Math.floor(f.stock_grams / product.grams) : 0;
          }
        }
        if (quantity > available) {
          await client.query("ROLLBACK");
          return sendJson(req, res, { error: `Only ${available} in stock.` }, 400);
        }
      }
      if (item.kind === "two_part" && product) {
        const parts = [
          await resolveCartShopFilament(client, item.part1_line_id, item.part1_name),
          await resolveCartShopFilament(client, item.part2_line_id, item.part2_name),
        ].filter(Boolean);
        assertFilamentAvailable(parts, [product.part1_grams || 0, product.part2_grams || 0], quantity);
      }
      await client.query("update public.cart_items set quantity = $1 where id = $2", [quantity, itemId]);
    }
    void cart;
    await client.query("COMMIT");
    return sendJson(req, res, await buildCartPayload(pool, user.id));
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }
}

async function handleDeleteCartItem(req, res, itemId) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to edit your cart." }, 401);
  if (!UUID_RE.test(itemId)) return sendJson(req, res, { error: "Cart item not found." }, 404);
  const { rows } = await pool.query(
    `delete from public.cart_items ci using public.carts c
     where ci.cart_id = c.id and ci.id = $1 and c.user_id = $2 returning ci.id`,
    [itemId, user.id],
  );
  if (!rows[0]) return sendJson(req, res, { error: "Cart item not found." }, 404);
  return sendJson(req, res, await buildCartPayload(pool, user.id));
}

async function handleClearCart(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to edit your cart." }, 401);
  await pool.query(
    "delete from public.cart_items ci using public.carts c where ci.cart_id = c.id and c.user_id = $1",
    [user.id],
  );
  return sendJson(req, res, await buildCartPayload(pool, user.id));
}

async function findOrdersByCheckoutKey(userId, key) {
  if (!key || key === "__invalid__") return [];
  const { rows } = await pool.query(
    "select * from public.orders where user_id = $1 and (idempotency_key = $2 or idempotency_key like $2 || ':%') order by created_at asc",
    [userId, key.replace(/%/g, "\\%")],
  );
  return rows;
}

async function handleCheckoutCart(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(req, res, { error: "Log in to check out." }, 401);
  if (!(await enforceRateLimit(req, res, { scope: "checkout", keyParts: [user.id], limit: 20, windowMs: HOUR_MS }))) return;
  const body = await readJson(req).catch(() => ({}));
  const idempotencyKey = idempotencyKeyFrom(req, body);
  if (idempotencyKey === "__invalid__") {
    return sendJson(req, res, { error: "Idempotency key is invalid." }, 400);
  }
  if (idempotencyKey) {
    const replay = await findOrdersByCheckoutKey(user.id, idempotencyKey);
    if (replay.length) {
      const payload = await buildCartPayload(pool, user.id);
      return sendJson(req, res, {
        ...payload, orders: replay.map(publicOrder),
        total_cents: replay.reduce((s, o) => s + o.total_cents, 0),
        credits_cents: await creditsForUser(user.id), idempotent_replay: true,
      }, 200);
    }
  }

  const client = await pool.connect();
  const createdOrders = [];
  const lowFilaments = [];
  try {
    await client.query("BEGIN");
    const cart = await getOrCreateCart(client, user.id);
    await client.query("select * from public.carts where id = $1 for update", [cart.id]);
    const rawItems = (await loadCartItems(client, cart.id)).filter((i) => i.product_id);
    const { rows: itemRows } = await client.query(
      "select * from public.cart_items where cart_id = $1 order by created_at asc for update", [cart.id],
    );
    if (!itemRows.length) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Your cart is empty." }, 400);
    }
    if (rawItems.some((i) => i.unavailable)) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "Some cart items are no longer available — remove them and try again." }, 400);
    }
    const totalCents = rawItems.reduce((s, i) => s + (i.unit_price_cents || 0) * i.quantity, 0);
    if (totalCents > MAX_ORDER_TOTAL_CENTS) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: "That order total is too large." }, 400);
    }
    const creditsCents = await lockUserCredits(client, user.id);
    if (creditsCents < totalCents) {
      await client.query("ROLLBACK");
      return sendJson(req, res, { error: insufficientCreditsError(totalCents, creditsCents).message, code: "insufficient_credits", credits_cents: creditsCents }, 402);
    }

    for (let idx = 0; idx < itemRows.length; idx++) {
      const item = itemRows[idx];
      const quantity = item.quantity;
      const orderKey = idempotencyKey ? `${idempotencyKey}:${item.id}`.slice(0, 128) : null;

      if (item.kind === "two_part") {
        const { rows: prows } = await client.query(
          "select * from public.products where id = $1 for update", [item.product_id],
        );
        const product = prows[0];
        if (!product || product.archived_at || !product.two_parts) {
          throw domainError("A cart item is no longer available.");
        }
        const parts = [];
        for (const [lineId, name] of [[item.part1_line_id, item.part1_name], [item.part2_line_id, item.part2_name]]) {
          const entry = await resolveCartShopFilament(client, lineId, name);
          if (!entry) throw domainError(`${name || "A filament"} isn't one of the shop filaments.`);
          parts.push(entry);
        }
        const allBasic = parts.every((p) => p.line_id === "pla-basic");
        const unitPrice = allBasic ? product.price_cents : product.price_other_cents;
        if (unitPrice === null || unitPrice === undefined) throw domainError("No price set for this combination.");
        const partGrams = [product.part1_grams || 0, product.part2_grams || 0];
        assertFilamentAvailable(parts, partGrams, quantity);

        const { rows: orows } = await client.query(
          `insert into public.orders (user_id, product_id, variant_id, product_name, color_name, color_hex,
             unit_price_cents, quantity, total_cents, filament_line_id, filament_name, filament_grams,
             part1_line_id, part1_name, part1_hex, part2_line_id, part2_name, part2_hex, part1_grams, part2_grams,
             fulfilment_status, payment_status, status, estimated_minutes, idempotency_key, paid_at, credits_paid_cents)
           values ($1,$2,null,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12,$13,$14,$15,$16,$17,$18,
             'queued','paid','paid',$19,$20, now(), $21) returning *`,
          [user.id, product.id, product.name, `${parts[0].name} + ${parts[1].name}`, parts[0].hex,
           unitPrice, quantity, unitPrice * quantity, parts[0].line_id, parts[0].name,
           parts[0].line_id, parts[0].name, parts[0].hex,
           parts[1].line_id, parts[1].name, parts[1].hex,
           partGrams[0] * quantity, partGrams[1] * quantity,
           (product.estimated_minutes || 0) * quantity, orderKey, unitPrice * quantity],
        );
        const order = orows[0];
        const consumed = [0, 0];
        for (let i = 0; i < 2; i++) {
          if (!partGrams[i]) continue;
          const r = await deductFilamentStock(client, {
            lineId: parts[i].line_id, name: parts[i].name, grams: partGrams[i] * quantity,
            orderId: order.id, actor: { type: "user", id: user.id }, reason: "order",
          });
          consumed[i] = r.deducted || 0;
          if (r.filament) lowFilaments.push(r.filament);
        }
        if (consumed[0] + consumed[1] !== 0) {
          await client.query(
            "update public.orders set filament_grams = $1, part1_grams = $2, part2_grams = $3 where id = $4",
            [consumed[0] + consumed[1], consumed[0], consumed[1], order.id],
          );
          order.filament_grams = consumed[0] + consumed[1];
          order.part1_grams = consumed[0];
          order.part2_grams = consumed[1];
        }
        await insertAudit(client, {
          actorType: "user", actorId: user.id, action: "order.created",
          entityType: "order", entityId: order.id, after: publicOrder(order),
          metadata: { actorEmail: user.email, via: "cart_checkout", idempotencyKey },
        });
        createdOrders.push(order);
      } else {
        const { rows: vrows } = await client.query(
          `select p.name as product_name, p.price_cents, p.grams, p.estimated_minutes,
                  v.id as variant_id, v.color_name, v.color_hex, v.stock, v.archived_at as variant_archived_at,
                  p.archived_at as product_archived_at
           from public.product_variants v join public.products p on p.id = v.product_id
           where v.id = $1 and v.product_id = $2 for update of v`,
          [item.variant_id, item.product_id],
        );
        const variant = vrows[0];
        if (!variant || variant.product_archived_at || variant.variant_archived_at) {
          throw domainError("A cart item is no longer available.");
        }
        let match = null;
        if ((variant.grams || 0) > 0) {
          const shop = await listShopFilamentsWithFallback(client);
          const anyMatch = shop.find(
            (f) => String(f.name).toLowerCase() === String(variant.color_name).trim().toLowerCase(),
          ) || null;
          if (anyMatch && !isPurchasableFilament(anyMatch)) {
            throw domainError(
              `${anyMatch.line_name} ${anyMatch.name} is closed (won't open) and cannot be ordered.`,
            );
          }
          match = anyMatch && anyMatch.stock_grams != null ? anyMatch : null;
        }
        const filamentGrams = match ? variant.grams * quantity : 0;
        if (match) {
          const available = Math.floor(match.stock_grams / variant.grams);
          if (quantity > available) {
            throw domainError(`Only ${available} x ${variant.product_name} can be made from the ${match.stock_grams} g of ${match.line_name} ${match.name} in stock.`);
          }
        } else {
          if (variant.stock < quantity) {
            throw domainError(`Only ${variant.stock} in stock for ${variant.color_name}.`);
          }
          await client.query(
            "update public.product_variants set stock = stock - $1 where id = $2",
            [quantity, item.variant_id],
          );
        }
        const { rows: orows } = await client.query(
          `insert into public.orders (user_id, product_id, variant_id, product_name, color_name, color_hex,
             unit_price_cents, quantity, total_cents, filament_line_id, filament_name, filament_grams,
             fulfilment_status, payment_status, status, estimated_minutes, idempotency_key, paid_at, credits_paid_cents)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'queued','paid','paid',$13,$14, now(), $15) returning *`,
          [user.id, item.product_id, item.variant_id, variant.product_name, variant.color_name, variant.color_hex,
           variant.price_cents, quantity, variant.price_cents * quantity,
           match?.line_id ?? null, match ? (match.color_name || match.name) : null, filamentGrams,
           (variant.estimated_minutes || 0) * quantity, orderKey,
           variant.price_cents * quantity],
        );
        const order = orows[0];
        if (match && filamentGrams > 0) {
          const r = await deductFilamentStock(client, {
            lineId: match.line_id, name: match.color_name || match.name, grams: filamentGrams,
            orderId: order.id, actor: { type: "user", id: user.id }, reason: "order",
          });
          if (r.filament) lowFilaments.push(r.filament);
        }
        await insertAudit(client, {
          actorType: "user", actorId: user.id, action: "order.created",
          entityType: "order", entityId: order.id, after: publicOrder(order),
          metadata: { actorEmail: user.email, via: "cart_checkout", idempotencyKey },
        });
        createdOrders.push(order);
      }
    }

    await deductUserCredits(client, user.id, totalCents);
    await client.query("delete from public.cart_items where cart_id = $1", [cart.id]);
    if (lowFilaments.length) await syncFilamentMirror(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.code === "23505" && idempotencyKey) {
      const replay = await findOrdersByCheckoutKey(user.id, idempotencyKey);
      if (replay.length) {
        return sendJson(req, res, {
          orders: replay.map(publicOrder), total_cents: replay.reduce((s, o) => s + o.total_cents, 0),
          credits_cents: await creditsForUser(user.id), idempotent_replay: true,
        }, 200);
      }
    }
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }

  for (const f of lowFilaments) notifyLowFilament(f).catch(() => {});
  const payload = await buildCartPayload(pool, user.id);
  return sendJson(req, res, {
    ...payload,
    orders: createdOrders.map(publicOrder),
    total_cents: createdOrders.reduce((s, o) => s + o.total_cents, 0),
    credits_cents: await creditsForUser(user.id),
  }, 201);
}

async function handleSetUserCredits(req, res, userId) {
  const owner = await requireOwner(req, res);
  if (!owner) return;
  if (!UUID_RE.test(userId)) return sendJson(req, res, { error: "User not found." }, 404);
  const body = await readJson(req);
  let setCents = null;
  let deltaCents = null;
  if (body.delta_cents !== undefined || body.deltaCents !== undefined) {
    deltaCents = Number(body.delta_cents ?? body.deltaCents);
  } else if (body.amount !== undefined) {
    deltaCents = Math.round(Number(body.amount) * 100);
  } else if (body.credits_cents !== undefined || body.creditsCents !== undefined) {
    setCents = Number(body.credits_cents ?? body.creditsCents);
  } else if (body.credits !== undefined) {
    setCents = Math.round(Number(body.credits) * 100);
  } else {
    return sendJson(req, res, { error: "Send credits_cents (set balance) or delta_cents (adjust balance)." }, 400);
  }
  if ((setCents !== null && !Number.isInteger(setCents)) || (deltaCents !== null && !Number.isInteger(deltaCents))) {
    return sendJson(req, res, { error: "Credits must be whole cents." }, 400);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await setUserCredits(client, userId, { setCents, deltaCents }, {
      type: "user", id: owner.id,
    });
    await client.query("COMMIT");
    return sendJson(req, res, { user: publicUser(updated) });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if (e.statusCode) return sendJson(req, res, { error: e.message }, e.statusCode);
    throw e;
  } finally {
    client.release();
  }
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
  "GET /api/audit-logs": handleListAuditLogs,
  "GET /api/cart": handleGetCart,
  "POST /api/cart/items": handleAddCartItem,
  "POST /api/cart/checkout": handleCheckoutCart,
  "DELETE /api/cart": handleClearCart,
};

/* ---------------- static site ---------------- */

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/config.js", ["config.js", "text/javascript; charset=utf-8"]],
  ["/preview.html", ["preview.html", "text/html; charset=utf-8"]],
  ["/cart.html", ["cart.html", "text/html; charset=utf-8"]],
  ["/account.html", ["account.html", "text/html; charset=utf-8"]],
  ["/shop", ["index.html", "text/html; charset=utf-8"]],
  ["/cart", ["cart.html", "text/html; charset=utf-8"]],
  ["/account", ["account.html", "text/html; charset=utf-8"]],
  ["/preview.js", ["preview.js", "text/javascript; charset=utf-8"]],
  ["/filaments.js", ["filaments.js", "text/javascript; charset=utf-8"]],
  ["/model3d.js", ["model3d.js", "text/javascript; charset=utf-8"]],
]);

function serveStatic(req, res, pathname) {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) return false;
  const [file, type] = entry;
  const fullPath = path.join(ROOT, file);
  fs.stat(fullPath, (statErr, stat) => {
    if (statErr) {
      res.writeHead(404, { ...securityHeaders(req), "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
    const headers = {
      ...corsHeaders(req),
      ...securityHeaders(req),
      "Content-Type": type,
      "Cache-Control": "no-cache",
      ETag: etag,
      "Last-Modified": stat.mtime.toUTCString(),
    };
    if (String(req.headers["if-none-match"] || "") === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (req.method === "HEAD") {
      res.writeHead(200, { ...headers, "Content-Length": stat.size });
      return res.end();
    }
    fs.readFile(fullPath, (err, data) => {
      if (err) {
        res.writeHead(404, { ...securityHeaders(req), "Content-Type": "text/plain" });
        return res.end("Not found");
      }
      res.writeHead(200, headers);
      res.end(data);
    });
  });
  return true;
}

/* ---------------- server ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const routeMethod = req.method === "HEAD" ? "GET" : req.method;
  const route = `${routeMethod} ${url.pathname}`;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }
  if (route === "GET /api/health") {
    return sendJson(req, res, { ok: true, version: SERVICE_VERSION });
  }
  if (route === "GET /api/ready") {
    if (!pool) return sendJson(req, res, { ok: false, version: SERVICE_VERSION, database: "missing" }, 503);
    try {
      await pool.query("select 1");
      return sendJson(req, res, { ok: true, version: SERVICE_VERSION, database: "ok" });
    } catch (e) {
      console.error("readiness check failed", e);
      return sendJson(req, res, { ok: false, version: SERVICE_VERSION, database: "error" }, 503);
    }
  }

  const fileMatch = url.pathname.match(/^\/api\/products\/([^/]+)\/file$/);
  if (routeMethod === "GET" && fileMatch) {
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

  const variantMatch = url.pathname.match(/^\/api\/products\/([^/]+)\/variants\/([^/]+)$/);
  if (req.method === "PATCH" && variantMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handlePatchVariant(req, res, decodeURIComponent(variantMatch[1]), decodeURIComponent(variantMatch[2]));
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  const productMatch = url.pathname.match(/^\/api\/products\/([^/]+)$/);
  if (req.method === "PATCH" && productMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handlePatchProduct(req, res, decodeURIComponent(productMatch[1]));
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  const cartItemMatch = url.pathname.match(/^\/api\/cart\/items\/([^/]+)$/);
  if ((req.method === "PATCH" || req.method === "DELETE") && cartItemMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      const itemId = decodeURIComponent(cartItemMatch[1]);
      return req.method === "PATCH"
        ? await handlePatchCartItem(req, res, itemId)
        : await handleDeleteCartItem(req, res, itemId);
    } catch (e) {
      console.error(e);
      return sendJson(req, res, { error: "Something went wrong." }, 500);
    }
  }

  const creditsMatch = url.pathname.match(/^\/api\/auth\/users\/([^/]+)\/credits$/);
  if (req.method === "PATCH" && creditsMatch) {
    if (!(await requireDb(req, res))) return;
    try {
      return await handleSetUserCredits(req, res, decodeURIComponent(creditsMatch[1]));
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

  if (routeMethod === "GET" && /^\/product\/[^/]+\/?$/.test(url.pathname)) {
    if (serveStatic(req, res, "/preview.html")) return;
  }
  if (routeMethod === "GET" && serveStatic(req, res, url.pathname)) return;

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, "0.0.0.0", async () => {
  console.log(`Webshop listening on port ${PORT} (DATABASE_URL ${pool ? "set" : "MISSING"}, RESEND_API_KEY ${RESEND_API_KEY ? "set" : "MISSING"})`);
  if (pool) {
    cleanupExpiredAuthData(pool)
      .then((r) => console.log("auth-data cleanup", r))
      .catch((e) => console.error("auth-data cleanup failed", e));
    const cleanupTimer = setInterval(() => {
      cleanupExpiredAuthData(pool).catch((e) => console.error("auth-data cleanup failed", e));
    }, 24 * 3600 * 1000);
    cleanupTimer.unref?.();
    // Same instance: the Discord bot shares this process (and DB pool).
    startDiscordBot(pool).catch((e) => console.error("Discord bot failed to start:", e));
  }
});
