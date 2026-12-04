// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from "node:crypto";
import {
  SandboxGroupClient,
  endpointForRegion,
  type CreateSandboxRequest,
  type EgressPolicy,
  type Sandbox,
} from "@azure/containerapps-sandbox";
import { DefaultAzureCredential } from "@azure/identity";
import { isSessionId, type Config } from "./config.js";

export const SESSION_DIR = "/var/lib/session";
export const WORKSPACE = "/workspace";

/** No route anywhere: the state every sandbox is created in and the one the agent runs under. */
export const offlinePolicy: EgressPolicy = { defaultAction: "Deny", trafficInspection: "Full", hostRules: [], rules: [] };

/** Short window used only by the trusted driver to install dependencies before the agent starts. */
export const installPolicy: EgressPolicy = {
  ...offlinePolicy,
  rules: [{ name: "npm-read-only", match: { host: "registry.npmjs.org", methods: ["GET", "HEAD"] }, action: { type: "Allow" } }],
};

export interface ExecOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** What the warm pool needs from the sandbox service; faked in unit tests. */
export interface SandboxOps {
  create(): Promise<string>;
  verify(id: string): Promise<void>;
  bindSession(id: string, claim: SessionBinding): Promise<void>;
  destroy(id: string): Promise<void>;
  /** Sessions whose sandboxes outlived the controller that created them (optional). */
  recover?(): Promise<RecoveredSession[]>;
}

export interface SessionBinding {
  sessionId: string;
  claimedAt: string;
  source: "warm" | "cold";
  controller: string;
}

