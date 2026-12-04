// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isSessionId } from "../common/config.js";
import { emit } from "../common/log.js";
import type { WarmPool } from "./pool.js";

const MAX_BODY = 1024;

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? "";
  const presented = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  const parsed: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Expected a JSON object");
  return parsed as Record<string, unknown>;
}

/**
 * Claim API (the SandboxClaim equivalent):
 *   POST   /v1/claims            {sessionId} -> adopt a warm sandbox, or reattach the session's own sandbox
 *   POST   /v1/claims/:id/detach             -> keep the sandbox for the session until the idle TTL expires
 *   DELETE /v1/claims/:id                    -> end the session: delete its sandbox now
 *   GET    /v1/pool                          -> warm pool and session state
 *   GET    /healthz
 * The session id is taken from the body and must match the X-Session-Id header.
 */
export function createControllerServer(pool: WarmPool, token: string): Server {
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://controller");
    try {
      if (request.method === "GET" && url.pathname === "/healthz") return send(response, 200, { ok: true });
      if (!authorized(request, token)) return send(response, 401, { error: "unauthorized" });

      if (request.method === "GET" && url.pathname === "/v1/pool") return send(response, 200, pool.snapshot());

      if (request.method === "POST" && url.pathname === "/v1/claims") {
        const body = await readJson(request);
        const header = request.headers["x-session-id"];
        if (!isSessionId(body.sessionId) || header !== body.sessionId) return send(response, 400, { error: "sessionId must be a UUID and equal the X-Session-Id header" });
        emit("controller", "claim.request", { sessionId: body.sessionId, remote: request.socket.remoteAddress });
        return send(response, 200, await pool.claim(body.sessionId));
      }

      const detach = /^\/v1\/claims\/([^/]+)\/detach$/.exec(url.pathname);
      if (request.method === "POST" && detach) {
        const sessionId = decodeURIComponent(detach[1] ?? "");
        if (!isSessionId(sessionId) || request.headers["x-session-id"] !== sessionId) return send(response, 400, { error: "bad session id" });
        const claim = pool.detach(sessionId);
        return claim ? send(response, 200, claim) : send(response, 404, { error: "no such session" });
      }

      const match = /^\/v1\/claims\/([^/]+)$/.exec(url.pathname);
      if (request.method === "DELETE" && match) {
        const sessionId = decodeURIComponent(match[1] ?? "");
        if (!isSessionId(sessionId) || request.headers["x-session-id"] !== sessionId) return send(response, 400, { error: "bad session id" });
        return send(response, (await pool.destroy(sessionId)) ? 200 : 404, { destroyed: sessionId });
      }
      return send(response, 404, { error: "not found" });
    } catch (error) {
      emit("controller", "error", { path: url.pathname, error: String(error) });
      return send(response, 500, { error: "internal error" });
    }
  });
}

