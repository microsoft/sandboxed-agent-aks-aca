// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFileSync } from "node:fs";
import { loadConfig } from "../common/config.js";
import { emit } from "../common/log.js";
import { Remote } from "../common/sandbox.js";
import { WarmPool } from "./pool.js";
import { createControllerServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const token = readFileSync(process.env.CLAIM_TOKEN_FILE ?? "/etc/lab/claim-token/token", "utf8").trim();
  if (token.length < 32) throw new Error("Claim token must be at least 32 characters");
  const remote = new Remote(config);
  const pool = new WarmPool(remote, { size: config.warmPoolSize, maxAgeSeconds: config.warmMaxAgeSeconds, sessionIdleSeconds: config.sessionIdleSeconds });
  const server = createControllerServer(pool, token);
  server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0", () => {
    emit("controller", "listening", { owner: remote.owner, warmPoolSize: config.warmPoolSize, sessionIdleSeconds: config.sessionIdleSeconds, sandboxGroup: config.sandboxGroup });
    void (async () => {
      try {
        emit("controller", "recovered", { sessions: await pool.recover() });
      } catch (error) {
        emit("controller", "error", { op: "recover", error: String(error) });
      }
      await pool.replenish();
    })();
  });
  const refill = setInterval(() => {
    void pool.sweep();
    void pool.replenish();
  }, 30_000);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(refill);
    server.close();
    await pool.close();
    emit("controller", "stopped");
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
