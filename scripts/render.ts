// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { stringify } from "yaml";
import { type Config } from "../src/common/config.js";

export const NAMESPACE = "brains-hands";
const DNS_PORTS = [{ port: "53", protocol: "ANY" }];
const HTTPS = [{ ports: [{ port: "443", protocol: "TCP" }] }];

type Manifest = Record<string, unknown>;

const securityContext = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  runAsUser: 10001,
  runAsGroup: 10001,
  capabilities: { drop: ["ALL"] },
  seccompProfile: { type: "RuntimeDefault" },
};

function requireImage(config: Config): string {
  if (!config.image) throw new Error("config.image is not set; run: npm run lab -- build");
  return config.image;
}

const podBase = (app: string) => ({
  metadata: { labels: { app, "azure.workload.identity/use": "true" } },
  spec: {
    serviceAccountName: "brain",
    automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } },
    volumes: [
      { name: "config", configMap: { name: "lab-config" } },
      { name: "claim-token", secret: { secretName: "claim-token", defaultMode: 0o440 } },
      { name: "tmp", emptyDir: {} },
      { name: "work", emptyDir: { sizeLimit: "1Gi" } },
    ],
    containers: [] as Manifest[],
  },
});

const sharedEnv = [
  { name: "CONFIG_FILE", value: "/etc/lab-config/config.json" },
  { name: "CLAIM_TOKEN_FILE", value: "/etc/lab-token/token" },
  { name: "HOME", value: "/tmp/home" },
];
const sharedMounts = [
  { name: "config", mountPath: "/etc/lab-config", readOnly: true },
  { name: "claim-token", mountPath: "/etc/lab-token", readOnly: true },
  { name: "tmp", mountPath: "/tmp" },
  { name: "work", mountPath: "/work" },
];

const dnsRule = {
  toEndpoints: [{ matchLabels: { "k8s:io.kubernetes.pod.namespace": "kube-system", "k8s-app": "kube-dns" } }],
  toPorts: [{ ports: DNS_PORTS, rules: { dns: [{ matchPattern: "*" }] } }],
};

// Cilium's "*" matches a single DNS label; the data plane is management.<region>.azuredevcompute.io (and deeper).
const SANDBOX_HOSTS = ["*.azuredevcompute.io", "*.*.azuredevcompute.io", "*.*.*.azuredevcompute.io"];

const fqdnRule = (names: string[], patterns: string[] = []) => ({
  toFQDNs: [...names.map((matchName) => ({ matchName })), ...patterns.map((matchPattern) => ({ matchPattern }))],
  toPorts: HTTPS.flatMap((h) => h.ports.map((p) => ({ ports: [p] }))),
});

/** Config the pods see: everything non-secret. The claim token is a separate Secret. */
export function podConfig(config: Config): string {
  return JSON.stringify(config, null, 2);
}

