# Webshop

A simple webshop, built step by step. This version is the **account system**: sign up, e-mail confirmation, log in/out, password reset and change, an editable display name, and **roles** (`owner` / `member`).

Accounts do **not** use Supabase Auth. Users live in a custom `public.users` table in Supabase Postgres (bcrypt password hashes via pgcrypto, hashed confirmation/reset/session tokens). Everything — site + account API — runs as one Node service on **Render** (`server/index.js`), and e-mail is sent with Resend from `noreply@webshop.finnrijnhout.com`. No secrets live in Supabase or in the frontend; they are Render environment variables.

## Run locally

```bash
npm install
DATABASE_URL="<supabase pooler url>" RESEND_API_KEY="<resend key>" node server/index.js
# open http://localhost:3000
```

## Deploy on Render

This repo ships a `render.yaml` Blueprint (web service `webshop`): build `npm install`, start `node server/index.js`, health check `/api/health`. Or create the web service manually with those commands, Root Directory left blank (the `package.json` lives at the repo root; the server code is in `server/`).

### Render environment variables

Set these under **Render → your service → Environment**. `PORT` is provided by Render automatically — don't set it.

| Key | Value |
| --- | --- |
| `DATABASE_URL` | Supabase session-pooler connection string: `postgresql://postgres.tgyvkchyzyxfcmbggdmy:<database-password>@aws-1-eu-west-1.pooler.supabase.com:5432/postgres` |
| `RESEND_API_KEY` | Your Resend API key (server-only — never put it in frontend code or commit it) |
| `DISCORD_BOT_TOKEN` | Discord bot token (optional — bot stays disabled without it) |
| `OWNER_DISCORD_USER_IDS` | Comma-separated Discord user IDs of the shop owners (the only users the bot obeys) |
| `DISCORD_GUILD_ID` | Optional: register slash commands in one guild instantly instead of globally |
| `DISCORD_READY_CHANNEL_ID` | Optional: Discord channel ID that gets "order ready" + low-filament alerts |
| `MAX_QUANTITY_PER_ORDER` | Optional: max quantity per order/cart item (default 99) |
| `MAX_ORDER_TOTAL_CENTS` | Optional: max order total in cents (default 1000000 = €10.000) |
| `NODE_ENV` | `production` (optional; already in `render.yaml`) |

## Supabase

Supabase is used as the Postgres database only (project `Webshop`, `tgyvkchyzyxfcmbggdmy`, EU West 1):

- `20261223130000_create_profiles_account_system.sql` — first iteration (Supabase Auth + `profiles`); superseded below.
- `20261223140000_custom_users_table.sql` — drops that setup and creates `public.users`, `public.auth_tokens`, `public.sessions` (RLS enabled, no policies — only the Render backend connects, as the Postgres owner), plus `hash_password` / `verify_password` helpers.
- `20261223150000_add_user_roles.sql` — adds `users.role` (`owner`/`member`, default `member`) and backfills the earliest account to owner.
- `20261223160000_create_products.sql` — catalogue: `products` (name, `price_cents`, `thumbnail_url`) and `product_variants` (colour name + hex, per-variant `stock`), RLS enabled with no policies.

## Products

- Anyone can browse: `GET /api/products` returns every item with its colour variants and stock.
- Only the owner can add items: `POST /api/products` with `{name, price, grams, thumbnailUrl, variants: [{colorName, colorHex, stock}], fileName?, fileBase64?}` — price is in euros and stored as cents, `grams` is how much filament one item takes (0 = unknown), thumbnails are image URLs, each colour variant carries its own stock, and the optional `.stl`/`.3mf` model file (base64, max 10 MB) is stored in `public.product_files`. The shop grid shows members the items; the add-item form only renders for owners. Ordering deducts `grams × quantity` from the matching shop filament's tracked kilo stock (blocked when insufficient; untracked/empty stock never blocks), and cancelling an order refunds it.
- Anyone (logged in or not) can preview the model in 3D on `preview.html?product=<id>` — the file is streamed publicly from `GET /api/products/:id/file` (treat model files like product photos; ordering still requires an account). The viewer + Bambu Lab filament catalogue are reused from the `bambu-filament-preview` project (`filaments.js`, Three.js STL/3MF loaders) — pick a filament line/colour and the model re-renders in that finish. Shop cards also render a live 3D snapshot as the thumbnail for everyone, following the card's colour selects (two-part items colour each shell independently); shared helpers live in `model3d.js`.

## Roles

- **Member** (default on sign-up): customer account — profile, password, orders later.
- **Owner** (shop admin): everything a member can do, plus a user-management panel in the account view (`GET /api/auth/users`, `PATCH /api/auth/users/:id/role`). The first account becomes owner automatically when no owner exists yet.
- The last owner can never be demoted (the API rejects it with 400), and role changes are owner-only (403 for members) — including via `PATCH /api/auth/profile`, which ignores any `role` field.

