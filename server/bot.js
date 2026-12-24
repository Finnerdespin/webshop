// Discord bot for shop owners — runs in this same process/service as
// the webshop on Render (started from server/index.js).
//
// Access is restricted to Discord user IDs listed in the
// OWNER_DISCORD_USER_IDS env var (comma-separated). Everyone else gets
// an ephemeral refusal. Set DISCORD_BOT_TOKEN on Render to enable;
// without it the bot stays disabled and the webshop runs normally.
//
// Commands (all ephemeral): /ping /printqueue /debt /stock /products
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

/* ---------- print queue aggregation (mirrors GET /api/orders/print-queue) ---------- */

export async function buildPrintQueue(pool) {
  const { FILAMENT_LINES } = await import("../filaments.js");
  const lineName = new Map(FILAMENT_LINES.map((l) => [l.id, l.name]));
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
  return [...groups.values()].sort((a, b) => b.total_grams - a.total_grams);
}

/* ---------- order status (mirrors PATCH /api/orders/:id in server/index.js) ---------- */

async function setOrderStatusDb(pool, orderId, status) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("select * from public.orders where id = $1 for update", [orderId]);
    const order = rows[0];
    if (!order) { await client.query("ROLLBACK"); throw new Error("Order not found."); }
    if (order.status === "cancelled") { await client.query("ROLLBACK"); throw new Error("Cancelled orders can't be changed."); }

    if (status === "cancelled" && order.variant_id) {
      await client.query("update public.product_variants set stock = stock + $1 where id = $2", [order.quantity, order.variant_id]);
    }
    if (status === "cancelled" && (order.filament_grams || 0) > 0 && order.filament_line_id && !order.part1_line_id) {
      const { rows: srows } = await client.query("select filaments from public.shop_settings where id = 1 for update");
      const filaments = srows[0]?.filaments || [];
      const idx = filaments.findIndex((f) => f.line_id === order.filament_line_id && f.name === order.filament_name && typeof f.stock_kg === "number");
      if (idx >= 0) {
        filaments[idx] = { ...filaments[idx], stock_kg: Math.round((filaments[idx].stock_kg + order.filament_grams / 1000) * 1000) / 1000 };
        await client.query("update public.shop_settings set filaments = $1::jsonb where id = 1", [JSON.stringify(filaments)]);
      }
    }
    if (status === "cancelled" && order.part1_line_id) {
      const { rows: srows } = await client.query("select filaments from public.shop_settings where id = 1 for update");
      const filaments = srows[0]?.filaments || [];
      let changed = false;
      for (const part of [
        { lineId: order.part1_line_id, name: order.part1_name, grams: order.part1_grams || 0 },
        { lineId: order.part2_line_id, name: order.part2_name, grams: order.part2_grams || 0 },
      ]) {
        if (!part.grams || !part.lineId) continue;
        const idx = filaments.findIndex((f) => f.line_id === part.lineId && f.name === part.name && typeof f.stock_kg === "number");
        if (idx >= 0) {
          filaments[idx] = { ...filaments[idx], stock_kg: Math.round((filaments[idx].stock_kg + part.grams / 1000) * 1000) / 1000 };
          changed = true;
        }
      }
      if (changed) {
        await client.query("update public.shop_settings set filaments = $1::jsonb where id = 1", [JSON.stringify(filaments)]);
      }
    }
    const { rows: updated } = await client.query(
      "update public.orders set status = $1 where id = $2 returning *",
      [status, orderId],
    );
    await client.query("COMMIT");
    return updated[0];
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ---------- commands ---------- */

