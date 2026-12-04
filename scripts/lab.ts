// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { SandboxGroupClient, endpointForRegion } from "@azure/containerapps-sandbox";
import { DefaultAzureCredential } from "@azure/identity";
import { configSchema, isSessionId, parseConfig, type Config } from "../src/common/config.js";
import { NAMESPACE, renderBrainJob, renderManifests, renderSessionJob } from "./render.js";

const CONFIG_FILE = process.env.CONFIG_FILE ?? "config.local.json";
const KNOWN_KEYS = new Set([...Object.keys(configSchema.shape), "claimToken"]);
const HELP = `Brains and hands lab (GitHub Copilot CLI + Microsoft Foundry + ACA sandbox on AKS)
usage: npm run lab -- COMMAND

  sync            merge Terraform outputs into ${CONFIG_FILE}; drop legacy keys; create claimToken
  access          grant the signed-in user Container Apps SandboxGroup Data Owner (for 'sandboxes')
  connect         az aks get-credentials + kubelogin
  build           build and push the brain/controller image to ACR; record config.image
  build-hands     build and push the sandbox image and import it as the sandbox disk image
  deploy          apply namespace, SA, config, network policies, claim token Secret, controller Deployment/Service
  run [--task T]  run one brain Job (clone, claim, Copilot refactor in the sandbox) and stream its logs
  logs [app]      logs of the controller (default) or the latest brain pod
  session --id ID "CMD"   run CMD in the sandbox of session ID (new id -> new sandbox, same id -> same sandbox)
                  [--id omitted: a new session id is generated and printed] [--end: destroy the session afterwards]
  end --id ID     end a session now: delete its sandbox
  sessions        warm pool and sessions known to the controller (attached / detached)
  sandboxes       list sandboxes in the group [--delete-all to remove them]
  disks           list sandbox disk images in the group [--delete-all to remove them]
  down            delete the controller, brain jobs, policies and sandboxes (infra is kept)`;

function exec(file: string, args: string[], options: { input?: string; capture?: boolean; allowFailure?: boolean } = {}): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const viaShell = process.platform === "win32" && file === "az";
    const argv = viaShell ? args.map((a) => (/[\s"]/.test(a) ? `"${a.replaceAll('"', '\\"')}"` : a)) : args;
    const child = spawn(file, argv, { stdio: [options.input === undefined ? "inherit" : "pipe", options.capture ? "pipe" : "inherit", "inherit"], shell: viaShell });
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 && !options.allowFailure) reject(new Error(`${file} ${args.join(" ")} exited with ${code}`));
      else resolve({ code: code ?? 1, stdout });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });
}

