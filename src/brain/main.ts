// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { DefaultAzureCredential } from "@azure/identity";
import { CopilotClient, ToolSet, approveAll } from "@github/copilot-sdk";
import { foundryBaseUrl, loadConfig } from "../common/config.js";
import { emit } from "../common/log.js";
import { Remote, WORKSPACE, installPolicy, offlinePolicy } from "../common/sandbox.js";
import { ControllerClient } from "./controller-client.js";
import { REPO_DIR, createSandboxTools, truncate } from "./tools.js";

const run = promisify(execFile);
const COGNITIVE_SCOPE = "https://cognitiveservices.azure.com/.default";
const LOCAL_REPO = "/work/repo";

export const DEFAULT_TASK = [
  "This repository is a TypeScript/Express/React Microsoft Teams tab app.",
  "Refactor the chat request handling in src/index.ts: extract the JSON body reading and the validation/normalisation of the chat messages into a new module src/chat.ts as small, pure, exported functions, and make src/index.ts use them without changing its HTTP behaviour.",
  "The repository has no tests: add unit tests for the new module using the built-in `node:test` runner and `node:assert/strict` (no new dependencies; Node 24 runs TypeScript directly, e.g. `node --test src/chat.test.ts`).",
  "Run the test suite and `npm run build` in the sandbox and keep fixing until both pass. Finish with a short summary of what you changed and the exact commands you ran.",
].join(" ");

const banner = (title: string) => console.log(`\n${"=".repeat(8)} ${title} ${"=".repeat(8)}`);
const show = (label: string, value: unknown) => console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

