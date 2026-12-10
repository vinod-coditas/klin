import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCoupon, isValidCode } from "../src/coupon.ts";
import { percentOff } from "../src/money.ts";

test("valid coupon reduces the total", () => {
  assert.equal(applyCoupon(200, "SAVE25"), 150);
});

test("unknown coupon leaves the total unchanged", () => {
  assert.equal(applyCoupon(200, "NOPE"), 200);
});

test("surrounding spaces are ignored", () => {
  assert.equal(applyCoupon(100, " HALF "), 50);
});

test("isValidCode recognises known codes", () => {
  assert.equal(isValidCode("SAVE10"), true);
  assert.equal(isValidCode("NOPE"), false);
});

test("percentOff computes a percentage", () => {
  assert.equal(percentOff(80, 25), 20);
});
