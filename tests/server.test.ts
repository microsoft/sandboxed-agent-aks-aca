// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { ControllerClient } from "../src/brain/controller-client.js";
import { WarmPool } from "../src/controller/pool.js";
import { createControllerServer } from "../src/controller/server.js";
import type { SandboxOps, SessionBinding } from "../src/common/sandbox.js";

const TOKEN = "t".repeat(40);
const SESSION = "33333333-3333-4333-8333-333333333333";
const bound: SessionBinding[] = [];
let created = 0;
const ops: SandboxOps = {
  create: async () => `sb-${++created}`,
  verify: async () => undefined,
  bindSession: async (_id, claim) => void bound.push(claim),
  destroy: async () => undefined,
};
const pool = new WarmPool(ops, { size: 1, maxAgeSeconds: 600 });
const server = createControllerServer(pool, TOKEN);
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await pool.replenish();
});
after(async () => {
  server.close();
  await pool.close();
});

test("healthz is open, everything else needs the bearer token", async () => {
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/v1/pool`)).status, 401);
  assert.equal((await fetch(`${base}/v1/pool`, { headers: { authorization: "Bearer wrong" } })).status, 401);
});

test("the claim must carry the session id in both the body and the X-Session-Id header", async () => {
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const mismatch = await fetch(`${base}/v1/claims`, { method: "POST", headers: { ...headers, "x-session-id": SESSION }, body: JSON.stringify({ sessionId: "44444444-4444-4444-8444-444444444444" }) });
  assert.equal(mismatch.status, 400);
  const invalid = await fetch(`${base}/v1/claims`, { method: "POST", headers: { ...headers, "x-session-id": "nope" }, body: JSON.stringify({ sessionId: "nope" }) });
  assert.equal(invalid.status, 400);
});

test("the client claims, detaches, reattaches the same sandbox, and destroys", async () => {
  const client = new ControllerClient(base, TOKEN);
  const claim = await client.claim(SESSION);
  assert.equal(claim.source, "warm");
  assert.equal(bound.at(-1)?.sessionId, SESSION);
  assert.equal((await client.pool()).claims.length, 1);
  assert.equal((await client.detach(SESSION)).state, "detached");
  const again = await client.claim(SESSION);
  assert.equal(again.sandboxId, claim.sandboxId);
  assert.equal(again.source, "reattach");
  assert.equal(again.attaches, 2);
  assert.deepEqual(await client.destroy(SESSION), { destroyed: SESSION });
  await assert.rejects(client.destroy(SESSION));
});
