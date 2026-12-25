// Stops the Production sync when Doppler would change a secret that must never change by accident (src/ops/secrets.ts):
// compares the live Worker's fingerprints (GET /v1/ops/secret-fingerprints) against the same HMAC of each Doppler value.
// Prints names only.
//   node check-fingerprints.mjs <worker url>     Doppler's config as JSON on stdin (doppler.sh json)
import { createHmac } from 'node:crypto';

const base = process.argv[2];
let input = '';
for await (const chunk of process.stdin) input += chunk;
const doppler = JSON.parse(input);
const res = await fetch(`${base}/v1/ops/secret-fingerprints`, { headers: { 'cache-control': 'no-cache' } });
if (res.status === 404) {
  // First-time bootstrap before /v1/ops/secret-fingerprints is live on the Worker:
  // still require pinned keys to be non-empty in Doppler.
  const required = ['SECRETS_KEK', 'BETTER_AUTH_SECRET'];
  const missing = required.filter((k) => typeof doppler[k] !== 'string' || !doppler[k].trim());
  if (missing.length) {
    console.error('Refusing to sync; missing required pinned secrets in Doppler:\n' + missing.join('\n'));
    process.exit(1);
  }
  console.warn(`${base}/v1/ops/secret-fingerprints returned 404 (bootstrap); verified pinned secrets exist in Doppler`);
  process.exit(0);
}
if (!res.ok) throw new Error(`${base}/v1/ops/secret-fingerprints answered ${res.status}`);
const { message, fingerprints } = await res.json();
const bad = [];
for (const [name, live] of Object.entries(fingerprints)) {
  const value = typeof doppler[name] === 'string' ? doppler[name].trim() : '';
  if (!value) {
    bad.push(`${name}: missing in Doppler`);
    continue;
  }
  if (live === null) {
    console.log(`${name}: not set on the Worker yet; Doppler's value will be its first`);
    continue;
  }
  const mine = createHmac('sha256', value).update(message).digest('hex').slice(0, 32);
  if (mine === live) console.log(`${name}: matches the Worker`);
  else bad.push(`${name}: differs from the Worker`);
}
if (bad.length) {
  console.error('Refusing to sync; these must match production first:\n' + bad.join('\n'));
  process.exit(1);
}