const capture = async (file: string, args: string[]) => (await exec(file, args, { capture: true })).stdout.trim();
const readRaw = (): Record<string, unknown> => (existsSync(CONFIG_FILE) ? (JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Record<string, unknown>) : {});
const writeRaw = (value: Record<string, unknown>) => writeFileSync(CONFIG_FILE, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const config = (): Config => parseConfig(readRaw());
const claimToken = (): string => {
  const token = readRaw().claimToken;
  if (typeof token !== "string" || token.length < 32) throw new Error("claimToken missing; run: npm run lab -- sync");
  return token;
};
const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const kubectl = (args: string[], options: Parameters<typeof exec>[2] = {}) => exec("kubectl", ["-n", NAMESPACE, ...args], options);
const apply = (yaml: string) => exec("kubectl", ["apply", "-f", "-"], { input: yaml });

function sandboxClient(c: Config) {
  return new SandboxGroupClient(new DefaultAzureCredential(), endpointForRegion(c.sandboxRegion), c.subscriptionId, c.resourceGroup, c.sandboxGroup);
}

async function acrLogin(c: Config) {
  await exec("az", ["acr", "login", "--name", c.registryServer.split(".")[0] ?? ""]);
}

async function streamJob(name: string): Promise<void> {
  for (;;) {
    const phase = (await kubectl(["get", "pods", "-l", `job-name=${name}`, "-o", "jsonpath={.items[0].status.phase}"], { capture: true, allowFailure: true })).stdout.trim();
    if (phase && phase !== "Pending") break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  await kubectl(["logs", "-f", `job/${name}`], { allowFailure: true });
  const status = (await kubectl(["get", `job/${name}`, "-o", "jsonpath={.status.succeeded}/{.status.failed}"], { capture: true })).stdout.trim();
  console.log(`\nJob ${name} finished (succeeded/failed): ${status}`);
  if (!status.startsWith("1")) process.exitCode = 1;
}

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async sync() {
    const outputs = JSON.parse(await capture("terraform", ["-chdir=infra", "output", "-json", "config"])) as Record<string, unknown>;
    const existing = readRaw();
    const merged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({ ...existing, ...outputs })) if (KNOWN_KEYS.has(key)) merged[key] = value;
    if (merged.sandboxDisk === "package-analysis") delete merged.sandboxDisk; // legacy disk of the removed application
    if (typeof merged.claimToken !== "string" || merged.claimToken.length < 32) merged.claimToken = randomBytes(24).toString("base64url");
    const parsed = parseConfig(merged);
    writeRaw({ ...merged, sandboxDisk: parsed.sandboxDisk, warmPoolSize: parsed.warmPoolSize, warmMaxAgeSeconds: parsed.warmMaxAgeSeconds, sessionIdleSeconds: parsed.sessionIdleSeconds, repoUrl: parsed.repoUrl, controllerUrl: parsed.controllerUrl });
    console.log(`Wrote ${CONFIG_FILE}`);
  },

  async access() {
    const c = config();
    const user = await capture("az", ["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"]);
    await exec("az", [
      "role", "assignment", "create", "--assignee-object-id", user, "--assignee-principal-type", "User",
      "--role", "Container Apps SandboxGroup Data Owner",
      "--scope", `/subscriptions/${c.subscriptionId}/resourceGroups/${c.resourceGroup}/providers/Microsoft.App/sandboxGroups/${c.sandboxGroup}`,
      "--subscription", c.subscriptionId,
    ]);
  },

  async connect() {
    const c = config();
    await exec("az", ["aks", "get-credentials", "--resource-group", c.resourceGroup, "--name", c.clusterName, "--subscription", c.subscriptionId, "--overwrite-existing"]);
    await exec("kubelogin", ["convert-kubeconfig", "-l", "azurecli"]);
  },

  async build() {
    const c = config();
    const image = `${c.registryServer}/agent-lab:${stamp()}`;
    await acrLogin(c);
    await exec("docker", ["build", "--platform", "linux/amd64", "-t", image, "-f", "Dockerfile", "."]);
    await exec("docker", ["push", image]);
    writeRaw({ ...readRaw(), image });
    console.log(`Recorded image: ${image}`);
  },

  async "build-hands"() {
    const c = config();
    const image = `${c.registryServer}/agent-hands:${stamp()}`;
    await acrLogin(c);
    await exec("docker", ["build", "--platform", "linux/amd64", "-t", image, "-f", "sandbox/Dockerfile", "sandbox"]);
    await exec("docker", ["push", image]);
    const token = await capture("az", ["acr", "login", "--name", c.registryServer.split(".")[0] ?? "", "--expose-token", "--query", "accessToken", "-o", "tsv"]);
    const client = sandboxClient(c);
    for await (const old of client.diskImages.list()) {
      const named = old as { id: string; name?: string; labels?: Record<string, string> };
      const name = named.name ?? named.labels?.name;
      if (name === c.sandboxDisk || name === "package-analysis") {
        console.log(`Deleting old disk image ${name} (${named.id})`);
        await client.diskImages.beginDelete(named.id).pollUntilDone();
      }
    }
    const disk = await client.diskImages.beginCreate(image, { name: c.sandboxDisk, registryCredentials: { username: "00000000-0000-0000-0000-000000000000", token } }).pollUntilDone();
    console.log(`Imported disk image ${c.sandboxDisk}: ${disk.id}`);
  },

  async deploy() {
    const c = config();
    await apply(readFileSync("k8s/namespace.yaml", "utf8")); // a fresh cluster has no namespace yet
    for (const [name, yaml] of Object.entries(renderManifests(c))) {
      if (name === "controller" || name === "controller-service") continue; // after the secret exists
      await apply(yaml);
    }
    // The token travels over stdin only: never in argv, a file, or a rendered manifest.
    const secret = { apiVersion: "v1", kind: "Secret", metadata: { name: "claim-token", namespace: NAMESPACE }, type: "Opaque", data: { token: Buffer.from(claimToken()).toString("base64") } };
    await exec("kubectl", ["apply", "--server-side", "--force-conflicts", "--field-manager=lab", "-f", "-"], { input: JSON.stringify(secret) });
    const manifests = renderManifests(c);
    await apply(manifests["controller"] ?? "");
    await apply(manifests["controller-service"] ?? "");
    await kubectl(["rollout", "restart", "deployment/controller"]);
    await kubectl(["rollout", "status", "deployment/controller", "--timeout=300s"]);
  },

  async run(args) {
    const { values } = parseArgs({ args, options: { task: { type: "string" } } });
    const c = config();
    const suffix = stamp();
    const name = `brain-${suffix}`;
    await apply(renderBrainJob(c, suffix, values.task));
    console.log(`Started job ${name}`);
    await streamJob(name);
  },

  async session(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { id: { type: "string" }, end: { type: "boolean" } } });
    const command = positionals.join(" ").trim();
    if (!command) throw new Error('usage: npm run lab -- session [--id UUID] [--end] "COMMAND"');
    const sessionId = values.id ?? randomUUID();
    if (!isSessionId(sessionId)) throw new Error("--id must be a UUID");
    const c = config();
    const suffix = stamp();
    const name = `session-${suffix}`;
    await apply(renderSessionJob(c, suffix, { sessionId, command, end: values.end }));
    console.log(`Started job ${name} for session ${sessionId}`);
    await streamJob(name);
  },

  async end(args) {
    const { values } = parseArgs({ args, options: { id: { type: "string" } } });
    if (!isSessionId(values.id)) throw new Error("usage: npm run lab -- end --id UUID");
    const c = config();
    const suffix = stamp();
    const name = `session-${suffix}`;
    await apply(renderSessionJob(c, suffix, { sessionId: values.id, command: "", end: true }));
    console.log(`Started job ${name} to end session ${values.id}`);
    await streamJob(name);
  },

  async sessions() {
    // The claim token never leaves the cluster: the controller calls itself from inside its own pod.
    const script = "fetch('http://127.0.0.1:8080/v1/pool',{headers:{authorization:'Bearer '+require('fs').readFileSync(process.env.CLAIM_TOKEN_FILE,'utf8').trim()}}).then(r=>r.json()).then(p=>console.log(JSON.stringify(p,null,2)))";
    await kubectl(["exec", "deployment/controller", "--", "node", "-e", script]);
  },

  async logs(args) {
    if (args[0] === "brain") {
      const pod = (await kubectl(["get", "pods", "-l", "app=brain", "--sort-by=.metadata.creationTimestamp", "-o", "jsonpath={.items[-1:].metadata.name}"], { capture: true })).stdout.trim();
      await kubectl(["logs", pod]);
    } else await kubectl(["logs", "deployment/controller", "--tail=200"]);
  },

  async sandboxes(args) {
    const c = config();
    const client = sandboxClient(c);
    for await (const sb of client.sandboxes.list()) {
      console.log(JSON.stringify({ id: sb.id, state: sb.state, labels: sb.labels, createdAt: sb.createdAt }));
      if (args.includes("--delete-all")) await client.sandboxes.beginDelete(sb.id).pollUntilDone();
    }
  },

  async disks(args) {
    const client = sandboxClient(config());
    for await (const disk of client.diskImages.list()) {
      console.log(JSON.stringify(disk));
      if (args.includes("--delete-all")) await client.diskImages.beginDelete(disk.id).pollUntilDone();
    }
  },

  async down() {
    await kubectl(["delete", "job", "-l", "app=brain", "--ignore-not-found"]);
    await kubectl(["delete", "deployment/controller", "service/controller", "ciliumnetworkpolicy/controller-policy", "ciliumnetworkpolicy/brain-policy", "configmap/lab-config", "secret/claim-token", "--ignore-not-found"]);
    // Session sandboxes outlive the controller by design, so take them down explicitly.
    const client = sandboxClient(config());
    for await (const sb of client.sandboxes.list()) {
      if (sb.labels?.app !== "agent-hands") continue;
      console.log(`Deleting sandbox ${sb.id}`);
      await client.sandboxes.beginDelete(sb.id).pollUntilDone();
    }
  },
};

const [name, ...rest] = process.argv.slice(2);
const command = name ? commands[name] : undefined;
if (!command) {
  console.log(HELP);
  process.exit(name && name !== "help" ? 1 : 0);
}
command(rest).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
