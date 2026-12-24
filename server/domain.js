// Shared domain services used by both the HTTP API (server/index.js) and
// the Discord bot (server/bot.js): order fulfilment/payment transitions,
// shop-filament stock (normalised table + movement ledger), the print
// queue, audit logging, rate limiting and auth-data cleanup.
//
// The legacy orders.status column (pending/paid/cancelled) is kept in
// sync with the fulfilment/payment pair derived here, so existing
// clients that only understand the old status keep working.

import crypto from "node:crypto";
import { FILAMENT_LINES } from "../filaments.js";

export const FULFILMENT_STATUSES = ["queued", "printing", "ready", "collected", "cancelled"];
export const PAYMENT_STATUSES = ["unpaid", "paid", "waived"];
export const LEGACY_ORDER_STATUSES = ["pending", "paid", "cancelled"];
export const FILAMENT_STATES = ["opened", "closed_can_open", "closed_wont_open"];
export const FILAMENT_STATE_LABELS = {
  opened: "Opened",
  closed_can_open: "Closed (can be opened)",
  closed_wont_open: "Closed (won't open)",
};

export function filamentStateOf(row) {
  const state = row?.state;
  return FILAMENT_STATES.includes(state) ? state : "closed_can_open";
}

export function isPurchasableFilament(row) {
  return filamentStateOf(row) !== "closed_wont_open";
}

const FULFILMENT_FLOW = {
  queued: ["queued", "printing", "ready", "collected", "cancelled"],
  printing: ["printing", "ready", "collected", "cancelled"],
  ready: ["ready", "collected", "cancelled"],
  collected: ["collected"],
  cancelled: ["cancelled"],
};

export const sha256Hex = (input) => crypto.createHash("sha256").update(String(input)).digest("hex");

export function domainError(message, status = 400) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

export function fulfilmentOf(order) {
  if (order?.fulfilment_status) return order.fulfilment_status;
  return order?.status === "cancelled" ? "cancelled" : "queued";
}

export function paymentOf(order) {
  if (order?.payment_status) return order.payment_status;
  if (order?.status === "paid") return "paid";
  if (order?.status === "cancelled") return "waived";
  return "unpaid";
}

export function legacyStatusFor(fulfilmentStatus, paymentStatus) {
  if (fulfilmentStatus === "cancelled") return "cancelled";
  if (paymentStatus === "paid" || paymentStatus === "waived") return "paid";
  return "pending";
}

export function legacyStatusForOrder(order) {
  return legacyStatusFor(fulfilmentOf(order), paymentOf(order));
}

export function isDebtOrder(order) {
  return fulfilmentOf(order) !== "cancelled" && paymentOf(order) === "unpaid";
}

/* ---------------- audit ---------------- */

export async function insertAudit(client, {
  actorType = "system",
  actorId = null,
  action,
  entityType,
  entityId = null,
  before = null,
  after = null,
  metadata = null,
}) {
  await client.query(
    `insert into public.audit_logs (actor_type, actor_id, action, entity_type, entity_id, before_data, after_data, metadata)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb)`,
    [
      actorType,
      actorId == null ? null : String(actorId),
      action,
      entityType,
      entityId == null ? null : String(entityId),
      before == null ? null : JSON.stringify(before),
      after == null ? null : JSON.stringify(after),
      JSON.stringify(metadata || {}),
    ],
  );
}

/* ---------------- shop filaments (table is source of truth) ---------------- */

export function shopFilamentLegacy(row) {
  if (!row) return null;
  return {
    id: row.id,
    line_id: row.line_id,
    line_name: row.line_name,
    name: row.color_name,
    color_name: row.color_name,
    hex: row.hex,
    finish: row.finish,
    stock_grams: row.stock_grams ?? null,
    stock_kg: row.stock_grams == null ? null : row.stock_grams / 1000,
    low_stock_grams: row.low_stock_grams ?? null,
    state: filamentStateOf(row),
    state_label: FILAMENT_STATE_LABELS[filamentStateOf(row)],
    purchasable: isPurchasableFilament(row),
    active: row.active !== false,
    sort_order: row.sort_order ?? 0,
  };
}

export async function listShopFilaments(executor, { includeInactive = false } = {}) {
  const { rows } = await executor.query(
    `select * from public.shop_filaments
     where ($1::boolean or active)
     order by sort_order asc, line_name asc, color_name asc`,
    [includeInactive],
  );
  return rows;
}