const commands = [
  new SlashCommandBuilder().setName("ping").setDescription("Check the bot is alive"),
  new SlashCommandBuilder().setName("printqueue").setDescription("What to print, grouped per filament colour (pending + paid)"),
  new SlashCommandBuilder().setName("debt").setDescription("Outstanding debt (pending orders) per customer"),
  new SlashCommandBuilder().setName("stock").setDescription("Shop filament kilo stock"),
  new SlashCommandBuilder().setName("products").setDescription("Shop items with price, grams and stock"),
  new SlashCommandBuilder().setName("orders").setDescription("Recent orders — pick one to change its status"),
  new SlashCommandBuilder().setName("help").setDescription("List owner commands"),
].map((c) => c.toJSON());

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
      `• ${i.quantity}× ${i.product_name}${i.part ? ` (${i.part})` : ""} — ${i.grams} g · ${i.buyer_email} (${i.status})`);
    if (g.items.length > 8) lines.push(`• …and ${g.items.length - 8} more`);
    embed.addFields({
      name: `${g.line_name ? `${g.line_name} ` : ""}${g.color_name} — ${g.total_grams} g`,
      value: lines.join("\n").slice(0, 1024) || "—",
    });
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleDebt(interaction, pool) {
  const { rows } = await pool.query(
    `select u.email, u.display_name, coalesce(sum(o.total_cents),0)::int as debt_cents, count(*)::int as orders
     from public.orders o join public.users u on u.id = o.user_id
     where o.status = 'pending' group by u.id, u.email, u.display_name
     order by debt_cents desc limit 15`,
  );
  const embed = new EmbedBuilder().setTitle("Outstanding debt").setColor(0xb3261e);
  if (!rows.length) {
    embed.setDescription("No outstanding debt. 🎉");
  } else {
    const total = rows.reduce((s, r) => s + r.debt_cents, 0);
    embed.setDescription(`**Total owed: ${fmtEUR(total)}**`);
    for (const r of rows) {
      embed.addFields({
        name: r.display_name || r.email,
        value: `${fmtEUR(r.debt_cents)} · ${r.orders} pending order${r.orders === 1 ? "" : "s"}`,
      });
    }
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleStock(interaction, pool) {
  const { rows } = await pool.query("select filaments from public.shop_settings where id = 1");
  const filaments = rows[0]?.filaments || [];
  const embed = new EmbedBuilder().setTitle("Shop filament stock").setColor(0x17191c);
  if (!filaments.length) {
    embed.setDescription("No shop filaments configured.");
  } else {
    for (const f of filaments) {
      embed.addFields({
        name: `${f.line_name} ${f.name}`,
        value: typeof f.stock_kg === "number" ? `${f.stock_kg} kg` : "untracked",
        inline: true,
      });
    }
  }
  return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleProducts(interaction, pool) {
  const { rows } = await pool.query(
    `select p.*, (select coalesce(sum(stock),0) from public.product_variants v where v.product_id = p.id) as total_stock
     from public.products p order by p.created_at desc limit 15`,
  );
  const embed = new EmbedBuilder().setTitle("Shop items").setColor(0x17191c);
  if (!rows.length) {
    embed.setDescription("No items yet.");
  } else {
    for (const p of rows) {
      embed.addFields({
        name: p.name,
        value: [
          `Price: ${fmtEUR(p.price_cents)}${p.two_parts && p.price_other_cents !== null ? ` – ${fmtEUR(p.price_other_cents)}` : ""}`,
          `Grams: ${p.grams}${p.two_parts ? ` (${p.part1_grams} + ${p.part2_grams})` : ""}`,
          `Stock: ${p.total_stock}`,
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
      `• **${o.product_name}** ×${o.quantity} — ${fmtEUR(o.total_cents)} · ${o.status} · ${o.buyer_email}`).join("\n"),
  );
  const menu = new StringSelectMenuBuilder()
    .setCustomId("order-pick")
    .setPlaceholder("Pick an order to change its status…")
    .addOptions(rows.slice(0, 25).map((o) => ({
      label: `${o.product_name} ×${o.quantity}`.slice(0, 100),
      description: `${o.buyer_email} · ${o.status}`.slice(0, 100),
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
    .setPlaceholder(`Status: ${order.status}`)
    .addOptions(ORDER_STATUSES.map((s) => ({
      label: s[0].toUpperCase() + s.slice(1),
      value: s,
      default: order.status === s,
    })));
  const content =
    `**${order.product_name}** ×${order.quantity} — ${fmtEUR(order.total_cents)}\n` +
    `Buyer: ${order.buyer_email}\nStatus: **${order.status}**`;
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
      content: `Order ${updated.product_name} is now **${updated.status}** (${fmtEUR(updated.total_cents)}).`,
      ephemeral: true,
    });
  } catch (e) {
    await interaction.reply({ content: e.message || "Couldn't update the order.", ephemeral: true });
  }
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
          case "debt": return handleDebt(interaction, pool);
          case "stock": return handleStock(interaction, pool);
          case "products": return handleProducts(interaction, pool);
          case "orders": return handleOrders(interaction, pool);
          case "help":
            return interaction.reply({
              content: [
                "**Owner commands**",
                "`/printqueue` — grouped per colour, total grams, pending+paid",
                "`/orders` — recent orders, pick one to change status",
                "`/debt` — who owes what",
                "`/stock` — shop filament kilos",
                "`/products` — items, prices, grams, stock",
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
