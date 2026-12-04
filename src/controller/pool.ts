// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { emit } from "../common/log.js";
import type { SandboxOps } from "../common/sandbox.js";

interface Ready {
  id: string;
  createdAt: number;
  preparationMs: number;
}

export interface Claim {
  sessionId: string;
  sandboxId: string;
  /** warm/cold: a fresh sandbox was bound to the session; reattach: the session's existing sandbox was returned. */
  source: "warm" | "cold" | "reattach";
  /** When the sandbox was first bound to the session. */
  claimedAt: string;
  /** Time from request to a bound sandbox, i.e. what the caller waited. */
  claimMs: number;
  /** How long the adopted sandbox took to create, off the critical path when warm. */
  preparationMs: number;
  poolBefore: number;
  poolAfter: number;
  /** attached: a driver is using it; detached: kept for the session until the idle TTL expires. */
  state: "attached" | "detached";
  /** How many times a driver has attached to this session's sandbox. */
  attaches: number;
  detachedAt?: string;
}

export interface PoolOptions {
  size: number;
  maxAgeSeconds: number;
  /** How long a detached session's sandbox is kept for reattachment (default 900). */
  sessionIdleSeconds?: number;
  now?: () => number;
}

/**
 * Application-managed warm pool. The sandbox service has no pool primitive, so this plays the
 * role of the agent-sandbox controller: a claim adopts a pre-booted, isolated sandbox bound to
 * the caller's session id, and the pool refills afterwards, off the claimant's critical path.
 *
 * A session's sandbox is never recycled for another session. Its lifecycle:
 *   claim -> attached --detach--> detached --claim (same session id)--> attached (same sandbox)
 *   detached --idle TTL--> deleted;  any state --destroy--> deleted
 */
export class WarmPool {
  private ready: Ready[] = [];
  private claims = new Map<string, Claim>();
  private detachedAtMs = new Map<string, number>();
  private pending = new Map<string, Promise<Claim>>();
  private creating = 0;
  private filling?: Promise<void>;
  private refillAgain = false;
  private closed = false;
  lastError?: string;
  private readonly now: () => number;

