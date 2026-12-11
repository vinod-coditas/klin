import { test } from "node:test";
import assert from "node:assert/strict";
import { name } from "../src/index.ts";

test("scaffold loads", () => {
  assert.equal(name, "app");
});