export async function listShopFilamentsLegacy(executor, opts) {
  return (await listShopFilaments(executor, opts)).map(shopFilamentLegacy);
}

/** Table first; falls back to the legacy JSON setting if the table is empty. */
export async function listShopFilamentsWithFallback(executor) {
  const rows = await listShopFilaments(executor).catch(() => []);
  if (rows.length) return rows.map(shopFilamentLegacy);
  const { rows: srows } = await executor.query("select filaments from public.shop_settings where id = 1");
  const filaments = srows[0]?.filaments || [];
  return filaments.map((f, i) => ({
    line_id: f.line_id,
    line_name: f.line_name || f.line_id,
    name: f.name,
    color_name: f.name,
    hex: f.hex,
    finish: f.finish || {},
    stock_grams: typeof f.stock_kg === "number" ? Math.round(f.stock_kg * 1000) : null,
    stock_kg: typeof f.stock_kg === "number" ? f.stock_kg : null,
    low_stock_grams: null,
    state: filamentStateOf(f),
    state_label: FILAMENT_STATE_LABELS[filamentStateOf(f)],
    purchasable: isPurchasableFilament(f),
    active: true,
    sort_order: i,
  }));
}

export async function getShopFilament(executor, lineId, colorName, { forUpdate = false, includeInactive = false } = {}) {
  const { rows } = await executor.query(
    `select * from public.shop_filaments
     where line_id = $1 and lower(color_name) = lower($2) and ($3::boolean or active)
     limit 1 ${forUpdate ? "for update" : ""}`,
    [lineId, String(colorName).trim(), includeInactive],
  );
  return rows[0] || null;
}

/** Keep the legacy shop_settings JSON mirror in sync (rollback safety). */
export async function syncFilamentMirror(client) {
  const rows = await listShopFilaments(client);
  const legacy = rows.map(shopFilamentLegacy).map((f) => ({
    line_id: f.line_id,
    line_name: f.line_name,
    name: f.name,
    hex: f.hex,
    finish: f.finish,
    stock_kg: f.stock_kg,
    state: f.state || "closed_can_open",
  }));
  await client.query(
    `insert into public.shop_settings (id, filaments) values (1, $1::jsonb)
     on conflict (id) do update set filaments = excluded.filaments`,
    [JSON.stringify(legacy)],
  );
  return legacy;
}

async function insertMovement(client, { filament, deltaGrams, balanceAfterGrams, reason, orderId = null, actor = {}, note = null, metadata = {} }) {
  const { rows } = await client.query(
    `insert into public.filament_stock_movements
       (filament_id, line_id, color_name, delta_grams, balance_after_grams, reason, order_id, actor_type, actor_id, note, metadata)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) returning id`,
    [
      filament?.id || null,
      filament?.line_id || null,
      filament?.color_name || null,
      deltaGrams,
      balanceAfterGrams ?? null,
      reason,
      orderId || null,
      actor?.type || actor?.actorType || "system",
      actor?.id == null ? null : String(actor.id),
      note,
      JSON.stringify(metadata || {}),
    ],
  );
  return rows[0]?.id || null;
}

export async function deductFilamentStock(client, { lineId, name, grams, orderId = null, actor = {}, reason = "order" }) {
  grams = Number(grams || 0);
  if (!grams) return { filament: null, deducted: 0, movementId: null };
  const row = await getShopFilament(client, lineId, name, { forUpdate: true });
  if (!row) return { filament: null, deducted: 0, movementId: null, missing: true };
  if (!isPurchasableFilament(row)) {
    throw domainError(
      `${row.line_name} ${row.color_name} is closed (won't open) and cannot be used for orders.`,
    );
  }
  if (row.stock_grams == null) return { filament: row, deducted: 0, movementId: null, untracked: true };
  if (row.stock_grams < grams) {
    throw domainError(
      `Not enough ${row.line_name} ${row.color_name} filament: need ${grams} g, have ${row.stock_grams} g.`,
    );
  }
  const balance = row.stock_grams - grams;
  const { rows } = await client.query(
    "update public.shop_filaments set stock_grams = $1 where id = $2 returning *",
    [balance, row.id],
  );
  const movementId = await insertMovement(client, {
    filament: rows[0], deltaGrams: -grams, balanceAfterGrams: balance,
    reason, orderId, actor,
  });
  return { filament: rows[0], deducted: grams, movementId };
}