- `20261223170000_create_orders.sql` — orders with price/colour snapshot and `status` (`pending` = debt owed, `paid`, `cancelled`).

## Cart & checkout

- Logged-in users add items to a persistent server-side cart (`POST /api/cart/items`, same payloads as direct ordering: `{productId, variantId, quantity}` or `{productId, quantity, parts}` for two-part items). Re-adding the same variant/configuration merges quantities (capped at `MAX_QUANTITY_PER_ORDER`; single-file stock and tracked filament grams are checked for the resulting quantity). `GET /api/cart` returns items with live server-computed prices/totals, `PATCH /api/cart/items/:id` changes quantity (0 removes), `DELETE /api/cart/items/:id` removes, `DELETE /api/cart` clears.
- `POST /api/cart/checkout` (optional `Idempotency-Key` header/body) atomically turns every cart item into an order: variant stock and filament grams are deducted (with ledger movements), prices are recomputed server-side, and the cart is emptied. Replaying the same idempotency key returns the original orders instead of duplicating debt. Direct `POST /api/orders` still works and also accepts an idempotency key.
- Order fulfilment (`queued → printing → ready → collected`, plus `cancelled`) and payment (`unpaid → paid`, or `waived` on cancel) are tracked separately on the order (`fulfilment_status`, `payment_status`, timestamps, `estimated_minutes`); the legacy `status` (`pending`/`paid`/`cancelled`) is derived and kept in sync for older clients. `PATCH /api/orders/:id` accepts `{status}` and/or `{fulfilment_status, payment_status}`. Marking an order `ready` e-mails the buyer and (when `DISCORD_READY_CHANNEL_ID` is set) posts to that Discord channel. Low-filament alerts also go to that channel.
- Catalogue management (owner): `PATCH /api/products/:id` edits fields, replaces/removes the model file (`fileName`/`fileBase64`, `removeFile: true`) and archives/restores (`archived: true/false`); `PATCH /api/products/:id/variants/:variantId` edits a variant (colour/stock/archive). Archived products/variants disappear from `GET /api/products` (owners can pass `?include_archived=1`) and can no longer be ordered. `GET /api/audit-logs` (owner) lists `audit_logs`.
- Reliability: `GET /api/health` is a liveness check; `GET /api/ready` verifies the database. Auth endpoints are rate-limited per IP+account (429 + `Retry-After`), passwords need 10+ characters, changing/resetting a password revokes other sessions, expired sessions/tokens/rate-limit buckets are cleaned up daily, and model files are served with ETag/`Cache-Control: immutable` (304 on `If-None-Match`). Shared logic lives in `server/domain.js` (used by both HTTP API and Discord bot) and notifications in `server/notify.js`.

## Credits (instead of debt)

- Every user has a prepaid **credits** balance (`users.credits_cents`, starts at € 0). Checkout and direct ordering require enough credits — otherwise the API returns `402 insufficient_credits` and nothing is deducted. A successful order is immediately `paid` with credits and records `credits_paid_cents`; cancelling (or reopening to unpaid) refunds them.
- Owners top users up in the web panel (Users tab → “Add credits”) or via `PATCH /api/auth/users/:id/credits` (`{delta_cents}` adjusts, `{credits_cents}` sets), and via Discord `/givecredits` / `/setcredits`. `/credits [user]` shows balances (the old `/debt` name is kept as an alias in the bot dispatch).
- Legacy unpaid orders (created before credits, none outstanding at migration time) can still be marked paid/waived by an owner with `credits_paid_cents = 0`.

## Orders

- Any logged-in user can order a variant from the shop (`POST /api/orders`); stock decrements atomically and overselling is rejected. New orders are paid with credits at checkout (see Credits above): the account view shows the credits balance plus the user's order history, and `GET /api/auth/me` includes `credits_cents`.
- The owner manages all orders from the account view (`GET /api/orders` returns every order for owners, only your own for members): mark paid, reopen as pending, or cancel — cancelling restocks the variant and cancelled orders are terminal. Cooling-off payment/checkout is intentionally not built yet; “paid” is a manual owner action.
- Two-part products (e.g. Spiral Fidget Cone) are ordered with `parts: [{lineId, colorName} × 2]` chosen from the shop filaments: price is `price_cents` when both parts are PLA Basic, otherwise `price_other_cents`. Each part deducts its own grams from its filament's kilo stock (refunded on cancel), and the 3D preview splits the model into its two shells with an independent colour picker per part.
- **Print queue (owner):** `GET /api/orders/print-queue` aggregates pending + paid orders per filament colour — two-part orders count per part — with total grams per colour and the individual items (buyer, quantity, status) behind each total. Shown at the top of the owner panel.

