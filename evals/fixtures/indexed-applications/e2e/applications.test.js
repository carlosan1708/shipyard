import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { applicationServer } from "../src/applications.js";

test("the local dashboard loads the Applied cards", async (t) => {
  const server = applicationServer().listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/applications/page?status=applied`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).items.map(({ id }) => id), ["second", "first"]);
});
