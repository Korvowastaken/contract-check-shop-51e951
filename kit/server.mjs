// Entry point of a deployed product version: `node kit/server.mjs` in the product checkout.
// POST /deliver → app/logic.mjs handle(); GET /health → { ok, version }.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRuntime } from './runtime.mjs';
import { createWorld } from './world.mjs';

const root = process.cwd();
const env = process.env;
const log = (ev, f = {}) => console.log(JSON.stringify({ ts: new Date().toISOString(), ev, version: env.APP_VERSION, ...f }));
const policy = JSON.parse(fs.readFileSync(path.join(root, 'app', 'policy.json'), 'utf8'));
const logic = await import(pathToFileURL(path.join(root, 'app', 'logic.mjs')).href);
const world = createWorld({ url: env.WORLD_MCP_URL, token: env.WORLD_TOKEN, log });
const runtime = createRuntime({
  productId: env.PRODUCT_ID, version: env.APP_VERSION, policy, logic, world,
  stateDir: env.STATE_DIR, killFile: env.KILL_FILE, log,
});

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, version: env.APP_VERSION, commit: env.COMMIT_SHA }));
    return;
  }
  if (req.method === 'POST' && req.url === '/deliver') {
    const chunks = []; for await (const c of req) chunks.push(c);
    let d; try { d = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { res.writeHead(400).end(); return; }
    const out = await runtime.deliver(d);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    return;
  }
  res.writeHead(404).end();
});
server.requestTimeout = 0;
server.listen(Number(env.PORT), '127.0.0.1', () => log('app.listening', { port: env.PORT }));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
