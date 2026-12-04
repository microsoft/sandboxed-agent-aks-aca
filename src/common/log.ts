// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** One JSON object per line on stdout so `kubectl logs` doubles as the session trace. */
export function emit(component: string, event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), component, event, ...fields })}\n`);
}