export async function refundFilamentStock(client, { lineId, name, grams, orderId = null, actor = {}, reason = "cancel_refund" }) {
  grams = Number(grams || 0);
  if (!grams || !lineId) return { filament: null, refunded: 0, movementId: null };
  const row = await getShopFilament(client, lineId, name, { forUpdate: true, includeInactive: true });
  if (!row) return { filament: null, refunded: 0, movementId: null, missing: true };
  if (row.stock_grams == null) return { filament: row, refunded: 0, movementId: null, untracked: true };
  const balance = row.stock_grams + grams;
  const { rows } = await client.query(
    "update public.shop_filaments set stock_grams = $1 where id = $2 returning *",
    [balance, row.id],
  );
  const movementId = await insertMovement(client, {
    filament: rows[0], deltaGrams: grams, balanceAfterGrams: balance,
    reason, orderId, actor,
  });
  return { filament: rows[0], refunded: grams, movementId };
}

export async function setFilamentStock(client, { lineId, name, stockGrams, actor = {}, reason = "manual_adjustment", orderId = null }) {
  const row = await getShopFilament(client, lineId, name, { forUpdate: true, includeInactive: true });
  if (!row) throw domainError("That filament isn't in the shop list.", 404);
  const next = stockGrams == null ? null : Math.round(Number(stockGrams));
  if (next != null && (!Number.isFinite(next) || next < 0)) {
    throw domainError("Filament stock must be 0 or more grams.");
  }
  const { rows } = await client.query(
    "update public.shop_filaments set stock_grams = $1 where id = $2 returning *",
    [next, row.id],
  );
  const delta = (next || 0) - (row.stock_grams || 0);
  let movementId = null;
  if (delta !== 0 || (row.stock_grams == null) !== (next == null)) {
    movementId = await insertMovement(client, {
      filament: rows[0], deltaGrams: delta, balanceAfterGrams: next,
      reason, orderId, actor,
    });
  }
  await syncFilamentMirror(client);
  return { filament: rows[0], movementId, deltaGrams: delta };
}

/** Replace the active shop-filament set (owner PUT). Records movements. */
export async function upsertShopFilaments(client, picked, actor = {}) {
  const seenKeys = new Set();
  for (let i = 0; i < picked.length; i++) {
    const entry = picked[i];
    const stockGrams = entry.stock_grams != null
      ? Math.round(Number(entry.stock_grams))
      : entry.stock_kg == null ? null : Math.round(Number(entry.stock_kg) * 1000);
    const key = `${entry.line_id}:${String(entry.name).toLowerCase()}`;
    seenKeys.add(key);
    const existing = await getShopFilament(client, entry.line_id, entry.name, { forUpdate: true, includeInactive: true });
    if (existing) {
      const nextState = FILAMENT_STATES.includes(entry.state) ? entry.state : filamentStateOf(existing);
      const { rows } = await client.query(
        `update public.shop_filaments
         set line_name = $1, hex = $2, finish = $3::jsonb, stock_grams = $4,
             low_stock_grams = coalesce($5, low_stock_grams), active = true, sort_order = $6, state = $8
         where id = $7 returning *`,
        [
          entry.line_name, entry.hex, JSON.stringify(entry.finish || {}), stockGrams,
          entry.low_stock_grams ?? null, i, existing.id, nextState,
        ],
      );
      const delta = (stockGrams || 0) - (existing.stock_grams || 0);
      if (delta !== 0 || (existing.stock_grams == null) !== (stockGrams == null)) {
        await insertMovement(client, {
          filament: rows[0], deltaGrams: delta, balanceAfterGrams: stockGrams,
          reason: "manual_adjustment", actor,
        });
      }
    } else {
      const nextState = FILAMENT_STATES.includes(entry.state) ? entry.state : "closed_can_open";
      const { rows } = await client.query(
        `insert into public.shop_filaments (line_id, line_name, color_name, hex, finish, stock_grams, low_stock_grams, active, sort_order, state)
         values ($1,$2,$3,$4,$5::jsonb,$6,$7,true,$8,$9) returning *`,
        [
          entry.line_id, entry.line_name, String(entry.name).trim(), entry.hex,
          JSON.stringify(entry.finish || {}), stockGrams,
          entry.low_stock_grams ?? (stockGrams == null ? null : 100), i, nextState,
        ],
      );
      if (stockGrams != null) {
        await insertMovement(client, {
          filament: rows[0], deltaGrams: stockGrams, balanceAfterGrams: stockGrams,
          reason: "manual_adjustment", actor,
        });
      }
    }
  }
  // Deactivate anything no longer picked (history/movements are preserved).
  const activeRows = await listShopFilaments(client);
  for (const row of activeRows) {
    const key = `${row.line_id}:${String(row.color_name).toLowerCase()}`;
    if (!seenKeys.has(key)) {
      await client.query("update public.shop_filaments set active = false where id = $1", [row.id]);
    }
  }
  await syncFilamentMirror(client);
  return listShopFilamentsLegacy(client);
}