async function sh(file: string, args: string[] = [], cwd?: string): Promise<string> {
  const { stdout } = await run(file, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

async function main(): Promise<void> {
  const config = loadConfig();
  const token = readFileSync(process.env.CLAIM_TOKEN_FILE ?? "/etc/lab/claim-token/token", "utf8").trim();
  const sessionId = randomUUID();
  const evidence: Record<string, unknown> = { sessionId };
  const controller = new ControllerClient(config.controllerUrl, token);
  const remote = new Remote(config);
  let claimed = false;

  try {
    // ---- Event 1: the agent loop runs in a regular AKS pod and clones the repo there.
    banner("EVENT 1: clone the repo inside the regular agent-loop pod on AKS");
    show("driver pod", { name: process.env.POD_NAME, node: process.env.NODE_NAME, hostname: await sh("hostname"), namespace: process.env.POD_NAMESPACE });
    show("sessionId", sessionId);
    emit("brain", "session.start", { sessionId, pod: process.env.POD_NAME, node: process.env.NODE_NAME });
    mkdirSync("/work", { recursive: true });
    await sh("git", ["clone", "--depth", "1", config.repoUrl, LOCAL_REPO]);
    const head = await sh("git", ["rev-parse", "HEAD"], LOCAL_REPO);
    const files = (await sh("git", ["ls-files"], LOCAL_REPO)).split("\n");
    show("cloned", { repo: config.repoUrl, head, path: LOCAL_REPO, trackedFiles: files.length });
    show("top-level", await sh("ls", ["-1"], LOCAL_REPO).then((s) => s.split("\n").join(" ")));
    evidence.clone = { repo: config.repoUrl, head, pod: process.env.POD_NAME, node: process.env.NODE_NAME, trackedFiles: files.length };

    // ---- Claim a sandbox bound to this session (warm when the pool has a spare, otherwise cold).
    emit("brain", "claim.request", { sessionId });
    const claim = await controller.claim(sessionId);
    claimed = true;
    emit("brain", "claim.granted", { ...claim });
    const sandboxId = claim.sandboxId;
    evidence.claim = claim;

    // ---- Stage the repo into the sandbox and prove where it runs.
    await sh("tar", ["-czf", "/tmp/repo.tgz", "-C", "/work", "repo"]);
    await remote.upload(sandboxId, `${WORKSPACE}/repo.tgz`, readFileSync("/tmp/repo.tgz"));
    const extract = await remote.run(sandboxId, sessionId, `tar -xzf ${WORKSPACE}/repo.tgz -C ${WORKSPACE} && rm ${WORKSPACE}/repo.tgz && git -C ${REPO_DIR} rev-parse HEAD`, 60);
    show("repo copied into the sandbox, HEAD", extract.stdout.trim());

    // ---- Event 2 (part 1): show the work happens inside an ACA sandbox.
    banner("EVENT 2: refactor with GitHub Copilot CLI; execution is inside an ACA sandbox");
    const info = await remote.describe(sandboxId);
    const inside = await remote.run(sandboxId, sessionId, "echo host=$(hostname); uname -srm; grep PRETTY_NAME /etc/os-release; echo uid=$(id -u); node --version; git --version", 20);
    show("ACA sandbox", { id: info.id, state: info.state, region: info.region, hostname: info.hostname, group: config.sandboxGroup, labels: info.labels, vmm: info.vmmType });
    show("inside the sandbox", inside.stdout.trim().replaceAll("\n", " | "));
    show("driver pod hostname (different)", await sh("hostname"));
    evidence.sandbox = { id: info.id, state: info.state, region: info.region, hostname: info.hostname, labels: info.labels, inside: inside.stdout.trim() };

    // Dependencies are installed by the trusted driver in a short, narrow egress window, then the sandbox is re-locked.
    await remote.setPolicy(sandboxId, installPolicy);
    const install = await remote.run(sandboxId, sessionId, "sed -i -E 's#https://[^\"]*/npm/registry/#https://registry.npmjs.org/#' package-lock.json; npm ci --ignore-scripts --no-audit --no-fund > /tmp/npm-ci.log 2>&1; rc=$?; git checkout -- package-lock.json; grep -E \"npm error|ERR\" /tmp/npm-ci.log | head -8; exit $rc", 240, REPO_DIR);
    show("npm ci (egress limited to registry.npmjs.org GET/HEAD)", { exitCode: install.exitCode, tail: install.stdout.trim().replaceAll("\n", " | ") });
    const locked = await remote.setPolicy(sandboxId, offlinePolicy);
    const probe = await remote.run(sandboxId, sessionId, `node -e "fetch('https://example.com',{signal:AbortSignal.timeout(8000)}).then(r=>{console.log(r.ok?'REACHABLE':'BLOCKED: egress proxy answered HTTP '+r.status)},e=>{console.log('BLOCKED: '+(e.cause?.code??e.message))})"`, 20);
    show("egress policy now", { defaultAction: locked.defaultAction, rules: locked.rules?.length ?? 0 });
    show("outbound probe from the sandbox", probe.stdout.trim());
    evidence.network = { install: install.exitCode, probe: probe.stdout.trim() };
    if (install.exitCode !== 0 || !probe.stdout.includes("BLOCKED")) throw new Error("Sandbox setup failed: dependency install or egress lock-down did not behave as expected");

    // ---- The agent loop: Copilot CLI runtime against Foundry, tools only reach the sandbox.
    const tally: Record<string, number> = {};
    const credential = new DefaultAzureCredential();
    const wireApi = process.env.FOUNDRY_WIRE_API === "completions" ? "completions" : "responses";
    mkdirSync("/tmp/copilot-cwd", { recursive: true });
    const client = new CopilotClient({
      mode: "empty",
      baseDirectory: "/tmp/copilot",
      env: { ...process.env, COPILOT_OFFLINE: "true", HOME: "/tmp/home" },
      logLevel: "warning",
    });
    const session = await client.createSession({
      sessionId,
      model: config.openaiDeployment,
      provider: {
        type: "openai",
        baseUrl: foundryBaseUrl(config),
        wireApi,
        wireModel: config.openaiDeployment,
        bearerTokenProvider: async () => (await credential.getToken(COGNITIVE_SCOPE)).token,
      },
      workingDirectory: "/tmp/copilot-cwd",
      tools: createSandboxTools({ remote, sandboxId, sessionId, tally }),
      availableTools: new ToolSet().addCustom("*"),
      onPermissionRequest: approveAll,
      systemMessage: {
        mode: "append",
        content: `You are running in a "brains and hands" setup. You have no local shell or filesystem. The repository is at ${REPO_DIR} inside an isolated sandbox with dependencies already installed and no network access. Use only the sandbox_* tools. Do not try to install packages.`,
      },
    });
    show("copilot session", { id: session.sessionId, equalsClaimSession: session.sessionId === sessionId, model: config.openaiDeployment, endpoint: foundryBaseUrl(config), wireApi, builtinTools: "disabled (custom tools only)" });
    emit("brain", "copilot.session", { sessionId: session.sessionId, sandboxId });
    session.on((event) => {
      const data = (event as { data?: Record<string, unknown> }).data ?? {};
      if (event.type === "tool.execution_start") emit("brain", "copilot.tool.start", { sessionId, tool: data.toolName, toolCallId: data.toolCallId });
      else if (event.type === "tool.execution_complete") emit("brain", "copilot.tool.done", { sessionId, toolCallId: data.toolCallId, success: data.success });
      else if (event.type === "session.error") emit("brain", "copilot.error", { sessionId, message: data.message });
    });

    const reply = await session.sendAndWait({ prompt: process.env.TASK_PROMPT ?? DEFAULT_TASK }, 20 * 60_000);
    const summary = String((reply?.data as { content?: string } | undefined)?.content ?? "(no final message)");
    await session.disconnect();
    await client.stop();
    show("copilot final message", truncate(summary, 3000));
    show("tool calls executed in the sandbox", tally);

    // ---- Independent verification, run by the driver (not the model), in the sandbox.
    banner("EVENT 2 (result): independent verification inside the sandbox");
    const status = await remote.run(sandboxId, sessionId, "git status --short; echo ---; git diff --stat", 30, REPO_DIR);
    show("git status / diff --stat", status.stdout.trim().replaceAll("\n", " | "));
    const tests = await remote.run(
      sandboxId,
      sessionId,
      `files=$(git ls-files -m -o --exclude-standard | grep -E '\\.test\\.(ts|js|mjs)$' || true); echo "test files: $files"; [ -n "$files" ] && node --test $files 2>&1 | tail -15`,
      180,
      REPO_DIR,
    );
    const build = await remote.run(sandboxId, sessionId, "npm run build 2>&1 | tail -5", 240, REPO_DIR);
    show("node --test", { exitCode: tests.exitCode, output: tests.stdout.trim().replaceAll("\n", " | ") });
    show("npm run build", { exitCode: build.exitCode, output: build.stdout.trim().replaceAll("\n", " | ") });
    const diff = await remote.run(sandboxId, sessionId, "git diff -- src/index.ts | head -c 6000; echo; echo '--- new files:'; git ls-files -o --exclude-standard", 30, REPO_DIR);
    show("diff of src/index.ts", "\n" + diff.stdout);
    const decisions = await remote.client.egress.getDecisions(sandboxId).catch(() => undefined);
    const countBy = (key: string): number => {
      let total = 0;
      const walk = (value: unknown): void => {
        if (Array.isArray(value)) return;
        if (value && typeof value === "object") {
          for (const [k, v] of Object.entries(value)) {
            if (k === key && Array.isArray(v)) total += v.length;
            else walk(v);
          }
        }
      };
      walk(decisions);
      return total;
    };
    const egress = { allowed: countBy("allowed"), denied: countBy("denied") };
    show("sandbox egress decisions (proxy log)", egress);
    evidence.agent = { toolCalls: tally, testsExit: tests.exitCode, buildExit: build.exitCode, finalMessage: truncate(summary, 1500), egress };
    const audit = await remote.exec(sandboxId, "wc -l < /var/lib/session/audit.log; tail -3 /var/lib/session/audit.log");
    show("sandbox audit log (session-stamped, every gated command)", audit.stdout.trim().replaceAll("\n", " | "));
    evidence.audit = audit.stdout.trim();
    evidence.passed = tests.exitCode === 0 && build.exitCode === 0 && Object.values(tally).reduce((a, b) => a + b, 0) > 0;
  } finally {
    banner("CLEANUP / POOL REFILL");
    if (claimed) {
      // A one-shot run ends its session: the sandbox is deleted. (npm run lab -- session keeps and reattaches sessions.)
      await controller.destroy(sessionId).catch((error) => console.error(`destroy failed: ${error}`));
      emit("brain", "session.ended", { sessionId });
    }
    const poolAfter = await controller.pool().catch(() => undefined);
    if (poolAfter) show("pool after (spares keep being refilled off the critical path)", { target: poolAfter.target, ready: poolAfter.ready.map((r) => r.id), creating: poolAfter.creating });
    evidence.poolAfter = poolAfter;
    writeFileSync("/tmp/evidence.json", JSON.stringify(evidence, null, 2));
    banner("EVIDENCE");
    console.log(JSON.stringify(evidence, null, 2));
  }
  if (evidence.passed !== true) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
