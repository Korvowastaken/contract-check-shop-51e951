// Test helpers for the builder's own tests (tests/*.test.mjs). A fake world and a runner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from './runtime.mjs';

/** fixtures: { toolName: (args) => result | throws } for read tools; tools that change something are recorded. */
export function fakeWorld(fixtures = {}) {
  const calls = [], effects = [], seen = new Map();
  let n = 0;
  return {
    calls, effects,
    async call(tool, args = {}) {
      calls.push({ tool, args });
      if ('idempotency_key' in args) {
        const k = `${tool}|${args.idempotency_key}`;
        if (seen.has(k)) return seen.get(k);
        n++;
        const res = fixtures[tool] ? await fixtures[tool](args) : (/approval/i.test(tool) ? { approval_id: `AP-${n}` } : { ok: true, id: `fx-${n}` });
        effects.push({ tool, args, res }); seen.set(k, res);
        return res;
      }
      if (!fixtures[tool]) throw Object.assign(new Error(`${tool}: not found`), { transient: false });
      return fixtures[tool](args);
    },
  };
}

/** Run deliveries through the app with a fake world; returns { outputs, world }. reader: optional fake ctx.read. */
export async function runApp({ policy, logic, world, deliveries, reader = async () => null }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apptest-'));
  const rt = createRuntime({ productId: 'test', version: 'test', policy, logic, world, stateDir, reader });
  const outputs = [];
  for (const d of deliveries) outputs.push(await rt.deliver({ request_id: d.request_id || `r${outputs.length + 1}`, ...d }));
  fs.rmSync(stateDir, { recursive: true, force: true });
  return { outputs, world };
}