export async function setFilamentState(client, { lineId, name, state, actor = {} }) {
  if (!FILAMENT_STATES.includes(state)) {
    throw domainError(`State must be one of: ${FILAMENT_STATES.join(", ")}.`);
  }
  const row = await getShopFilament(client, lineId, name, { forUpdate: true, includeInactive: true });
  if (!row) throw domainError("That filament isn't in the shop list.", 404);
  const before = filamentStateOf(row);
  const { rows } = await client.query(
    "update public.shop_filaments set state = $1 where id = $2 returning *",
    [state, row.id],
  );
  await insertAudit(client, {
    actorType: actor.type || actor.actorType || "system",
    actorId: actor.id ?? null,
    action: "shop_filament.state_changed",
    entityType: "shop_filament",
    entityId: row.id,
    before: { state: before },
    after: { state },
    metadata: { lineId, colorName: name },
  });
  await syncFilamentMirror(client);
  return rows[0];
}

/* ---------------- order transitions ---------------- */

function orderStateSnapshot(order) {
  return {
    status: order.status,
    fulfilment_status: fulfilmentOf(order),
    payment_status: paymentOf(order),
  };
}

/**
 * Apply a fulfilment/payment transition to an already-locked order row.
 * Handles cancellation restocking/refunds, timestamps, the legacy status
 * sync and the audit row. Caller owns BEGIN/COMMIT.
 */
