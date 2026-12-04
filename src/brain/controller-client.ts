// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { isSessionId } from "../common/config.js";

export interface ClaimResult {
  sessionId: string;
  sandboxId: string;
  source: "warm" | "cold" | "reattach";
  claimedAt: string;
  claimMs: number;
  preparationMs: number;
  poolBefore: number;
  poolAfter: number;
  state: "attached" | "detached";
  attaches: number;
  detachedAt?: string;
}

export interface PoolState {
  target: number;
  ready: { id: string; ageSeconds: number; preparationMs: number }[];
  creating: number;
  claims: ClaimResult[];
  lastError?: string;
}

/** Driver-side client for the controller's claim API; every call carries the session id. */
export class ControllerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: string, path: string, sessionId: string | undefined, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, "content-type": "application/json" };
    if (sessionId) headers["x-session-id"] = sessionId;
    const response = await this.fetchImpl(new URL(path, this.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(240_000),
    });
    if (!response.ok) throw new Error(`Controller ${method} ${path} failed: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  /** Claim a sandbox for the session; a session id the controller already knows gets its own sandbox back. */
  claim(sessionId: string): Promise<ClaimResult> {
    if (!isSessionId(sessionId)) throw new Error("Invalid session id");
    return this.call("POST", "/v1/claims", sessionId, { sessionId });
  }

  /** Done for now: keep the sandbox for the session until the controller's idle TTL expires. */
  detach(sessionId: string): Promise<ClaimResult> {
    return this.call("POST", `/v1/claims/${encodeURIComponent(sessionId)}/detach`, sessionId);
  }

  /** End the session: delete its sandbox now. */
  destroy(sessionId: string): Promise<{ destroyed: string }> {
    return this.call("DELETE", `/v1/claims/${encodeURIComponent(sessionId)}`, sessionId);
  }

  pool(): Promise<PoolState> {
    return this.call("GET", "/v1/pool", undefined);
  }
}