export interface RecoveredSession {
  sandboxId: string;
  binding: SessionBinding;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export class Remote implements SandboxOps {
  readonly client: SandboxGroupClient;
  /** Identifies this controller instance; stamped into every sandbox label. */
  readonly owner = randomUUID();
  private diskImageId?: Promise<string>;
  /** Sandboxes of a previous controller instance that were recovered by their session binding. */
  private readonly recovered = new Set<string>();

  constructor(
    readonly config: Config,
    client?: SandboxGroupClient,
  ) {
    this.client =
      client ??
      new SandboxGroupClient(
        new DefaultAzureCredential(),
        endpointForRegion(config.sandboxRegion),
        config.subscriptionId,
        config.resourceGroup,
        config.sandboxGroup,
      );
  }

  resolveDiskImage(): Promise<string> {
    this.diskImageId ??= (async () => {
      const wanted = this.config.sandboxDisk;
      for await (const disk of this.client.diskImages.list()) {
        const named = disk as { id: string; name?: string; labels?: Record<string, string> };
        if (named.id === wanted || named.name === wanted || named.labels?.name === wanted) return named.id;
      }
      throw new Error(`Disk image "${wanted}" not found in the sandbox group; run: npm run lab -- build-hands`);
    })();
    this.diskImageId.catch(() => (this.diskImageId = undefined));
    return this.diskImageId;
  }

  /** Create a sandbox that is isolated before it ever runs a command: deny-all egress, no ports, no secrets. */
  async create(): Promise<string> {
    const request: CreateSandboxRequest = {
      sourcesRef: { diskImage: { id: await this.resolveDiskImage(), isPublic: false } },
      labels: { app: "agent-hands", pool: "warm", controller: this.owner },
      resources: { cpu: "2000m", memory: "4096Mi", disk: "10Gi" },
      environment: {},
      connections: [],
      ports: [],
      volumes: [],
      egressPolicy: structuredClone(offlinePolicy),
      lifecycle: { autoSuspend: { enabled: false }, autoDelete: { enabled: true, deleteIntervalSeconds: this.config.warmMaxAgeSeconds + 3600 } },
    };
    const sandbox = await this.client.sandboxes.beginCreate(request, { abortSignal: AbortSignal.timeout(180_000) }).pollUntilDone();
    if (!sandbox.id) throw new Error("Sandbox service returned no id");
    try {
      await this.verify(sandbox.id);
      const probe = await this.exec(sandbox.id, "command -v hands-exec && command -v node && command -v git && test -w /var/lib/session && test -w /workspace && id -u");
      if (probe.exitCode !== 0 || probe.stdout.trim().split("\n").at(-1) === "0") throw new Error(`Sandbox image self-check failed: ${probe.stderr || probe.stdout}`);
    } catch (error) {
      await this.destroy(sandbox.id).catch(() => undefined);
      throw error;
    }
    return sandbox.id;
  }

  async describe(id: string): Promise<Sandbox> {
    return this.client.sandboxes.get(id);
  }

  async verify(id: string): Promise<void> {
    const sb = await this.describe(id);
    if (sb.id !== id || sb.labels.app !== "agent-hands" || (sb.labels.controller !== this.owner && !this.recovered.has(id))) throw new Error("Sandbox identity mismatch");
    if (sb.state !== "Running") throw new Error(`Sandbox ${id} is ${sb.state}, not Running`);
    if (sb.connections.length || sb.ports.length || Object.keys(sb.environment).length) throw new Error("Sandbox is not isolated");
    const policy = await this.client.egress.getPolicy(id);
    if (policy.defaultAction !== "Deny" || policy.rules?.length || policy.hostRules?.length) throw new Error("Sandbox egress is not deny-all");
  }

  /** Stamp the session id into the sandbox; hands-exec refuses any other id afterwards. */
  async bindSession(id: string, claim: SessionBinding): Promise<void> {
    await this.client.files.write(id, `${SESSION_DIR}/claim.json`, JSON.stringify(claim, null, 2));
    await this.client.files.write(id, `${SESSION_DIR}/session-id`, claim.sessionId);
  }

  async destroy(id: string): Promise<void> {
    this.recovered.delete(id);
    await this.client.sandboxes.beginDelete(id, { abortSignal: AbortSignal.timeout(90_000) }).pollUntilDone();
  }

  /** Find sandboxes already bound to a session (claim.json present); unclaimed spares have none. */
  async recover(): Promise<RecoveredSession[]> {
    const found: RecoveredSession[] = [];
    for (const sb of await this.list()) {
      if (!sb.id || sb.state !== "Running" || sb.labels.app !== "agent-hands") continue;
      try {
        const binding = JSON.parse(Buffer.from(await this.client.files.read(sb.id, `${SESSION_DIR}/claim.json`)).toString("utf8")) as SessionBinding;
        if (!isSessionId(binding.sessionId)) continue;
        this.recovered.add(sb.id);
        found.push({ sandboxId: sb.id, binding });
      } catch {
        // not bound to a session
      }
    }
    return found;
  }

  async list(): Promise<Sandbox[]> {
    const out: Sandbox[] = [];
    for await (const sb of this.client.sandboxes.list()) out.push(sb);
    return out;
  }

  /** Raw command as the sandbox user, without the session gate (trusted infrastructure only). */
  async exec(id: string, command: string, workingDirectory = "/", seconds = 60): Promise<ExecOutput> {
    return this.client.sandboxes.exec(id, { command, workingDirectory }, { abortSignal: AbortSignal.timeout((seconds + 20) * 1000) });
  }

  /** Gated command: the in-sandbox `hands-exec` verifies the session id, audits it, then runs the command. */
  async run(id: string, sessionId: string, command: string, seconds = 120, workingDirectory = WORKSPACE): Promise<ExecOutput> {
    const encoded = Buffer.from(command, "utf8").toString("base64");
    return this.exec(id, `hands-exec ${shellQuote(sessionId)} ${shellQuote(encoded)} ${Math.max(1, Math.floor(seconds))}`, workingDirectory, seconds);
  }

  async setPolicy(id: string, policy: EgressPolicy): Promise<EgressPolicy> {
    await this.client.egress.setPolicy(id, structuredClone(policy));
    const actual = await this.client.egress.getPolicy(id);
    const same = (a: unknown, b: unknown) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
    if (actual.defaultAction !== policy.defaultAction || !same(actual.rules, policy.rules) || !same(actual.hostRules, policy.hostRules)) {
      throw new Error("Egress policy read-back mismatch");
    }
    return actual;
  }

  async upload(id: string, path: string, content: string | Uint8Array): Promise<void> {
    await this.client.files.write(id, path, content);
  }

  async download(id: string, path: string): Promise<Uint8Array> {
    return this.client.files.read(id, path);
  }
}
