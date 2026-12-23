/**
 * Writes the App Store certificate and profile from the environment to `<dir>`, and the
 * credentials.json that points `eas build --local` at them. Used by .github/workflows/mobile-release.yml.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const { P12_BASE64, P12_PASSWORD, PROFILE_BASE64 } = process.env;
const dir = process.argv[2];
if (!dir || !P12_BASE64 || !P12_PASSWORD || !PROFILE_BASE64) {
  console.error('Usage: P12_BASE64, P12_PASSWORD and PROFILE_BASE64 set, then write-signing-files.mjs <dir>');
  process.exit(1);
}

const certificate = resolve(dir, 'distribution.p12');
const profile = resolve(dir, 'app-store.mobileprovision');
const secret = { mode: 0o600 };
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(certificate, Buffer.from(P12_BASE64, 'base64'), secret);
writeFileSync(profile, Buffer.from(PROFILE_BASE64, 'base64'), secret);
writeFileSync(
  join(import.meta.dirname, '../credentials.json'),
  JSON.stringify({
    ios: { provisioningProfilePath: profile, distributionCertificate: { path: certificate, password: P12_PASSWORD } },
  }),
  secret,
);
