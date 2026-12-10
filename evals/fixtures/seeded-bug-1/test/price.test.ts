import { test } from "node:test";
import assert from "node:assert/strict";
import { lineTotal } from "../src/price.ts";
import { cartTotal, describe } from "../src/cart.ts";

test("small order has no discount", () => {
  assert.equal(lineTotal(5, 2), 10);
});

test("large order gets bulk discount", () => {
  assert.equal(lineTotal(20, 2), 36);
});

test("cart total sums lines", () => {
  assert.equal(cartTotal([{ sku: "a", qty: 1, unitPrice: 3 }, { sku: "b", qty: 2, unitPrice: 1.5 }]), 6);
});

test("describe lists items", () => {
  assert.equal(describe([{ sku: "a", qty: 2, unitPrice: 1 }]), "2 x a");
});
