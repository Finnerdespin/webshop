// Outbound notifications: Resend e-mail + optional Discord owner channel.
// Best-effort by design — a failed notification must never fail the
// already-committed business transaction that triggered it.

let discordClient = null;

export function setDiscordClient(client) {
  discordClient = client;
}

export async function sendMail(to, subject, text, html) {
  const apiKey = process.env.RESEND_API_KEY || "";
  if (!apiKey) throw new Error("RESEND_API_KEY is not set");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: "Webshop <noreply@webshop.finnrijnhout.com>",
      to: [to],
      subject,
      text,
      html,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Resend responded ${res.status}: ${body.slice(0, 200)}`);
  }
}

export const emailHtml = (intro, url, cta) =>
  `<div style="font-family:system-ui,sans-serif;color:#17191c;max-width:480px">
     <p>${intro}</p>
     <p><a href="${url}" style="display:inline-block;background:#17191c;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${cta}</a></p>
     <p style="color:#6b7280;font-size:13px">Or paste this link into your browser:<br>${url}</p>
   </div>`;

async function notifyDiscord(message) {
  const channelId = process.env.DISCORD_READY_CHANNEL_ID || "";
  if (!discordClient || !channelId) return false;
  const channel = await discordClient.channels.fetch(channelId).catch(() => null);
  if (!channel || typeof channel.send !== "function") return false;
  await channel.send(message);
  return true;
}

export async function notifyOrderReady({ order, buyerEmail }) {
  const label = `${order.product_name || "Your order"} ×${order.quantity || 1}`;
  if (buyerEmail) {
    try {
      const text = `Good news — ${label} is printed and ready to collect. Order ${order.id}.`;
      await sendMail(
        buyerEmail,
        "Your Webshop order is ready",
        `${text}\n`,
        `<div style="font-family:system-ui,sans-serif;color:#17191c;max-width:480px"><p>${text}</p></div>`,
      );
    } catch (e) {
      console.error("ready e-mail failed", e);
    }
  }
  try {
    await notifyDiscord(`✅ Order ready: **${label}** (${order.id})${buyerEmail ? ` for ${buyerEmail}` : ""}`);
  } catch (e) {
    console.error("ready Discord notification failed", e);
  }
}

export async function notifyLowFilament(filament) {
  if (!filament || filament.stock_grams == null) return;
  if (filament.low_stock_grams == null || filament.stock_grams >= filament.low_stock_grams) return;
  try {
    await notifyDiscord(
      `⚠️ Low filament: **${filament.line_name} ${filament.color_name}** has ${filament.stock_grams} g left (threshold ${filament.low_stock_grams} g).`,
    );
  } catch (e) {
    console.error("low-filament Discord notification failed", e);
  }
}
