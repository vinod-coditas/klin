import { test } from "node:test";
import assert from "node:assert/strict";
import { paginate, totalPages } from "../src/paginate.ts";
import { titlesOnPage } from "../src/list.ts";

const ten = Array.from({ length: 10 }, (_, i) => i + 1);

test("first page of an exact multiple", () => {
  assert.deepEqual(paginate(ten, 1, 5).items, [1, 2, 3, 4, 5]);
});

test("hasNext is true before the last page", () => {
  assert.equal(paginate(ten, 1, 5).hasNext, true);
  assert.equal(paginate(ten, 2, 5).hasNext, false);
});

test("totalPages for an exact multiple", () => {
  assert.equal(totalPages(10, 5), 2);
});

test("titles are upper-cased", () => {
  assert.deepEqual(titlesOnPage(["a", "b"], 1), ["A", "B"]);
});
