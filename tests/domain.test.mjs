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
