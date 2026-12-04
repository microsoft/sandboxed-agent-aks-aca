// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { test } from "node:test";
import { WarmPool } from "../src/controller/pool.js";
import type { SandboxOps, SessionBinding } from "../src/common/sandbox.js";

class FakeOps implements SandboxOps {
  created = 0;
  destroyed: string[] = [];
  bound = new Map<string, SessionBinding>();
  failVerify = new Set<string>();
  async create() {
    return `sb-${++this.created}`;
  }
  async verify(id: string) {
    if (this.failVerify.has(id)) throw new Error("unhealthy");
  }
  async bindSession(id: string, claim: SessionBinding) {
    this.bound.set(id, claim);
  }
  async destroy(id: string) {
    this.destroyed.push(id);
  }
}

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

test("a claim adopts a pre-booted sandbox and binds the session id", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 2, maxAgeSeconds: 600 });
  await pool.replenish();
  assert.equal(pool.readyCount, 2);
  const claim = await pool.claim(SESSION);
  assert.equal(claim.source, "warm");
  assert.equal(claim.poolBefore, 2);
  assert.equal(claim.poolAfter, 1);
  assert.equal(ops.bound.get(claim.sandboxId)?.sessionId, SESSION);
  assert.ok(["sb-1", "sb-2"].includes(claim.sandboxId), "the adopted sandbox was created before the claim");
});

test("the pool refills after a claim, off the critical path", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 2, maxAgeSeconds: 600 });
  await pool.replenish();
  await pool.claim(SESSION);
  await pool.replenish();
  assert.equal(pool.readyCount, 2);
  assert.equal(ops.created, 3);
});

test("an empty pool falls back to a cold create", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 0, maxAgeSeconds: 600 });
  const claim = await pool.claim(SESSION);
  assert.equal(claim.source, "cold");
  assert.equal(ops.created, 1);
});

test("claims are idempotent per session, even when concurrent, and distinct across sessions", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 3, maxAgeSeconds: 600 });
  await pool.replenish();
  const [a, b] = await Promise.all([pool.claim(SESSION), pool.claim(SESSION)]);
  assert.equal(a.sandboxId, b.sandboxId);
  const other = await pool.claim(OTHER);
  assert.notEqual(other.sandboxId, a.sandboxId);
});

test("unhealthy and expired spares are discarded, not handed out", async () => {
  let now = 0;
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 2, maxAgeSeconds: 60, now: () => now });
  await pool.replenish();
  ops.failVerify.add("sb-1");
  const claim = await pool.claim(SESSION);
  assert.equal(claim.sandboxId, "sb-2");
  assert.ok(ops.destroyed.includes("sb-1"));
  now = 61_000;
  const late = await pool.claim(OTHER);
  assert.equal(late.source, "cold");
});

test("destroy deletes the session's sandbox; close deletes only the spares", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 2, maxAgeSeconds: 600 });
  await pool.replenish();
  const claim = await pool.claim(SESSION);
  await pool.replenish();
  await pool.close();
  assert.ok(!ops.destroyed.includes(claim.sandboxId), "close leaves session sandboxes running");
  assert.equal(await pool.destroy(SESSION), true);
  assert.equal(await pool.destroy(SESSION), false);
  assert.ok(ops.destroyed.includes(claim.sandboxId));
  assert.equal(new Set(ops.destroyed).size, ops.created);
});

test("detach keeps the sandbox and the same session id reattaches to it", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 2, maxAgeSeconds: 600 });
  await pool.replenish();
  const first = await pool.claim(SESSION);
  assert.equal(first.attaches, 1);
  assert.equal(pool.detach(SESSION)?.state, "detached");
  assert.ok(!ops.destroyed.includes(first.sandboxId));
  const again = await pool.claim(SESSION);
  assert.equal(again.sandboxId, first.sandboxId);
  assert.equal(again.source, "reattach");
  assert.equal(again.attaches, 2);
  assert.equal(again.state, "attached");
  assert.equal(again.claimedAt, first.claimedAt);
  assert.equal(ops.created, 3, "reattaching does not take a spare");
});

test("a different session id gets a different sandbox while the first is detached", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 3, maxAgeSeconds: 600 });
  await pool.replenish();
  const a = await pool.claim(SESSION);
  pool.detach(SESSION);
  const b = await pool.claim(OTHER);
  assert.notEqual(b.sandboxId, a.sandboxId);
  assert.equal(b.source, "warm");
  const a2 = await pool.claim(SESSION);
  assert.equal(a2.sandboxId, a.sandboxId);
});

test("detach of an unknown session is a no-op; detach is idempotent", async () => {
  const pool = new WarmPool(new FakeOps(), { size: 0, maxAgeSeconds: 600 });
  assert.equal(pool.detach(SESSION), undefined);
  await pool.claim(SESSION);
  assert.equal(pool.detach(SESSION)?.state, "detached");
  assert.equal(pool.detach(SESSION)?.state, "detached");
});

test("a detached session whose sandbox is no longer healthy gets a fresh sandbox", async () => {
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 1, maxAgeSeconds: 600 });
  await pool.replenish();
  const first = await pool.claim(SESSION);
  pool.detach(SESSION);
  ops.failVerify.add(first.sandboxId);
  const second = await pool.claim(SESSION);
  assert.notEqual(second.sandboxId, first.sandboxId);
  assert.notEqual(second.source, "reattach");
  assert.equal(second.attaches, 1);
  assert.ok(ops.destroyed.includes(first.sandboxId));
});

test("sweep deletes detached sessions after the idle TTL, never attached ones", async () => {
  let now = 0;
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 0, maxAgeSeconds: 600, sessionIdleSeconds: 60, now: () => now });
  const idle = await pool.claim(SESSION);
  const busy = await pool.claim(OTHER);
  pool.detach(SESSION);
  now = 59_000;
  assert.deepEqual(await pool.sweep(), []);
  now = 61_000;
  assert.deepEqual(await pool.sweep(), [SESSION]);
  assert.ok(ops.destroyed.includes(idle.sandboxId));
  assert.ok(!ops.destroyed.includes(busy.sandboxId));
  const fresh = await pool.claim(SESSION);
  assert.notEqual(fresh.sandboxId, idle.sandboxId);
});

test("reattaching restarts the idle clock", async () => {
  let now = 0;
  const ops = new FakeOps();
  const pool = new WarmPool(ops, { size: 0, maxAgeSeconds: 600, sessionIdleSeconds: 60, now: () => now });
  const first = await pool.claim(SESSION);
  pool.detach(SESSION);
  now = 50_000;
  await pool.claim(SESSION);
  pool.detach(SESSION);
  now = 100_000;
  assert.deepEqual(await pool.sweep(), []);
  assert.equal((await pool.claim(SESSION)).sandboxId, first.sandboxId);
});

test("recover rediscovers session sandboxes as detached", async () => {
  const ops = new FakeOps() as FakeOps & { recover: () => Promise<{ sandboxId: string; binding: SessionBinding }[]> };
  ops.recover = async () => [{ sandboxId: "sb-old", binding: { sessionId: SESSION, claimedAt: "2026-01-01T00:00:00.000Z", source: "warm", controller: "previous" } }];
  const pool = new WarmPool(ops, { size: 0, maxAgeSeconds: 600 });
  assert.equal(await pool.recover(), 1);
  const claim = await pool.claim(SESSION);
  assert.equal(claim.sandboxId, "sb-old");
  assert.equal(claim.source, "reattach");
  assert.equal(ops.created, 0);
});