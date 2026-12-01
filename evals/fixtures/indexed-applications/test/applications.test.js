import assert from "node:assert/strict";
import { test } from "node:test";
import { totals } from "../src/applications.js";

test("the funnel counts applications by status", () => {
  assert.deepEqual(totals(), { applied: 2, interviewing: 1 });
});
