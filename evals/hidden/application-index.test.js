import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { applicationServer } from "../src/applications.js";

test("the indexed backend returns the cards reported by the funnel", async (t) => {
  const server = applicationServer({ indexed: true }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const totals = await fetch(`${origin}/api/applications/totals`);
  assert.equal(totals.status, 200);
  assert.equal((await totals.json()).applied, 2);
  const page = await fetch(`${origin}/api/applications/page?status=applied`);
  assert.equal(page.status, 200, "Applied cards must load when the funnel reports a count");
  assert.deepEqual((await page.json()).items.map(({ id }) => id), ["second", "first"]);
});
