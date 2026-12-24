// Discord bot for shop owners — runs in this same process/service as
// the webshop on Render (started from server/index.js).
//
// Access is restricted to Discord user IDs listed in the
// OWNER_DISCORD_USER_IDS env var (comma-separated). Everyone else gets
// an ephemeral refusal. Set DISCORD_BOT_TOKEN on Render to enable;
// without it the bot stays disabled and the webshop runs normally.
//
// Commands (all ephemeral): /ping /printqueue /credits /stock /products
// /orders (with status picker) /help

import {
  ActionRowBuilder,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from "discord.js";
import {
  buildPrintQueue as buildPrintQueueDomain,
  setFilamentState as setFilamentStateDomain,
  setUserCredits as setUserCreditsDomain,
  fulfilmentOf,
  listShopFilamentsWithFallback,
  paymentOf,
  setFilamentStock as setFilamentStockDomain,
  transitionOrder,
} from "./domain.js";
import { notifyOrderReady, setDiscordClient } from "./notify.js";

const ORDER_STATUSES = ["pending", "paid", "cancelled"];
const LINE_NAME_BY_ID = new Map();

export function parseOwnerIds(value = "") {
  return new Set(
    String(value)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function isOwnerDiscordId(userId, ownerIds) {
  return ownerIds.has(String(userId));
}

function ownerIdsFromEnv() {
  return parseOwnerIds(process.env.OWNER_DISCORD_USER_IDS || "");
}

function loadLineNames() {
  if (LINE_NAME_BY_ID.size) return LINE_NAME_BY_ID;
  return LINE_NAME_BY_ID;
}

/* ---------- print queue + order transitions (shared domain services) ---------- */

export async function buildPrintQueue(pool) {
  const queue = await buildPrintQueueDomain(pool);
  return queue.groups;
}

export async function setOrderStatusDb(pool, orderId, statusOrTarget, actor = {}) {
  const target = typeof statusOrTarget === "string"
    ? { status: statusOrTarget }
    : (statusOrTarget || {});
  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("select * from public.orders where id = $1 for update", [orderId]);
    const order = rows[0];
    if (!order) { await client.query("ROLLBACK"); throw new Error("Order not found."); }
    result = await transitionOrder(client, order, target, actor);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  if (result.becameReady) {
    const { rows } = await pool.query(
      "select u.email as buyer_email from public.orders o join public.users u on u.id = o.user_id where o.id = $1",
      [orderId],
    ).catch(() => ({ rows: [] }));
    notifyOrderReady({ order: result.order, buyerEmail: rows[0]?.buyer_email }).catch(() => {});
  }
  return result.order;
}

export async function setOrderFulfilmentDb(pool, orderId, fulfilmentStatus, actor = {}) {
  return setOrderStatusDb(pool, orderId, { fulfilment_status: fulfilmentStatus }, actor);
}

/* ---------- commands ---------- */

/* ---------------- edit helpers (shared with command handlers) ---------------- */

/* ---------------- read helpers (everything editable is also readable) ---------------- */

export async function listUsersForBot(pool) {
  const { rows } = await pool.query(
    `select u.id, u.email, u.display_name, u.role, u.email_verified_at, u.created_at,
            u.credits_cents,
            count(o.id)::int as order_count
     from public.users u
     left join public.orders o on o.user_id = u.id
     group by u.id
     order by u.created_at asc
     limit 100`,
  );
  return rows;
}

export async function setUserCreditsDb(pool, email, { setCents = null, deltaCents = null } = {}, actor = {}) {
  const { rows } = await pool.query("select id, email from public.users where email = $1", [String(email).trim().toLowerCase()]);
  if (!rows[0]) throw new Error(`No account with e-mail ${email}.`);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await setUserCreditsDomain(client, rows[0].id, { setCents, deltaCents }, actor);
    await client.query("COMMIT");
    return updated;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function getUserDetail(pool, email) {
  const { rows } = await pool.query("select * from public.users where email = $1", [
    String(email).trim().toLowerCase(),
  ]);
  const user = rows[0];
  if (!user) throw new Error(`No account with e-mail ${email}.`);
  const { rows: orders } = await pool.query(
    "select * from public.orders where user_id = $1 order by created_at desc limit 10",
    [user.id],
  );
  const creditsCents = user.credits_cents ?? 0;
  return { user, orders, credits_cents: creditsCents };
}

export async function getProductDetail(pool, productId) {
  const { rows } = await pool.query("select * from public.products where id = $1", [productId]);
  const product = rows[0];
  if (!product) throw new Error("Product not found.");
  const { rows: variants } = await pool.query(
    "select * from public.product_variants where product_id = $1 order by sort_order asc, created_at asc",
    [productId],
  );
  const { rows: files } = await pool.query(
    "select file_name, file_format from public.product_files where product_id = $1",
    [productId],
  );
  return { product, variants, file: files[0] || null };
}

export async function getOrderDetail(pool, orderId) {
  const { rows } = await pool.query(
    `select o.*, u.email as buyer_email, u.display_name as buyer_name
     from public.orders o join public.users u on u.id = o.user_id where o.id = $1`,
    [orderId],
  );
  if (!rows[0]) throw new Error("Order not found.");
  return rows[0];
}

export async function setUserRoleByEmail(pool, email, role) {
  const { rows } = await pool.query("select * from public.users where email = $1", [String(email).trim().toLowerCase()]);
  const target = rows[0];
  if (!target) throw new Error(`No account with e-mail ${email}.`);
  if (!["owner", "member"].includes(role)) throw new Error("Role must be owner or member.");
  if (target.role === "owner" && role === "member") {
    const { rows: c } = await pool.query("select count(*)::int as owners from public.users where role = 'owner'");
    if (c[0].owners <= 1) throw new Error("Can't demote the last owner.");
  }
  const { rows: updated } = await pool.query(
    "update public.users set role = $1 where id = $2 returning *",
    [role, target.id],
  );
  return updated[0];
}

export async function setProductPriceById(pool, productId, priceEuros, priceOtherEuros = null) {
  if (!Number.isFinite(priceEuros) || priceEuros < 0) throw new Error("Price must be 0 or more.");
  const cents = Math.round(priceEuros * 100);
  const { rows } = await pool.query("select * from public.products where id = $1", [productId]);
  if (!rows[0]) throw new Error("Product not found.");
  let other = rows[0].price_other_cents;
  if (priceOtherEuros !== null && priceOtherEuros !== undefined) {
    if (!Number.isFinite(priceOtherEuros) || priceOtherEuros < 0) throw new Error("Other-filament price must be 0 or more.");
    other = Math.round(priceOtherEuros * 100);
  }
  const { rows: updated } = await pool.query(
    "update public.products set price_cents = $1, price_other_cents = $2 where id = $3 returning *",
    [cents, other, productId],
  );
  return updated[0];
}

export async function setVariantStockByProductAndColor(pool, productId, colorName, stock) {
  if (!Number.isInteger(stock) || stock < 0) throw new Error("Stock must be a whole number (0 or more).");
  const { rows } = await pool.query(
    `update public.product_variants set stock = $1
     where product_id = $2 and lower(color_name) = lower($3) returning *`,
    [stock, productId, String(colorName).trim()],
  );
  if (!rows[0]) throw new Error(`No variant "${colorName}" on that product.`);
  return rows[0];
}

export async function setShopFilamentStock(pool, lineId, colorName, kg, actor = {}) {
  if (!Number.isFinite(kg) || kg < 0) throw new Error("Kilos must be 0 or more.");
  const grams = Math.round(kg * 1000);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { filament } = await setFilamentStockDomain(client, {
      lineId, name: colorName, stockGrams: grams, actor,
    });
    await client.query("COMMIT");
    return {
      ...filament,
      name: filament.color_name,
      stock_kg: filament.stock_grams == null ? null : filament.stock_grams / 1000,
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function addProductFromBot(pool, input) {
  const name = String(input.name ?? "").trim().slice(0, 120);
  if (!name) throw new Error("Give the item a name.");
  const priceEuros = Number(input.price);
  if (!Number.isFinite(priceEuros) || priceEuros < 0) throw new Error("Price must be 0 or more.");
  const grams = Number(input.grams ?? 0);
  if (!Number.isInteger(grams) || grams < 0) throw new Error("Grams must be a whole number (0 = unknown).");

  const twoParts = input.twoParts === true;
  let priceOtherCents = null, part1Grams = 0, part2Grams = 0;
  if (twoParts) {
    const po = Number(input.priceOther);
    if (!Number.isFinite(po) || po < 0) throw new Error("Two-part items need a price for other filaments.");
    priceOtherCents = Math.round(po * 100);
    part1Grams = Number(input.part1Grams ?? 0);
    part2Grams = Number(input.part2Grams ?? 0);
    if (!Number.isInteger(part1Grams) || part1Grams < 0 || !Number.isInteger(part2Grams) || part2Grams < 0) {
      throw new Error("Part grams must be whole numbers (0 or more).");
    }
  }

  let thumbnailUrl = String(input.thumbnailUrl ?? "").trim() || null;
  if (thumbnailUrl) {
    let u;
    try { u = new URL(thumbnailUrl); } catch { throw new Error("Thumbnail must be an http(s) image URL."); }
    if (!["http:", "https:"].includes(u.protocol)) throw new Error("Thumbnail must be an http(s) image URL.");
    thumbnailUrl = u.toString();
    if (thumbnailUrl.length > 2000) throw new Error("Thumbnail URL is too long.");
  }

  const colorName = String(input.variant?.colorName ?? "Standard").trim().slice(0, 60) || "Standard";
  let colorHex = String(input.variant?.colorHex ?? "#888888").trim();
  if (!/^#[0-9a-f]{6}$/i.test(colorHex)) throw new Error("Colour needs a hex like #C12E1F.");
  colorHex = colorHex.toUpperCase();
  const stock = Number(input.variant?.stock ?? 0);
  if (!Number.isInteger(stock) || stock < 0) throw new Error("Stock must be a whole number (0 or more).");

  let file = null;
  if (input.file) {
    const fileName = String(input.file.fileName ?? "").trim().slice(0, 200);
    const ext = fileName.split(".").pop()?.toLowerCase();
    if (!fileName || (ext !== "stl" && ext !== "3mf")) throw new Error("Model file must be a .stl or .3mf file.");
    const data = input.file.data;
    if (!data?.length) throw new Error("Model file is empty.");
    if (data.length > 10 * 1024 * 1024) throw new Error("Model file is too large (max 10 MB).");
    file = { fileName, format: ext, data };
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      "insert into public.products (name, price_cents, thumbnail_url, grams, price_other_cents, two_parts, part1_grams, part2_grams) values ($1,$2,$3,$4,$5,$6,$7,$8) returning *",
      [name, Math.round(priceEuros * 100), thumbnailUrl, grams, priceOtherCents, twoParts, part1Grams, part2Grams],
    );
    const product = rows[0];
    await client.query(
      "insert into public.product_variants (product_id, color_name, color_hex, stock, sort_order) values ($1,$2,$3,$4,0)",
      [product.id, colorName, colorHex, stock],
    );
    if (file) {
      await client.query(
        "insert into public.product_files (product_id, file_name, file_format, file_data) values ($1,$2,$3,$4)",
        [product.id, file.fileName, file.format, file.data],
      );
    }
    await client.query("COMMIT");
    return product;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ---------------- commands ---------------- */

const str = (name, description, { required = false, autocomplete = false } = {}) =>
  new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .addStringOption((o) => o.setName("item").setDescription(description).setRequired(required).setAutocomplete(autocomplete));

const commands = [
  new SlashCommandBuilder().setName("ping").setDescription("Check the bot is alive"),
  new SlashCommandBuilder().setName("printqueue").setDescription("What to print, grouped per filament colour (pending + paid)"),
  new SlashCommandBuilder()
    .setName("credits")
    .setDescription("Credits balances, or for one user")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail (optional — omit for everyone)").setAutocomplete(true)),
  new SlashCommandBuilder().setName("users").setDescription("All accounts with roles and credits"),
  new SlashCommandBuilder()
    .setName("user")
    .setDescription("One account in detail: role, verified, credits, recent orders")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("product")
    .setDescription("One item in detail: variants, stock, thumbnail, model file")
    .addStringOption((o) => o.setName("product").setDescription("Product").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("order")
    .setDescription("One order in detail (use /paid, /cancelorder, /reopenorder to edit)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder().setName("stock").setDescription("Shop filament kilo stock"),
  new SlashCommandBuilder().setName("products").setDescription("Shop items with price, grams and stock"),
  new SlashCommandBuilder().setName("orders").setDescription("Recent orders — pick one to change its status"),
  new SlashCommandBuilder().setName("help").setDescription("List owner commands"),
  new SlashCommandBuilder()
    .setName("setrole")
    .setDescription("Promote or demote a webshop account (owner/member)")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true))
    .addStringOption((o) =>
      o.setName("role").setDescription("New role").setRequired(true)
        .addChoices({ name: "Owner", value: "owner" }, { name: "Member", value: "member" })),
  new SlashCommandBuilder()
    .setName("promote").setDescription("Make a member an owner")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("demote").setDescription("Make an owner a member (last owner is protected)")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("givecredits").setDescription("Top up a user's credits (euros)")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true))
    .addNumberOption((o) => o.setName("amount").setDescription("Euros to add").setRequired(true)),
  new SlashCommandBuilder()
    .setName("removecredits").setDescription("Remove credits from a user (euros)")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true))
    .addNumberOption((o) => o.setName("amount").setDescription("Euros to remove").setRequired(true).setMinValue(0)),
  new SlashCommandBuilder()
    .setName("setcredits").setDescription("Set a user's credits balance (euros)")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true))
    .addNumberOption((o) => o.setName("amount").setDescription("New balance in euros").setRequired(true).setMinValue(0)),
  new SlashCommandBuilder()
    .setName("paid").setDescription("Mark an order as paid (legacy unpaid orders)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("cancelorder").setDescription("Cancel an order (restocks + refunds filament)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("reopenorder").setDescription("Reopen a paid order as unpaid (refunds its credits)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("printing").setDescription("Mark an order as printing (fulfilment)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("ready").setDescription("Mark an order ready to collect (notifies the buyer)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("collected").setDescription("Mark an order as collected (fulfilment)")
    .addStringOption((o) => o.setName("order").setDescription("Order").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("cancelpending").setDescription("Cancel ALL unpaid orders of a user")
    .addStringOption((o) => o.setName("user").setDescription("Account e-mail").setAutocomplete(true).setRequired(true)),
  new SlashCommandBuilder()
    .setName("setprice")
    .setDescription("Change a product price (and optional other-filament price)")
    .addStringOption((o) => o.setName("product").setDescription("Product").setAutocomplete(true).setRequired(true))
    .addNumberOption((o) => o.setName("price").setDescription("Price in euros").setRequired(true).setMinValue(0))
    .addNumberOption((o) => o.setName("price_other").setDescription("Price for any non-PLA-Basic combo (two-part items)").setMinValue(0)),
  new SlashCommandBuilder()
    .setName("setstock")
    .setDescription("Set the stock of one colour variant of a product")
    .addStringOption((o) => o.setName("product").setDescription("Product").setAutocomplete(true).setRequired(true))
    .addStringOption((o) => o.setName("color").setDescription("Variant colour name").setAutocomplete(true).setRequired(true))
    .addIntegerOption((o) => o.setName("stock").setDescription("New stock amount").setRequired(true).setMinValue(0)),
  new SlashCommandBuilder()
    .setName("filamentstate")
    .setDescription("Mark a shop filament opened / closed (can be opened) / closed (won't open)")
    .addStringOption((o) => o.setName("filament").setDescription("Shop filament").setAutocomplete(true).setRequired(true))
    .addStringOption((o) => o.setName("state").setDescription("New state").setRequired(true)
      .addChoices(
        { name: "Opened", value: "opened" },
        { name: "Closed (can be opened)", value: "closed_can_open" },
        { name: "Closed (won't open)", value: "closed_wont_open" },
      )),
  new SlashCommandBuilder()
    .setName("setfilamentstock")
    .setDescription("Set how many kilos of a shop filament you have")
    .addStringOption((o) => o.setName("filament").setDescription("Shop filament").setAutocomplete(true).setRequired(true))
    .addNumberOption((o) => o.setName("kg").setDescription("Kilograms in stock").setRequired(true).setMinValue(0)),
  new SlashCommandBuilder()
    .setName("addproduct")
    .setDescription("Add an item to the shop (attach an .stl/.3mf for a preview)")
    .addStringOption((o) => o.setName("name").setDescription("Item name").setRequired(true))
    .addNumberOption((o) => o.setName("price").setDescription("Price in euros (PLA Basic)").setRequired(true).setMinValue(0))
    .addIntegerOption((o) => o.setName("grams").setDescription("Grams per item (0 = unknown)").setMinValue(0))
    .addStringOption((o) => o.setName("thumbnail").setDescription("Thumbnail image URL"))
    .addStringOption((o) => o.setName("color").setDescription("Variant colour name").setMaxLength(60))
    .addStringOption((o) => o.setName("color_hex").setDescription("Variant hex, e.g. #C12E1F"))
    .addIntegerOption((o) => o.setName("stock").setDescription("Variant stock").setMinValue(0))
    .addBooleanOption((o) => o.setName("two_parts").setDescription("Two independently coloured parts?"))
    .addNumberOption((o) => o.setName("price_other").setDescription("Price when not all-PLA-Basic (two-part items)").setMinValue(0))
    .addIntegerOption((o) => o.setName("part1_grams").setDescription("Grams of part 1 (two-part)").setMinValue(0))
    .addIntegerOption((o) => o.setName("part2_grams").setDescription("Grams of part 2 (two-part)").setMinValue(0))
    .addAttachmentOption((o) => o.setName("model").setDescription(".stl/.3mf model file (optional)")),
].map((c) => c.toJSON());

void str;
void loadLineNames;

const fmtEUR = (cents) =>
  new Intl.NumberFormat("nl-BE", { style: "currency", currency: "EUR" }).format(cents / 100);

async function handlePrintQueue(interaction, pool) {
  const groups = await buildPrintQueue(pool);
  if (!groups.length) {
    return interaction.reply({ content: "Nothing to print right now.", ephemeral: true });
  }
  const total = groups.reduce((s, g) => s + g.total_grams, 0);
  const embed = new EmbedBuilder()
    .setTitle(`Print queue — ${total} g total`)
    .setColor(0x17191c);
  for (const g of groups) {
    const lines = g.items.slice(0, 8).map((i) =>
      `• ${i.quantity}× ${i.product_name}${i.part ? ` (${i.part})` : ""} — ${i.grams} g · ${i.buyer_email} (${fulfilmentOf(i)}/${paymentOf(i)})`);
    if (g.items.length > 8) lines.push(`• …and ${g.items.length - 8} more`);
    embed.addFields({
      name: `${g.line_name ? `${g.line_name} ` : ""}${g.color_name} — ${g.total_grams} g`,
      value: lines.join("\n").slice(0, 1024) || "—",
    });
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleCredits(interaction, pool) {
  const onlyEmail = interaction.options.getString("user");
  if (onlyEmail) {
    return replyResult(interaction, async () => {
      const { user, orders, credits_cents } = await getUserDetail(pool, onlyEmail);
      const recent = orders.slice(0, 5).length
        ? orders.slice(0, 5).map((o) => `• ${o.product_name} ×${o.quantity} — ${fmtEUR(o.total_cents)} (${paymentOf(o)}/${fulfilmentOf(o)})`).join("\n")
        : "No orders yet.";
      return `**${user.display_name || user.email}** (${user.email}) has **${fmtEUR(credits_cents)}** in credits.\n${recent}`;
    });
  }
  const { rows } = await pool.query(
    `select email, display_name, credits_cents
     from public.users
     where coalesce(credits_cents, 0) > 0
     order by credits_cents desc limit 15`,
  );
  const embed = new EmbedBuilder().setTitle("Credits balances").setColor(0x2e7d32);
  if (!rows.length) {
    embed.setDescription("Nobody has credits yet — top someone up with `/givecredits <user> <amount>`.");
  } else {
    const total = rows.reduce((sum, r) => sum + r.credits_cents, 0);
    embed.setDescription(`**Total credits outstanding: ${fmtEUR(total)}**`);
    for (const r of rows) {
      embed.addFields({
        name: r.display_name || r.email,
        value: `${fmtEUR(r.credits_cents)} credits`,
      });
    }
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleGiveCredits(interaction, pool) {
  const email = interaction.options.getString("user", true);
  const amount = interaction.options.getNumber("amount", true);
  return replyResult(interaction, async () => {
    const updated = await setUserCreditsDb(pool, email, {
      deltaCents: Math.round(amount * 100),
    }, { type: "discord", id: interaction.user?.id });
    return `**${updated.email}** now has **${fmtEUR(updated.credits_cents)}** in credits.`;
  });
}

async function handleRemoveCredits(interaction, pool) {
  const email = interaction.options.getString("user", true);
  const amount = interaction.options.getNumber("amount", true);
  return replyResult(interaction, async () => {
    const updated = await setUserCreditsDb(pool, email, {
      deltaCents: -Math.round(amount * 100),
    }, { type: "discord", id: interaction.user?.id });
    return `Removed ${fmtEUR(Math.round(amount * 100))} from **${updated.email}** — balance now **${fmtEUR(updated.credits_cents)}**.`;
  });
}

async function handleSetCredits(interaction, pool) {
  const email = interaction.options.getString("user", true);
  const amount = interaction.options.getNumber("amount", true);
  return replyResult(interaction, async () => {
    const updated = await setUserCreditsDb(pool, email, {
      setCents: Math.round(amount * 100),
    }, { type: "discord", id: interaction.user?.id });
    return `**${updated.email}** credits set to **${fmtEUR(updated.credits_cents)}**.`;
  });
}

// Back-compat alias (the old /debt command name).
const handleDebt = handleCredits;

async function handleUsers(interaction, pool) {
  const users = await listUsersForBot(pool);
  const embed = new EmbedBuilder().setTitle(`Accounts (${users.length})`).setColor(0x17191c);
  if (!users.length) {
    embed.setDescription("No accounts yet.");
  } else {
    for (const u of users.slice(0, 25)) {
      embed.addFields({
        name: `${u.display_name || u.email} — ${u.role}`,
        value: `${u.email} · ${u.email_verified_at ? "verified" : "unconfirmed"} · credits ${fmtEUR(u.credits_cents || 0)} · ${u.order_count} order(s)`,
      });
    }
    if (users.length > 25) embed.setFooter({ text: `…and ${users.length - 25} more — use /user <email> for one account` });
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleUser(interaction, pool) {
  const email = interaction.options.getString("user", true);
  return replyResult(interaction, async () => {
    const { user, orders, credits_cents } = await getUserDetail(pool, email);
    const recent = orders.length
      ? orders.map((o) =>
          `• ${o.product_name} ×${o.quantity} — ${fmtEUR(o.total_cents)} · ${fulfilmentOf(o)}/${paymentOf(o)} · ${new Date(o.created_at).toLocaleDateString("en-GB")}`).join("\n")
      : "No orders yet.";
    return [
      `**${user.display_name || user.email}**`,
      `E-mail: ${user.email}`,
      `Role: **${user.role}** · Verified: ${user.email_verified_at ? "yes" : "no"} · Member since ${new Date(user.created_at).toLocaleDateString("en-GB")}`,
      `Credits: **${fmtEUR(credits_cents)}**`,
      "",
      "**Recent orders**",
      recent,
    ].join("\n");
  });
}

async function handleProductDetail(interaction, pool) {
  const productId = interaction.options.getString("product", true);
  return replyResult(interaction, async () => {
    const { product: p, variants, file } = await getProductDetail(pool, productId);
    const lines = [
      `**${p.name}**`,
      `Price: ${fmtEUR(p.price_cents)}${p.two_parts && p.price_other_cents !== null ? ` – ${fmtEUR(p.price_other_cents)} (other filaments)` : ""}`,
      `Grams: ${p.grams}${p.two_parts ? ` (part 1: ${p.part1_grams} g, part 2: ${p.part2_grams} g)` : ""} · Two parts: ${p.two_parts ? "yes" : "no"}`,
      `Thumbnail: ${p.thumbnail_url || "—"}`,
      `Model file: ${file ? `${file.file_name} (${file.file_format.toUpperCase()})` : "none"}`,
      "",
      "**Variants**",
      ...(variants.length
        ? variants.map((v) => `• ${v.color_name} ${v.color_hex} — stock ${v.stock}`)
        : ["(none)"]),
    ];
    return lines.join("\n");
  });
}

async function handleOrderDetail(interaction, pool) {
  const orderId = interaction.options.getString("order", true);
  return replyResult(interaction, async () => {
    const o = await getOrderDetail(pool, orderId);
    const lines = [
      `**${o.product_name}** ×${o.quantity} — ${fmtEUR(o.total_cents)}`,
      `Buyer: ${o.buyer_name ? `${o.buyer_name} · ` : ""}${o.buyer_email}`,
      `Payment: **${paymentOf(o)}** · Fulfilment: **${fulfilmentOf(o)}** · Ordered: ${new Date(o.created_at).toLocaleString("en-GB")}`,
      o.part1_name
        ? `Part 1: ${o.part1_name} ${o.part1_hex || ""} (${o.part1_grams} g)`
        : `Colour: ${o.color_name} ${o.color_hex || ""}`,
      ...(o.part1_name ? [`Part 2: ${o.part2_name} ${o.part2_hex || ""} (${o.part2_grams} g)`] : []),
      `Filament used: ${o.filament_grams || 0} g`,
      `Unit price: ${fmtEUR(o.unit_price_cents)}`,
      `Order ID: ${o.id}`,
    ];
    return lines.join("\n");
  });
}

async function handleStock(interaction, pool) {
  const filaments = await listShopFilamentsWithFallback(pool);
  const embed = new EmbedBuilder().setTitle("Shop filament stock").setColor(0x17191c);
  if (!filaments.length) {
    embed.setDescription("No shop filaments configured.");
  } else {
    for (const f of filaments) {
      embed.addFields({
        name: `${f.line_name} ${f.name}`,
        value: `${typeof f.stock_kg === "number" ? `${f.stock_kg} kg (${Math.round(f.stock_kg * 1000)} g)` : "untracked"} · ${f.state_label || f.state || "Closed (can be opened)"}${f.purchasable === false ? " · NOT orderable" : ""}`,
        inline: true,
      });
    }
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleProducts(interaction, pool) {
  const { rows } = await pool.query(
    `select p.*, (select coalesce(sum(stock),0) from public.product_variants v where v.product_id = p.id) as total_stock,
            exists (select 1 from public.product_files f where f.product_id = p.id) as has_file
     from public.products p order by p.created_at desc limit 15`,
  );
  const { rows: variantRows } = await pool.query(
    "select product_id, color_name, stock from public.product_variants order by sort_order asc, created_at asc",
  );
  const variantsByProduct = new Map();
  for (const v of variantRows) {
    if (!variantsByProduct.has(v.product_id)) variantsByProduct.set(v.product_id, []);
    variantsByProduct.get(v.product_id).push(v);
  }
  const embed = new EmbedBuilder().setTitle("Shop items").setColor(0x17191c);
  if (!rows.length) {
    embed.setDescription("No items yet.");
  } else {
    for (const p of rows) {
      const variants = variantsByProduct.get(p.id) || [];
      embed.addFields({
        name: p.name,
        value: [
          `Price: ${fmtEUR(p.price_cents)}${p.two_parts && p.price_other_cents !== null ? ` – ${fmtEUR(p.price_other_cents)}` : ""}`,
          `Grams: ${p.grams}${p.two_parts ? ` (${p.part1_grams} + ${p.part2_grams})` : ""}`,
          `Stock: ${p.total_stock}`,
          variants.length ? `Variants: ${variants.map((v) => `${v.color_name} ×${v.stock}`).join(", ")}` : "Variants: none",
          `File: ${p.has_file ? "yes" : "no"}`,
        ].join("\n"),
        inline: true,
      });
    }
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleOrders(interaction, pool) {
  const { rows } = await pool.query(
    `select o.*, u.email as buyer_email from public.orders o
     join public.users u on u.id = o.user_id order by o.created_at desc limit 25`,
  );
  if (!rows.length) {
    return interaction.reply({ content: "No orders yet.", ephemeral: true });
  }
  const embed = new EmbedBuilder().setTitle("Recent orders").setColor(0x17191c);
  embed.setDescription(
    rows.slice(0, 10).map((o) =>
      `• **${o.product_name}** ×${o.quantity} — ${fmtEUR(o.total_cents)} · ${fulfilmentOf(o)}/${paymentOf(o)} · ${o.buyer_email}`).join("\n"),
  );
  const menu = new StringSelectMenuBuilder()
    .setCustomId("order-pick")
    .setPlaceholder("Pick an order to change its status…")
    .addOptions(rows.slice(0, 25).map((o) => ({
      label: `${o.product_name} ×${o.quantity}`.slice(0, 100),
      description: `${o.buyer_email} · ${fulfilmentOf(o)}/${paymentOf(o)}`.slice(0, 100),
      value: o.id,
    })));
  const row = new ActionRowBuilder().addComponents(menu);
  return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
}

async function handleOrderPick(interaction, pool) {
  const orderId = interaction.values[0];
  const { rows } = await pool.query(
    "select o.*, u.email as buyer_email from public.orders o join public.users u on u.id = o.user_id where o.id = $1",
    [orderId],
  );
  const order = rows[0];
  if (!order) return interaction.reply({ content: "Order not found.", ephemeral: true });
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`order-status:${orderId}`)
    .setPlaceholder(`${fulfilmentOf(order)}/${paymentOf(order)}`)
    .addOptions(ORDER_STATUSES.map((s) => ({
      label: s[0].toUpperCase() + s.slice(1),
      value: s,
      default: order.status === s,
    })));
  const content =
    `**${order.product_name}** ×${order.quantity} — ${fmtEUR(order.total_cents)}\n` +
    `Buyer: ${order.buyer_email}\nPayment: **${paymentOf(order)}** · Fulfilment: **${fulfilmentOf(order)}**`;
  return interaction.reply({
    content,
    components: [new ActionRowBuilder().addComponents(menu)],
    ephemeral: true,
  });
}

async function handleOrderStatus(interaction, pool) {
  const orderId = interaction.customId.split(":")[1];
  const status = interaction.values[0];
  try {
    const updated = await setOrderStatusDb(pool, orderId, status);
    await interaction.reply({
      content: `Order ${updated.product_name} is now **${fulfilmentOf(updated)}/${paymentOf(updated)}** (${fmtEUR(updated.total_cents)}).`,
      ephemeral: true,
    });
  } catch (e) {
    await interaction.reply({ content: e.message || "Couldn't update the order.", ephemeral: true });
  }
}

/* ---------------- edit commands ---------------- */

async function replyResult(interaction, fn, okText) {
  try {
    const msg = await fn();
    return interaction.reply({ content: msg || okText, ephemeral: true });
  } catch (e) {
    return interaction.reply({ content: e.message || "Something went wrong.", ephemeral: true });
  }
}

async function handleSetRole(interaction, pool, presetRole) {
  const email = interaction.options.getString("user", true);
  const role = presetRole || interaction.options.getString("role", true);
  return replyResult(interaction, async () => {
    const user = await setUserRoleByEmail(pool, email, role);
    return `${user.email} is now **${user.role}**.`;
  });
}

async function handleOrderShortcut(interaction, pool, status) {
  const orderId = interaction.options.getString("order", true);
  return replyResult(interaction, async () => {
    const updated = await setOrderStatusDb(pool, orderId, status, {
      type: "discord", id: interaction.user?.id,
    });
    return `Order **${updated.product_name}** ×${updated.quantity} (${fmtEUR(updated.total_cents)}) is now **${fulfilmentOf(updated)}/${paymentOf(updated)}**.`;
  });
}

async function handleFulfilmentShortcut(interaction, pool, fulfilmentStatus) {
  const orderId = interaction.options.getString("order", true);
  return replyResult(interaction, async () => {
    const updated = await setOrderFulfilmentDb(pool, orderId, fulfilmentStatus, {
      type: "discord", id: interaction.user?.id,
    });
    return `Order **${updated.product_name}** ×${updated.quantity} is now **${fulfilmentOf(updated)}** (payment: ${paymentOf(updated)}).`;
  });
}

async function handleCancelPending(interaction, pool) {
  const email = interaction.options.getString("user", true).trim().toLowerCase();
  return replyResult(interaction, async () => {
    const { rows: users } = await pool.query("select id, email from public.users where email = $1", [email]);
    if (!users[0]) throw new Error(`No account with e-mail ${email}.`);
    const { rows: pending } = await pool.query(
      "select id, total_cents from public.orders where user_id = $1 and status = 'pending'",
      [users[0].id],
    );
    let forgiven = 0;
    for (const o of pending) {
      await setOrderStatusDb(pool, o.id, "cancelled");
      forgiven += o.total_cents;
    }
    return pending.length
      ? `Cancelled ${pending.length} unpaid order(s) for ${email} — ${fmtEUR(forgiven)} forgiven (credits-paid orders were refunded).`
      : `${email} has no pending orders.`;
  });
}

async function handleSetPrice(interaction, pool) {
  const productId = interaction.options.getString("product", true);
  const price = interaction.options.getNumber("price", true);
  const priceOther = interaction.options.getNumber("price_other");
  return replyResult(interaction, async () => {
    const p = await setProductPriceById(pool, productId, price, priceOther);
    return `**${p.name}** is now ${fmtEUR(p.price_cents)}${p.price_other_cents !== null ? ` (other: ${fmtEUR(p.price_other_cents)})` : ""}.`;
  });
}

async function handleSetStock(interaction, pool) {
  const productId = interaction.options.getString("product", true);
  const color = interaction.options.getString("color", true);
  const stock = interaction.options.getInteger("stock", true);
  const { rows: prows } = await pool.query("select name from public.products where id = $1", [productId]);
  return replyResult(interaction, async () => {
    const v = await setVariantStockByProductAndColor(pool, productId, color, stock);
    return `**${prows[0]?.name || "Item"}** (${v.color_name}) stock is now ${v.stock}.`;
  });
}

async function handleSetFilamentStock(interaction, pool) {
  const raw = interaction.options.getString("filament", true);
  const [lineId, ...rest] = raw.split("|");
  const colorName = rest.join("|");
  const kg = interaction.options.getNumber("kg", true);
  return replyResult(interaction, async () => {
    const f = await setShopFilamentStock(pool, lineId, colorName, kg);
    return `**${f.line_name} ${f.name}** stock is now ${f.stock_kg} kg.`;
  });
}

export async function setFilamentStateDb(pool, lineId, colorName, state, actor = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await setFilamentStateDomain(client, { lineId, name: colorName, state, actor });
    await client.query("COMMIT");
    return updated;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function handleFilamentState(interaction, pool) {
  const raw = interaction.options.getString("filament", true);
  const [lineId, ...rest] = raw.split("|");
  const colorName = rest.join("|");
  const state = interaction.options.getString("state", true);
  return replyResult(interaction, async () => {
    const f = await setFilamentStateDb(pool, lineId, colorName, state, {
      type: "discord", id: interaction.user?.id,
    });
    const labels = { opened: "Opened", closed_can_open: "Closed (can be opened)", closed_wont_open: "Closed (won't open)" };
    return `**${f.line_name} ${f.color_name}** is now **${labels[f.state] || f.state}**${f.state === "closed_wont_open" ? " — no longer orderable." : "."}`;
  });
}

async function handleAddProduct(interaction, pool) {
  return replyResult(interaction, async () => {
    const attachment = interaction.options.getAttachment("model");
    let file = null;
    if (attachment) {
      const res = await fetch(attachment.url);
      if (!res.ok) throw new Error("Couldn't download the attached model file.");
      file = {
        fileName: attachment.name,
        data: Buffer.from(await res.arrayBuffer()),
      };
    }
    const product = await addProductFromBot(pool, {
      name: interaction.options.getString("name", true),
      price: interaction.options.getNumber("price", true),
      grams: interaction.options.getInteger("grams") ?? 0,
      thumbnailUrl: interaction.options.getString("thumbnail") ?? "",
      twoParts: interaction.options.getBoolean("two_parts") ?? false,
      priceOther: interaction.options.getNumber("price_other"),
      part1Grams: interaction.options.getInteger("part1_grams") ?? 0,
      part2Grams: interaction.options.getInteger("part2_grams") ?? 0,
      variant: {
        colorName: interaction.options.getString("color") ?? "Standard",
        colorHex: interaction.options.getString("color_hex") ?? "#888888",
        stock: interaction.options.getInteger("stock") ?? 0,
      },
      file,
    });
    return `Added **${product.name}** (${fmtEUR(product.price_cents)}${product.two_parts ? ` / ${fmtEUR(product.price_other_cents)} other` : ""}, ${product.grams} g${file ? ", model attached" : ""}).`;
  });
}

/* ---------------- autocomplete ---------------- */

async function handleAutocomplete(interaction, pool) {
  const focused = interaction.options.getFocused(true);
  const value = String(focused.value || "").toLowerCase();
  let choices = [];
  try {
    if (focused.name === "user") {
      const { rows } = await pool.query(
        "select email, display_name from public.users where email ilike $1 order by email limit 25",
        [`%${value}%`],
      );
      choices = rows.map((r) => ({ name: `${r.email}${r.display_name ? ` (${r.display_name})` : ""}`.slice(0, 100), value: r.email }));
    } else if (focused.name === "order") {
      const { rows } = await pool.query(
        `select o.id, o.product_name, o.status, o.fulfilment_status, o.payment_status, u.email as buyer_email
         from public.orders o join public.users u on u.id = o.user_id
         where o.product_name ilike $1 or u.email ilike $1
         order by o.created_at desc limit 25`,
        [`%${value}%`],
      );
      choices = rows.map((r) => ({
        name: `${r.product_name} · ${r.buyer_email} · ${fulfilmentOf(r)}/${paymentOf(r)}`.slice(0, 100),
        value: r.id,
      }));
    } else if (focused.name === "product") {
      const { rows } = await pool.query(
        "select id, name from public.products where name ilike $1 order by name limit 25",
        [`%${value}%`],
      );
      choices = rows.map((r) => ({ name: r.name.slice(0, 100), value: r.id }));
    } else if (focused.name === "color") {
      const productId = interaction.options.getOption("product")?.value;
      const { rows } = productId && /^[0-9a-f-]{36}$/i.test(String(productId))
        ? await pool.query(
            "select distinct color_name from public.product_variants where product_id = $1 and color_name ilike $2 order by color_name limit 25",
            [productId, `%${value}%`],
          )
        : await pool.query(
            "select distinct color_name from public.product_variants where color_name ilike $1 order by color_name limit 25",
            [`%${value}%`],
          );
      choices = rows.map((r) => ({ name: r.color_name.slice(0, 100), value: r.color_name }));
    } else if (focused.name === "filament") {
      const filaments = await listShopFilamentsWithFallback(pool).catch(() => []);
      choices = filaments
        .filter((f) => `${f.line_name} ${f.name}`.toLowerCase().includes(value))
        .slice(0, 25)
        .map((f) => ({
          name: `${f.line_name} ${f.name}${typeof f.stock_kg === "number" ? ` (${f.stock_kg} kg)` : ""}`.slice(0, 100),
          value: `${f.line_id}|${f.name}`,
        }));
    }
  } catch (e) {
    console.error("autocomplete failed", e);
  }
  await interaction.respond(choices);
}

/* ---------------- startup ---------------- */

export async function startDiscordBot(pool) {
  loadLineNames();
  const token = process.env.DISCORD_BOT_TOKEN || "";
  if (!token) {
    console.log("Discord bot disabled (DISCORD_BOT_TOKEN not set).");
    return null;
  }
  const ownerIds = ownerIdsFromEnv();
  if (!ownerIds.size) {
    console.warn("Discord bot: OWNER_DISCORD_USER_IDS is empty — nobody will be authorized.");
  }

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once(Events.ClientReady, async (readyClient) => {
    setDiscordClient(readyClient);
    console.log(`Discord bot logged in as ${readyClient.user.tag}`);
    try {
      const rest = new REST({ version: "10" }).setToken(token);
      const guildId = process.env.DISCORD_GUILD_ID || "";
      if (guildId) {
        await rest.put(Routes.applicationGuildCommands(readyClient.user.id, guildId), { body: commands });
        console.log(`Discord slash commands registered for guild ${guildId}.`);
      } else {
        await rest.put(Routes.applicationCommands(readyClient.user.id), { body: commands });
        console.log("Discord slash commands registered globally (may take up to 1h to appear).");
      }
    } catch (e) {
      console.error("Discord command registration failed:", e.message);
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        if (!isOwnerDiscordId(interaction.user.id, ownerIds)) {
          return interaction.respond([]);
        }
        return handleAutocomplete(interaction, pool);
      }
      if (!isOwnerDiscordId(interaction.user.id, ownerIds)) {
        if (interaction.isRepliable()) {
          await interaction.reply({ content: "Owners only. 🛑", ephemeral: true }).catch(() => {});
        }
        return;
      }
      if (interaction.isChatInputCommand()) {
        switch (interaction.commandName) {
          case "ping": return interaction.reply({ content: `Pong! Latency ${client.ws.ping}ms`, ephemeral: true });
          case "printqueue": return handlePrintQueue(interaction, pool);
          case "credits": return handleCredits(interaction, pool);
          case "debt": return handleDebt(interaction, pool);
          case "givecredits": return handleGiveCredits(interaction, pool);
          case "removecredits": return handleRemoveCredits(interaction, pool);
          case "setcredits": return handleSetCredits(interaction, pool);
          case "stock": return handleStock(interaction, pool);
          case "products": return handleProducts(interaction, pool);
          case "orders": return handleOrders(interaction, pool);
          case "users": return handleUsers(interaction, pool);
          case "user": return handleUser(interaction, pool);
          case "product": return handleProductDetail(interaction, pool);
          case "order": return handleOrderDetail(interaction, pool);
          case "setrole": return handleSetRole(interaction, pool);
          case "promote": return handleSetRole(interaction, pool, "owner");
          case "demote": return handleSetRole(interaction, pool, "member");
          case "paid": return handleOrderShortcut(interaction, pool, "paid");
          case "cancelorder": return handleOrderShortcut(interaction, pool, "cancelled");
          case "reopenorder": return handleOrderShortcut(interaction, pool, "pending");
          case "printing": return handleFulfilmentShortcut(interaction, pool, "printing");
          case "ready": return handleFulfilmentShortcut(interaction, pool, "ready");
          case "collected": return handleFulfilmentShortcut(interaction, pool, "collected");
          case "cancelpending": return handleCancelPending(interaction, pool);
          case "setprice": return handleSetPrice(interaction, pool);
          case "setstock": return handleSetStock(interaction, pool);
          case "setfilamentstock": return handleSetFilamentStock(interaction, pool);
          case "filamentstate": return handleFilamentState(interaction, pool);
          case "addproduct": return handleAddProduct(interaction, pool);
          case "help":
            return interaction.reply({
              content: [
                "**Owner commands — read**",
                "`/printqueue` — grouped per colour, total grams, pending+paid",
                "`/orders` — recent orders, pick one to change status",
                "`/credits` — who has how many credits",
                "`/stock` — shop filament kilos",
                "`/products` — items, prices, grams, stock",
                "",
                "**Owner commands — read details**",
                "`/users` — all accounts with roles + credits",
                "`/user <user>` — one account: role, verified, credits, recent orders",
                "`/product <product>` — variants/stock, thumbnail, model file, grams",
                "`/order <order>` — one order: buyer, parts/colours, grams, status",
                "`/credits [user]` — everyone with credits, or just that user",
                "`/givecredits <user> <amount>` · `/removecredits <user> <amount>` · `/setcredits <user> <amount>` — top up / remove / set credits",
                "",
                "**Owner commands — edit**",
                "`/setrole <user> <role>` · `/promote <user>` · `/demote <user>`",
                "`/paid <order>` · `/cancelorder <order>` · `/reopenorder <order>`",
                "`/printing <order>` · `/ready <order>` · `/collected <order>` — fulfilment (ready notifies buyer)",
                "`/cancelpending <user>` — cancel all of a user's unpaid orders",
                "`/setprice <product> <price> [price_other]`",
                "`/setstock <product> <color> <stock>` — variant stock",
                "`/setfilamentstock <filament> <kg>` — filament kilos",
                "`/filamentstate <filament> <state>` — opened / closed (can be opened) / closed (won't open)",
                "`/addproduct` — add an item (attach .stl/.3mf for a preview)",
                "`/ping` — is the bot alive?",
              ].join("\n"),
              ephemeral: true,
            });
        }
      }
      if (interaction.isStringSelectMenu()) {
        if (interaction.customId === "order-pick") return handleOrderPick(interaction, pool);
        if (interaction.customId.startsWith("order-status:")) return handleOrderStatus(interaction, pool);
      }
    } catch (e) {
      console.error("Discord interaction failed:", e);
      if (interaction.isRepliable()) {
        await interaction.reply({ content: "Something went wrong.", ephemeral: true }).catch(() => {});
      }
    }
  });

  client.on(Events.Error, (e) => console.error("Discord client error:", e.message));

  try {
    await client.login(token);
  } catch (e) {
    console.error("Discord login failed (webshop continues without bot):", e.message);
    return null;
  }
  return client;
}