- `20261223180000_product_files.sql` — per-item `.stl`/`.3mf` model files (bytes in Postgres).
- `20261223190000_shop_settings.sql` — singleton `shop_settings` row holding the owner-set shop-wide filament list.
- `20261223210000_two_part_products.sql` — two-part products: `price_other_cents` (non-Basic price), `two_parts`, per-part grams, and per-part colour/consumption columns on orders.
- `20261224130000_backend_hardening.sql` — fulfilment/payment split on orders (with legacy `status` kept in sync), normalised `shop_filaments` + `filament_stock_movements` ledger (backfilled from the JSON setting), `audit_logs`, DB rate limits, product/variant archiving, `estimated_minutes`, model-file SHA-256/size, and supporting indexes.
- `20261224140000_cart.sql` — persistent `carts` (one per user) + `cart_items` with merge-on-re-add unique indexes for single and two-part items.
- `20261224150000_credits.sql` — prepaid credits instead of debt: `users.credits_cents` balance + `orders.credits_paid_cents` snapshot (refunded on cancel/reopen).
- `20261224160000_filament_open_state.sql` — per-filament open state (`opened` / `closed_can_open` / `closed_wont_open`); only the first two are orderable.

## Shop-wide filaments

The owner can only add shop filaments with a Bambu Lab PLA product URL (with exact variant `?id=…`), verified twice: the server fetches the live store page and checks the variant exists on it (`POST /api/shop-filaments/resolve`, owner-only), and the resolved colour must match the official catalogue in `filaments.js` (hex + finish snapshotted server-side). The owner then confirms the verified result in the UI before it is saved via `PUT /api/shop-filaments` (which re-validates against the catalogue). Manual catalogue picking was removed. `GET /api/shop-filaments` is public. When the list is non-empty, the 3D preview of **every** product offers only those filaments; when empty, previews fall back to the full catalogue picker. Per-filament `stock_kg` (empty = untracked) is what orders deduct grams from — see Products above. Each shop filament also has an **open state** (owner panel dropdown or Discord `/filamentstate`): `opened`, `closed_can_open`, or `closed_wont_open`. Only opened/can-be-opened filaments can be ordered — `closed_wont_open` filaments are excluded from the two-part colour picks and blocked at cart-add/checkout/direct order.

The Render backend (`server/index.js`) implements signup, login, resend-confirmation, forgot/reset, e-mail confirm redirect, `me`, profile update, change-password, the owner-only user list/role endpoints, logout under `/api/auth/*`, product browsing/creation under `/api/products`, orders under `/api/orders`, the cart under `/api/cart`, audit logs under `/api/audit-logs`, and shop filaments under `/api/shop-filaments`, sending mail via the Resend API. Run `npm test` for the domain unit tests in `tests/`.

## Discord bot (owners only, same Render service)

`server/bot.js` starts inside the webshop server process when `DISCORD_BOT_TOKEN` is set — no separate service. Slash commands (all replies ephemeral, all gated to `OWNER_DISCORD_USER_IDS`): `/ping`, `/printqueue` (same grouping as the web panel), `/debt`, `/stock`, `/products`, `/orders` (pick an order, then change status pending/paid/cancelled — cancelling restocks/refunds exactly like the web), `/help`. Setup: create a Discord application + bot at discord.com/developers/applications, invite it with the `bot` + `applications.commands` scopes, then set the env vars above and enable Developer Mode in Discord to copy your user ID(s) into `OWNER_DISCORD_USER_IDS`. Set `DISCORD_GUILD_ID` for instant command registration in one server, or leave it empty for global commands (can take up to an hour to appear).

The bot can also **edit** (owner-gated, with autocomplete on user/order/product/filament fields): `/setrole`, `/promote`, `/demote` (last-owner guard included), `/paid`, `/cancelorder`, `/reopenorder`, `/cancelpending <user>` (forgive all pending debt, refunding stock/filament), `/setprice`, `/setstock` (variant stock), `/setfilamentstock` (kilos), and `/addproduct` (name/price/grams/thumbnail/colour/stock, optional two-part pricing, optional `.stl`/`.3mf` attachment). Everything editable is also readable: `/users` + `/user <user>` (roles, verification, debt, recent orders), `/product <product>` (variants/stock, thumbnail, model file, grams), `/order <order>` (buyer, parts/colours, filament grams, status), `/products` (with per-variant stock + file flag), `/debt [user]`, `/stock` (kilos + grams), `/printqueue`, `/orders`.
