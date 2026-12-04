// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isSessionId, loadConfig } from "../common/config.js";
import { emit } from "../common/log.js";
import { Remote } from "../common/sandbox.js";
import { ControllerClient } from "./controller-client.js";

const run = promisify(execFile);
const banner = (title: string) => console.log(`\n${"=".repeat(8)} ${title} ${"=".repeat(8)}`);
const show = (label: string, value: unknown) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

/**
 * One command for one session, to demonstrate routing: the controller hands back the sandbox that
 * belongs to SESSION_ID (a new one the first time, the same one afterwards), the command runs there
 * through the session gate, and the session is kept (detach) or ended (END=1).
 */
async function main(): Promise<void> {
  const sessionId = process.env.SESSION_ID;
  const command = process.env.COMMAND ?? "";
  const end = process.env.END === "1";
  if (!isSessionId(sessionId)) throw new Error("SESSION_ID must be a UUID");
  const config = loadConfig();
  const token = readFileSync(process.env.CLAIM_TOKEN_FILE ?? "/etc/lab/claim-token/token", "utf8").trim();
  const controller = new ControllerClient(config.controllerUrl, token);

  banner("SESSION ROUTING");
  show("driver pod", { name: process.env.POD_NAME, node: process.env.NODE_NAME, hostname: (await run("hostname")).stdout.trim() });
  show("session id", sessionId);

  if (!command) {
    if (!end) throw new Error("COMMAND is required unless END=1");
    show("end session", await controller.destroy(sessionId));
    emit("brain", "session.ended", { sessionId });
    return;
  }

  const before = await controller.pool();
  show("pool before", { ready: before.ready.map((r) => r.id), sessions: before.claims.map((c) => `${c.sessionId} -> ${c.sandboxId} (${c.state})`) });
  emit("brain", "claim.request", { sessionId });
  const claim = await controller.claim(sessionId);
  emit("brain", "claim.granted", { ...claim });
  show("claim", { sandboxId: claim.sandboxId, source: claim.source, attaches: claim.attaches, claimMs: claim.claimMs, firstClaimedAt: claim.claimedAt });

  const remote = new Remote(config);
  show("command", command);
  const result = await remote.run(claim.sandboxId, sessionId, command, 120);
  show("exit code", result.exitCode);
  console.log(result.stdout.trimEnd());
  if (result.stderr.trim()) console.error(result.stderr.trimEnd());

  const after = end ? await controller.destroy(sessionId).then(() => "destroyed") : (await controller.detach(sessionId)).state;
  emit("brain", end ? "session.ended" : "session.detached", { sessionId, sandboxId: claim.sandboxId });
  show("session now", after);
  show("RESULT", { sessionId, sandboxId: claim.sandboxId, source: claim.source, attaches: claim.attaches, exitCode: result.exitCode, session: after });
  if (result.exitCode !== 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