export function renderManifests(config: Config): Record<string, string> {
  const image = requireImage(config);
  const foundryHost = new URL(config.openaiEndpoint).hostname;
  const out: Record<string, Manifest> = {};

  out["service-account"] = {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: {
      name: "brain",
      namespace: NAMESPACE,
      annotations: { "azure.workload.identity/client-id": config.managedIdentityClientId, "azure.workload.identity/tenant-id": config.tenantId },
    },
    automountServiceAccountToken: false,
  };

  out["config"] = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: "lab-config", namespace: NAMESPACE },
    data: { "config.json": podConfig(config) },
  };

  // Network: default-deny stays in place (infra); each workload gets only what it needs.
  out["controller-policy"] = {
    apiVersion: "cilium.io/v2",
    kind: "CiliumNetworkPolicy",
    metadata: { name: "controller-policy", namespace: NAMESPACE },
    spec: {
      endpointSelector: { matchLabels: { app: "controller" } },
      ingress: [{ fromEndpoints: [{ matchLabels: { app: "brain" } }], toPorts: [{ ports: [{ port: "8080", protocol: "TCP" }] }] }],
      egress: [dnsRule, fqdnRule(["login.microsoftonline.com"], SANDBOX_HOSTS)],
    },
  };
  out["brain-policy"] = {
    apiVersion: "cilium.io/v2",
    kind: "CiliumNetworkPolicy",
    metadata: { name: "brain-policy", namespace: NAMESPACE },
    spec: {
      endpointSelector: { matchLabels: { app: "brain" } },
      egress: [
        dnsRule,
        { toEndpoints: [{ matchLabels: { app: "controller" } }], toPorts: [{ ports: [{ port: "8080", protocol: "TCP" }] }] },
        // github.com: clone; login: workload-identity token exchange; Foundry: the model; azuredevcompute: sandbox data plane.
        fqdnRule(["github.com", "login.microsoftonline.com", foundryHost], SANDBOX_HOSTS),
      ],
    },
  };

  const base = podBase("controller");
  out["controller"] = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "controller", namespace: NAMESPACE },
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: { app: "controller" } },
      template: {
        metadata: base.metadata,
        spec: {
          ...base.spec,
          terminationGracePeriodSeconds: 150,
          containers: [
            {
              name: "controller",
              image,
              command: ["node", "dist/controller/main.js"],
              env: sharedEnv,
              ports: [{ containerPort: 8080, name: "http" }],
              readinessProbe: { httpGet: { path: "/healthz", port: "http" }, periodSeconds: 5 },
              resources: { requests: { cpu: "100m", memory: "256Mi" }, limits: { memory: "512Mi" } },
              securityContext,
              volumeMounts: sharedMounts,
            },
          ],
        },
      },
    },
  };
  out["controller-service"] = {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: "controller", namespace: NAMESPACE },
    spec: { selector: { app: "controller" }, ports: [{ name: "http", port: 8080, targetPort: "http" }] },
  };

  return Object.fromEntries(Object.entries(out).map(([name, manifest]) => [name, stringify(manifest)]));
}

/** One brain run = one Job. The task prompt is optional; the default is the teams-app refactor. */
interface BrainJobSpec {
  name: string;
  entry: string;
  env: { name: string; value: string }[];
  deadlineSeconds: number;
}

function brainJob(config: Config, spec: BrainJobSpec): string {
  const image = requireImage(config);
  const base = podBase("brain");
  const job: Manifest = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: spec.name, namespace: NAMESPACE, labels: { app: "brain" } },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: spec.deadlineSeconds,
      ttlSecondsAfterFinished: 7200,
      template: {
        metadata: base.metadata,
        spec: {
          ...base.spec,
          restartPolicy: "Never",
          containers: [
            {
              name: "brain",
              image,
              command: ["node", spec.entry],
              env: [
                ...sharedEnv,
                { name: "POD_NAME", valueFrom: { fieldRef: { fieldPath: "metadata.name" } } },
                { name: "NODE_NAME", valueFrom: { fieldRef: { fieldPath: "spec.nodeName" } } },
                { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
                ...spec.env,
              ],
              resources: { requests: { cpu: "250m", memory: "512Mi" }, limits: { memory: "1Gi" } },
              securityContext,
              volumeMounts: sharedMounts,
            },
          ],
        },
      },
    },
  };
  return stringify(job);
}

/** One brain run = one Job. The task prompt is optional; the default is the teams-app refactor. */
export function renderBrainJob(config: Config, suffix: string, task?: string): string {
  return brainJob(config, {
    name: `brain-${suffix}`,
    entry: "dist/brain/main.js",
    env: task ? [{ name: "TASK_PROMPT", value: task }] : [],
    deadlineSeconds: 2400,
  });
}

/** One command for one session id: the same id is routed back to the same sandbox. */
export function renderSessionJob(config: Config, suffix: string, session: { sessionId: string; command: string; end?: boolean }): string {
  return brainJob(config, {
    name: `session-${suffix}`,
    entry: "dist/brain/session.js",
    env: [
      { name: "SESSION_ID", value: session.sessionId },
      { name: "COMMAND", value: session.command },
      ...(session.end ? [{ name: "END", value: "1" }] : []),
    ],
    deadlineSeconds: 600,
  });
}