  constructor(
    private readonly ops: SandboxOps,
    private readonly options: PoolOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  get readyCount(): number {
    return this.ready.length;
  }

  /**
   * Idempotent per session id. While attached, asking twice (even concurrently) returns the same
   * sandbox; after a detach, the same session id reattaches the same sandbox; a new id gets a new one.
   */
  claim(sessionId: string): Promise<Claim> {
    if (this.closed) return Promise.reject(new Error("Pool is closed"));
    const existing = this.claims.get(sessionId);
    if (existing?.state === "attached") return Promise.resolve(existing);
    let pending = this.pending.get(sessionId);
    if (!pending) {
      pending = this.attach(sessionId).finally(() => this.pending.delete(sessionId));
      this.pending.set(sessionId, pending);
    }
    return pending;
  }

  private async attach(sessionId: string): Promise<Claim> {
    const existing = this.claims.get(sessionId);
    if (existing) {
      const again = await this.reattach(existing);
      if (again) return again;
    }
    return this.adopt(sessionId);
  }

  /** Return the session's own sandbox; if it is gone or no longer isolated, drop it and let the caller adopt a new one. */
  private async reattach(existing: Claim): Promise<Claim | undefined> {
    const started = this.now();
    try {
      await this.ops.verify(existing.sandboxId);
    } catch (error) {
      emit("controller", "session.discard", { sessionId: existing.sessionId, sandboxId: existing.sandboxId, reason: String(error) });
      this.claims.delete(existing.sessionId);
      this.detachedAtMs.delete(existing.sessionId);
      void this.ops.destroy(existing.sandboxId).catch(() => undefined);
      return undefined;
    }
    const claim: Claim = {
      ...existing,
      source: "reattach",
      claimMs: this.now() - started,
      poolBefore: this.ready.length,
      poolAfter: this.ready.length,
      state: "attached",
      attaches: existing.attaches + 1,
    };
    delete claim.detachedAt;
    this.claims.set(claim.sessionId, claim);
    this.detachedAtMs.delete(claim.sessionId);
    emit("controller", "reattach", { ...claim });
    return claim;
  }

  private async adopt(sessionId: string): Promise<Claim> {
    const started = this.now();
    const poolBefore = this.ready.length;
    let source: "warm" | "cold" = "cold";
    let candidate: Ready | undefined;
    while ((candidate = this.ready.shift())) {
      try {
        if (this.expired(candidate)) throw new Error("expired");
        await this.ops.verify(candidate.id);
        source = "warm";
        break;
      } catch (error) {
        emit("controller", "pool.discard", { sandboxId: candidate.id, reason: String(error) });
        void this.ops.destroy(candidate.id).catch(() => undefined);
        candidate = undefined;
      }
    }
    if (!candidate) {
      const created = this.now();
      candidate = { id: await this.ops.create(), createdAt: this.now(), preparationMs: this.now() - created };
    }

    const claimedAt = new Date(this.now()).toISOString();
    try {
      await this.ops.bindSession(candidate.id, { sessionId, claimedAt, source, controller: "agent-sandbox-controller" });
    } catch (error) {
      await this.ops.destroy(candidate.id).catch(() => undefined);
      void this.replenish();
      throw error;
    }
    const claim: Claim = {
      sessionId,
      sandboxId: candidate.id,
      source,
      claimedAt,
      claimMs: this.now() - started,
      preparationMs: candidate.preparationMs,
      poolBefore,
      poolAfter: this.ready.length,
      state: "attached",
      attaches: 1,
    };
    this.claims.set(sessionId, claim);
    emit("controller", "claim", { ...claim });
    void this.replenish();
    return claim;
  }

  /** Driver is done for now: keep the session's sandbox for reattachment until the idle TTL expires. */
  detach(sessionId: string): Claim | undefined {
    const claim = this.claims.get(sessionId);
    if (!claim) return undefined;
    if (claim.state === "detached") return claim;
    const now = this.now();
    const detached: Claim = { ...claim, state: "detached", detachedAt: new Date(now).toISOString() };
    this.claims.set(sessionId, detached);
    this.detachedAtMs.set(sessionId, now);
    emit("controller", "detach", { sessionId, sandboxId: claim.sandboxId, idleSeconds: this.idleSeconds });
    return detached;
  }

  /** End the session: delete its sandbox now. */
  async destroy(sessionId: string): Promise<boolean> {
    const claim = this.claims.get(sessionId);
    if (!claim) return false;
    this.claims.delete(sessionId);
    this.detachedAtMs.delete(sessionId);
    await this.ops.destroy(claim.sandboxId);
    emit("controller", "destroy", { sessionId, sandboxId: claim.sandboxId });
    return true;
  }

  /** Delete detached sessions that have been idle longer than the TTL. */
  async sweep(): Promise<string[]> {
    const now = this.now();
    const expired = [...this.claims.values()].filter(
      (c) => c.state === "detached" && !this.pending.has(c.sessionId) && now - (this.detachedAtMs.get(c.sessionId) ?? now) > this.idleSeconds * 1000,
    );
    for (const claim of expired) {
      this.claims.delete(claim.sessionId);
      this.detachedAtMs.delete(claim.sessionId);
      emit("controller", "session.expire", { sessionId: claim.sessionId, sandboxId: claim.sandboxId, idleSeconds: this.idleSeconds });
      await this.ops.destroy(claim.sandboxId).catch(() => undefined);
    }
    return expired.map((c) => c.sessionId);
  }

  /** After a controller restart: rediscover sandboxes bound to sessions; they start detached with a fresh idle TTL. */
  async recover(): Promise<number> {
    if (!this.ops.recover) return 0;
    let count = 0;
    const now = this.now();
    for (const { sandboxId, binding } of await this.ops.recover()) {
      if (this.claims.has(binding.sessionId)) continue;
      this.claims.set(binding.sessionId, {
        sessionId: binding.sessionId,
        sandboxId,
        source: binding.source,
        claimedAt: binding.claimedAt,
        claimMs: 0,
        preparationMs: 0,
        poolBefore: this.ready.length,
        poolAfter: this.ready.length,
        state: "detached",
        attaches: 1,
        detachedAt: new Date(now).toISOString(),
      });
      this.detachedAtMs.set(binding.sessionId, now);
      emit("controller", "session.recover", { sessionId: binding.sessionId, sandboxId });
      count += 1;
    }
    return count;
  }

  private get idleSeconds(): number {
    return this.options.sessionIdleSeconds ?? 900;
  }

  snapshot() {
    const now = this.now();
    return {
      target: this.options.size,
      ready: this.ready.map((r) => ({ id: r.id, ageSeconds: Math.round((now - r.createdAt) / 1000), preparationMs: Math.round(r.preparationMs) })),
      creating: this.creating,
      claims: [...this.claims.values()],
      lastError: this.lastError,
    };
  }

  /** Single-flight refill; a request made while filling triggers one more pass. */
  replenish(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.filling) {
      this.refillAgain = true;
      return this.filling;
    }
    this.filling = (async () => {
      do {
        this.refillAgain = false;
        await this.fill();
      } while (this.refillAgain && !this.closed);
    })().finally(() => {
      this.filling = undefined;
    });
    return this.filling;
  }

  private expired(entry: Ready): boolean {
    return this.now() - entry.createdAt > this.options.maxAgeSeconds * 1000;
  }

  private async fill(): Promise<void> {
    for (const stale of this.ready.filter((r) => this.expired(r))) {
      this.ready = this.ready.filter((r) => r !== stale);
      emit("controller", "pool.expire", { sandboxId: stale.id });
      await this.ops.destroy(stale.id).catch(() => undefined);
    }
    const missing = this.options.size - this.ready.length - this.creating;
    if (missing <= 0) return;
    this.creating += missing;
    await Promise.all(
      Array.from({ length: missing }, async () => {
        const started = this.now();
        try {
          const id = await this.ops.create();
          if (this.closed) {
            await this.ops.destroy(id).catch(() => undefined);
            return;
          }
          const entry = { id, createdAt: this.now(), preparationMs: this.now() - started };
          this.ready.push(entry);
          this.lastError = undefined;
          emit("controller", "pool.ready", { sandboxId: id, preparationMs: entry.preparationMs, ready: this.ready.length });
        } catch (error) {
          this.lastError = `Warm capacity unavailable: ${String(error)}`;
          emit("controller", "pool.error", { error: String(error) });
        } finally {
          this.creating -= 1;
        }
      }),
    );
  }

  /** Stops refilling and deletes the spares. Session sandboxes are left running so sessions survive a controller restart. */
  async close(): Promise<void> {
    this.closed = true;
    await this.filling?.catch(() => undefined);
    const ids = this.ready.map((r) => r.id);
    this.ready = [];
    await Promise.allSettled(ids.map((id) => this.ops.destroy(id)));
  }
}