export async function transitionOrder(client, order, target = {}, actor = {}) {
  const currentF = fulfilmentOf(order);
  const currentP = paymentOf(order);
  let nextF = currentF;
  let nextP = currentP;

  if (target.fulfilment_status !== undefined) {
    if (!FULFILMENT_STATUSES.includes(target.fulfilment_status)) {
      throw domainError(`Fulfilment status must be one of: ${FULFILMENT_STATUSES.join(", ")}.`);
    }
    nextF = target.fulfilment_status;
  }
  if (target.payment_status !== undefined) {
    if (!PAYMENT_STATUSES.includes(target.payment_status)) {
      throw domainError(`Payment status must be one of: ${PAYMENT_STATUSES.join(", ")}.`);
    }
    nextP = target.payment_status;
  }
  if (target.status !== undefined) {
    if (!LEGACY_ORDER_STATUSES.includes(target.status)) {
      throw domainError("Status must be 'pending', 'paid' or 'cancelled'.");
    }
    if (target.status === "pending") nextP = "unpaid";
    if (target.status === "paid") nextP = "paid";
    if (target.status === "cancelled") {
      nextF = "cancelled";
      if (nextP === "unpaid") nextP = "waived";
    }
  }
  if (nextF === "cancelled" && currentF !== "cancelled" && nextP === "unpaid") {
    nextP = "waived";
  }
  if (nextF === "cancelled" && nextP === "unpaid") {
    throw domainError("A cancelled order cannot be unpaid — mark it waived or paid.");
  }
  if (currentF === "cancelled" && (nextF !== "cancelled" || nextP !== currentP)) {
    throw domainError("Cancelled orders can't be changed.");
  }
  if (!FULFILMENT_FLOW[currentF]?.includes(nextF)) {
    throw domainError(`Can't move an order from “${currentF}” to “${nextF}”.`);
  }

  // Credits refund: cancelling or reopening (paid -> unpaid) a
  // credits-paid order returns its credits to the buyer.
  let creditsRefunded = 0;
  const paidWithCredits = Number(order.credits_paid_cents || 0);
  if (paidWithCredits > 0
    && ((nextF === "cancelled" && currentF !== "cancelled")
      || (currentP === "paid" && nextP !== "paid"))) {
    creditsRefunded = paidWithCredits;
    await client.query(
      "update public.users set credits_cents = credits_cents + $1 where id = $2",
      [creditsRefunded, order.user_id],
    );
  }

  let refunded = false;
  const lowFilaments = [];
  if (nextF === "cancelled" && currentF !== "cancelled") {
    refunded = true;
    // Variant stock is only a fallback for untracked colours; filament-driven
    // orders (filament_line_id set) never touched it, so don't restock it.
    if (order.variant_id && !order.filament_line_id) {
      await client.query(
        "update public.product_variants set stock = stock + $1 where id = $2",
        [order.quantity, order.variant_id],
      );
    }
    if (order.part1_line_id || order.part2_line_id) {
      for (const part of [
        { lineId: order.part1_line_id, name: order.part1_name, grams: order.part1_grams || 0 },
        { lineId: order.part2_line_id, name: order.part2_name, grams: order.part2_grams || 0 },
      ]) {
        const r = await refundFilamentStock(client, {
          lineId: part.lineId, name: part.name, grams: part.grams,
          orderId: order.id, actor, reason: "cancel_refund",
        });
        if (r.refunded) lowFilaments.push(r.filament);
      }
    } else if (order.filament_line_id && (order.filament_grams || 0) > 0) {
      const r = await refundFilamentStock(client, {
        lineId: order.filament_line_id, name: order.filament_name,
        grams: order.filament_grams, orderId: order.id, actor, reason: "cancel_refund",
      });
      if (r.refunded) lowFilaments.push(r.filament);
    }
    if (lowFilaments.length) await syncFilamentMirror(client);
  }

  const nowIso = new Date().toISOString();
  const printingStartedAt = order.printing_started_at
    || (["printing", "ready", "collected"].includes(nextF) ? nowIso : null);
  const readyAt = order.ready_at
    || (["ready", "collected"].includes(nextF) ? nowIso : null);
  const collectedAt = order.collected_at || (nextF === "collected" ? nowIso : null);
  const cancelledAt = order.cancelled_at || (nextF === "cancelled" ? nowIso : null);
  const paidAt = nextP !== "paid" ? null
    : currentP === "paid" && order.paid_at ? order.paid_at : nowIso;
  const waivedAt = nextP !== "waived" ? null
    : currentP === "waived" && order.waived_at ? order.waived_at : nowIso;
  const legacy = legacyStatusFor(nextF, nextP);

  const { rows } = await client.query(
    `update public.orders
     set fulfilment_status = $1, payment_status = $2, status = $3,
         printing_started_at = $4, ready_at = $5, collected_at = $6,
         paid_at = $7, cancelled_at = $8, waived_at = $9,
         credits_paid_cents = $11
     where id = $10 returning *`,
    [nextF, nextP, legacy, printingStartedAt, readyAt, collectedAt, paidAt, cancelledAt, waivedAt, order.id,
     creditsRefunded ? 0 : paidWithCredits],
  );
  const updated = rows[0];
  const becameReady = nextF === "ready" && currentF !== "ready";
  await insertAudit(client, {
    actorType: actor.type || actor.actorType || "system",
    actorId: actor.id ?? null,
    action: "order.transition",
    entityType: "order",
    entityId: order.id,
    before: orderStateSnapshot(order),
    after: orderStateSnapshot(updated),
    metadata: { becameReady, refunded, creditsRefunded, target },
  });
  return { order: updated, becameReady, refunded, creditsRefunded, lowFilaments };
}

/* ---------------- credits ---------------- */

/** Set or adjust a user's credits balance. Caller owns BEGIN/COMMIT. */
export async function setUserCredits(client, userId, { setCents = null, deltaCents = null } = {}, actor = {}) {
  const { rows } = await client.query(
    "select id, email, credits_cents from public.users where id = $1 for update",
    [userId],
  );
  const user = rows[0];
  if (!user) throw domainError("User not found.", 404);
  const before = Number(user.credits_cents || 0);
  let next;
  if (setCents !== null && setCents !== undefined) {
    next = Math.round(Number(setCents));
    if (!Number.isInteger(next) || next < 0) throw domainError("Credits must be 0 or more.");
  } else {
    const delta = Math.round(Number(deltaCents || 0));
    if (!Number.isFinite(delta)) throw domainError("Credit amount must be a number.");
    next = before + delta;
    if (next < 0) throw domainError("Credits cannot go below 0.");
  }
  const { rows: updated } = await client.query(
    "update public.users set credits_cents = $1 where id = $2 returning *",
    [next, userId],
  );
  await insertAudit(client, {
    actorType: actor.type || actor.actorType || "system",
    actorId: actor.id ?? null,
    action: "user.credits_changed",
    entityType: "user",
    entityId: userId,
    before: { credits_cents: before },
    after: { credits_cents: next },
    metadata: { delta_cents: next - before },
  });
  return updated[0];
}

/* ---------------- print queue ---------------- */

