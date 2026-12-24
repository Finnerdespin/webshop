import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fulfilmentOf,
  isDebtOrder,
  legacyStatusFor,
  paymentOf,
  sha256Hex,
} from "../server/domain.js";

test("legacy status derives from fulfilment + payment", () => {
  assert.equal(legacyStatusFor("queued", "unpaid"), "pending");
  assert.equal(legacyStatusFor("printing", "unpaid"), "pending");
  assert.equal(legacyStatusFor("ready", "paid"), "paid");
  assert.equal(legacyStatusFor("collected", "waived"), "paid");
  assert.equal(legacyStatusFor("cancelled", "waived"), "cancelled");
});

test("legacy orders without new columns map to queued/unpaid semantics", () => {
  assert.equal(fulfilmentOf({ status: "pending" }), "queued");
  assert.equal(fulfilmentOf({ status: "cancelled" }), "cancelled");
  assert.equal(paymentOf({ status: "pending" }), "unpaid");
  assert.equal(paymentOf({ status: "paid" }), "paid");
  assert.equal(paymentOf({ status: "cancelled" }), "waived");
});

test("debt is unpaid and not cancelled", () => {
  assert.equal(isDebtOrder({ fulfilment_status: "ready", payment_status: "unpaid" }), true);
  assert.equal(isDebtOrder({ fulfilment_status: "ready", payment_status: "paid" }), false);
  assert.equal(isDebtOrder({ fulfilment_status: "cancelled", payment_status: "waived" }), false);
  assert.equal(isDebtOrder({ status: "pending" }), true);
});

test("sha256Hex matches the known empty-string vector", () => {
  assert.equal(
    sha256Hex(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

import { filamentStateOf, isPurchasableFilament, shopFilamentLegacy } from "../server/domain.js";

test("filament open state defaults to closed_can_open and gates purchasability", () => {
  assert.equal(filamentStateOf({}), "closed_can_open");
  assert.equal(filamentStateOf({ state: "opened" }), "opened");
  assert.equal(filamentStateOf({ state: "bogus" }), "closed_can_open");
  assert.equal(isPurchasableFilament({ state: "opened" }), true);
  assert.equal(isPurchasableFilament({ state: "closed_can_open" }), true);
  assert.equal(isPurchasableFilament({ state: "closed_wont_open" }), false);
  assert.equal(isPurchasableFilament({}), true);
});

test("shopFilamentLegacy exposes state + purchasable", () => {
  const row = shopFilamentLegacy({
    id: "x", line_id: "pla-basic", line_name: "PLA Basic", color_name: "Black",
    hex: "#000000", finish: {}, stock_grams: 2000, low_stock_grams: 100,
    state: "closed_wont_open", active: true, sort_order: 0,
  });
  assert.equal(row.state, "closed_wont_open");
  assert.equal(row.state_label, "Closed (won't open)");
  assert.equal(row.purchasable, false);
  assert.equal(row.stock_kg, 2);
});
