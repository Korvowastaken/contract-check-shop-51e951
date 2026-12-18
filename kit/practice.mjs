#!/usr/bin/env node
// For builders: call a service tool on the PRACTICE copy of the client's systems through the harness.
//   node kit/practice.mjs <tool> '<json args>'        e.g. node kit/practice.mjs payments_get_order '{"order_number":"HT-1001"}'
//   node kit/practice.mjs --list                       lists the tools and their input schemas (from docs/world-tools.json)
import fs from 'node:fs';
const [tool, argsJson] = process.argv.slice(2);
if (!tool || tool === '--list') {
  try { console.log(fs.readFileSync('docs/world-tools.json', 'utf8')); } catch { console.log('docs/world-tools.json not found'); }
  process.exit(0);
}
const product = process.env.PRODUCT_ID || JSON.parse(fs.readFileSync('product.json', 'utf8')).product_id;
const url = `${process.env.HARNESS_URL || 'http://127.0.0.1:8788'}/internal/practice/${encodeURIComponent(product)}`;
const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool, args: argsJson ? JSON.parse(argsJson) : {} }) });
console.log(JSON.stringify(await r.json(), null, 2));