export async function buildPrintQueue(pool) {
  const lineName = new Map(FILAMENT_LINES.map((l) => [l.id, l.name]));
  const { rows } = await pool.query(
    `select o.*, u.email as buyer_email,
            p.grams as product_grams, p.part1_grams, p.part2_grams, p.two_parts,
            p.estimated_minutes as product_estimated_minutes
     from public.orders o
     join public.users u on u.id = o.user_id
     left join public.products p on p.id = o.product_id
     where coalesce(o.fulfilment_status,
             case when o.status = 'cancelled' then 'cancelled' else 'queued' end) in ('queued', 'printing')
     order by o.created_at asc`,
  ).catch(async () => {
    // Pre-migration fallback (legacy status only).
    return pool.query(
      `select o.*, u.email as buyer_email,
              p.grams as product_grams, p.part1_grams, p.part2_grams, p.two_parts,
              0 as product_estimated_minutes
       from public.orders o
       join public.users u on u.id = o.user_id
       left join public.products p on p.id = o.product_id
       where o.status in ('pending', 'paid')
       order by o.created_at asc`,
    );
  });
  const shopFilaments = await listShopFilamentsWithFallback(pool).catch(() => []);

  const groups = new Map();
  const addItem = (key, lineId, lineNameVal, colorName, colorHex, item) => {
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        line_id: lineId ?? null,
        line_name: lineNameVal ?? null,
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
      status: legacyStatusForOrder(o),
      fulfilment_status: fulfilmentOf(o),
      payment_status: paymentOf(o),
      estimated_minutes: o.estimated_minutes || (o.product_estimated_minutes || 0) * o.quantity,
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
          lineName.get(part.lineId) || part.lineId,
          part.name,
          part.hex,
          { ...baseItem, part: part.label, grams: part.grams },
        );
      }
    } else {
      const grams = o.filament_grams > 0 ? o.filament_grams : (o.product_grams || 0) * o.quantity;
      let lineId = o.filament_line_id || null;
      let lineNameVal = lineId ? lineName.get(lineId) || lineId : null;
      let hex = o.color_hex;
      if (!lineId) {
        const match = shopFilaments.find((f) => String(f.name).toLowerCase() === String(o.color_name).toLowerCase());
        if (match) {
          lineId = match.line_id;
          lineNameVal = match.line_name;
          hex = match.hex;
        }
      }
      addItem(
        lineId ? `${lineId}:${String(o.color_name).toLowerCase()}` : `color:${String(o.color_name).toLowerCase()}`,
        lineId,
        lineNameVal,
        o.color_name,
        hex,
        { ...baseItem, part: null, grams },
      );
    }
  }
  const sorted = [...groups.values()].sort((a, b) => b.total_grams - a.total_grams);
  return {
    groups: sorted,
    total_grams: sorted.reduce((s, g) => s + g.total_grams, 0),
    total_estimated_minutes: rows.reduce(
      (s, o) => s + (o.estimated_minutes || (o.product_estimated_minutes || 0) * o.quantity), 0,
    ),
  };
}

/* ---------------- rate limiting + cleanup ---------------- */

export async function checkRateLimit(pool, { key, limit, windowMs }) {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const windowStartIso = new Date(windowStart).toISOString();
  const bucketHash = sha256Hex(`${key}:${windowStartIso}`);
  await pool.query("delete from public.rate_limits where expires_at < now()")
    .catch(() => {});
  const { rows } = await pool.query(
    `insert into public.rate_limits (key_hash, window_start, expires_at, hits)
     values ($1, $2::timestamptz, ($2::timestamptz + ($3 || ' milliseconds')::interval), 1)
     on conflict (key_hash) do update set hits = public.rate_limits.hits + 1
     returning hits`,
    [bucketHash, windowStartIso, String(windowMs)],
  );
  const hits = rows[0]?.hits || 0;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  return { allowed: hits <= limit, hits, limit, retryAfterSeconds };
}

export async function cleanupExpiredAuthData(pool) {
  const results = {};
  try {
    results.sessions = (await pool.query("delete from public.sessions where expires_at < now()")).rowCount;
  } catch { results.sessions = null; }
  try {
    results.authTokens = (await pool.query(
      "delete from public.auth_tokens where expires_at < now() or (used_at is not null and used_at < now() - interval '7 days')",
    )).rowCount;
  } catch { results.authTokens = null; }
  try {
    results.rateLimits = (await pool.query("delete from public.rate_limits where expires_at < now()")).rowCount;
  } catch { results.rateLimits = null; }
  return results;
}
