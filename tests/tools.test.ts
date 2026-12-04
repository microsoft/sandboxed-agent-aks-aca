// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createSandboxTools, resolveSandboxPath, truncate } from "../src/brain/tools.js";

const SESSION = "55555555-5555-4555-8555-555555555555";

function setup() {
  const calls: { sessionId: string; command: string }[] = [];
  const uploads: string[] = [];
  const tally: Record<string, number> = {};
  const remote = {
    run: async (_id: string, sessionId: string, command: string) => {
      calls.push({ sessionId, command });
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    upload: async (_id: string, path: string) => void uploads.push(path),
  };
  const tools = createSandboxTools({ remote, sandboxId: "sb-1", sessionId: SESSION, tally });
  const tool = (name: string) => {
    const found = tools.find((t) => t.name === name);
    assert.ok(found?.handler, name);
    return found.handler as (args: unknown, invocation: { sessionId: string; toolCallId: string; toolName: string; arguments: unknown }) => Promise<string>;
  };
  return { calls, uploads, tally, tool };
}

test("sandbox paths stay inside /workspace", () => {
  assert.equal(resolveSandboxPath("src/index.ts"), "/workspace/repo/src/index.ts");
  assert.equal(resolveSandboxPath("/workspace/other"), "/workspace/other");
  assert.throws(() => resolveSandboxPath("../../etc/passwd"));
  assert.throws(() => resolveSandboxPath("/etc/passwd"));
});

test("only sandbox tools exist and each call is run under the claimed session id", async () => {
  const { calls, tally, tool } = setup();
  const result = await tool("sandbox_exec")({ command: "npm test" }, { sessionId: SESSION, toolCallId: "call-1", toolName: "sandbox_exec", arguments: {} });
  assert.match(result, /exit_code: 0/);
  assert.deepEqual(calls.map((c) => c.sessionId), [SESSION]);
  assert.equal(tally.sandbox_exec, 1);
});

test("a tool call that carries another session id is rejected before reaching the sandbox", async () => {
  const { calls, tool } = setup();
  await assert.rejects(
    tool("sandbox_exec")({ command: "id" }, { sessionId: "66666666-6666-4666-8666-666666666666", toolCallId: "call-2", toolName: "sandbox_exec", arguments: {} }),
    /expected/,
  );
  assert.equal(calls.length, 0);
});

test("writes are staged then moved with the gated exec", async () => {
  const { calls, uploads, tool } = setup();
  await tool("sandbox_write_file")({ path: "src/chat.ts", content: "export {};\n" }, { sessionId: SESSION, toolCallId: "call-3", toolName: "sandbox_write_file", arguments: {} });
  assert.equal(uploads.length, 1);
  assert.match(calls[0]?.command ?? "", /mv -f/);
});

test("long output is truncated", () => {
  assert.match(truncate("x".repeat(100), 10), /truncated 90 characters/);
});
