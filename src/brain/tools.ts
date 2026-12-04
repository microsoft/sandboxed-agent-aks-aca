// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { posix } from "node:path";
import { randomUUID } from "node:crypto";
import { defineTool, type Tool } from "@github/copilot-sdk";
import { z } from "zod";
import { emit } from "../common/log.js";
import { WORKSPACE, type Remote } from "../common/sandbox.js";

export const REPO_DIR = `${WORKSPACE}/repo`;
const MAX_OUTPUT = 16_000;

export interface ToolContext {
  remote: Pick<Remote, "run" | "upload">;
  sandboxId: string;
  sessionId: string;
  tally: Record<string, number>;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function truncate(text: string, max = MAX_OUTPUT): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n...[truncated ${text.length - max} characters]`;
}

/** Resolve a model-supplied path inside the sandbox workspace; anything outside is rejected. */
export function resolveSandboxPath(path: string): string {
  const resolved = posix.resolve(REPO_DIR, path);
  if (resolved !== WORKSPACE && !resolved.startsWith(`${WORKSPACE}/`)) throw new Error(`Path must be inside ${WORKSPACE}: ${path}`);
  return resolved;
}

/**
 * The brain has no shell of its own. These tools are the only way the model can act, and each
 * one executes in the claimed sandbox through the session-gated `hands-exec`.
 */
export function createSandboxTools(context: ToolContext): Tool<any>[] {
  const { remote, sandboxId, sessionId, tally } = context;

  const guard = (toolName: string, invocation: { sessionId: string; toolCallId: string }) => {
    if (invocation.sessionId !== sessionId) throw new Error(`Tool call carries session ${invocation.sessionId}, expected ${sessionId}`);
    tally[toolName] = (tally[toolName] ?? 0) + 1;
    emit("brain", "tool.call", { tool: toolName, sessionId: invocation.sessionId, toolCallId: invocation.toolCallId, sandboxId });
  };

  return [
    defineTool("sandbox_exec", {
      description: `Run a bash command inside the isolated sandbox (working directory ${REPO_DIR}). The sandbox has git, node and npm, no network access, and no secrets. Returns exit code, stdout and stderr.`,
      parameters: z.object({
        command: z.string().min(1).max(8000).describe("Bash command line"),
        timeoutSeconds: z.number().int().min(1).max(600).optional().describe("Default 120"),
      }),
      skipPermission: true,
      handler: async ({ command, timeoutSeconds }, invocation) => {
        guard("sandbox_exec", invocation);
        const result = await remote.run(sandboxId, sessionId, command, timeoutSeconds ?? 120, REPO_DIR);
        return `exit_code: ${result.exitCode}\nstdout:\n${truncate(result.stdout)}\nstderr:\n${truncate(result.stderr, 6000)}`;
      },
    }),
    defineTool("sandbox_read_file", {
      description: `Read a UTF-8 text file in the sandbox. Relative paths resolve against ${REPO_DIR}.`,
      parameters: z.object({ path: z.string().min(1).max(500) }),
      skipPermission: true,
      handler: async ({ path }, invocation) => {
        guard("sandbox_read_file", invocation);
        const result = await remote.run(sandboxId, sessionId, `head -c ${MAX_OUTPUT * 4} -- ${shellQuote(resolveSandboxPath(path))}`, 30, REPO_DIR);
        return result.exitCode === 0 ? result.stdout : `error (exit ${result.exitCode}): ${result.stderr}`;
      },
    }),
    defineTool("sandbox_write_file", {
      description: `Create or overwrite a UTF-8 text file in the sandbox (parent directories are created). Relative paths resolve against ${REPO_DIR}.`,
      parameters: z.object({ path: z.string().min(1).max(500), content: z.string().max(400_000) }),
      skipPermission: true,
      handler: async ({ path, content }, invocation) => {
        guard("sandbox_write_file", invocation);
        const target = resolveSandboxPath(path);
        const staging = `/tmp/upload-${randomUUID()}`;
        await remote.upload(sandboxId, staging, content);
        const result = await remote.run(sandboxId, sessionId, `mkdir -p -- "$(dirname -- ${shellQuote(target)})" && mv -f -- ${shellQuote(staging)} ${shellQuote(target)}`, 30, REPO_DIR);
        return result.exitCode === 0 ? `wrote ${Buffer.byteLength(content)} bytes to ${target}` : `error (exit ${result.exitCode}): ${result.stderr}`;
      },
    }),
  ];
}
