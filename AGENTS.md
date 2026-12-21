# Eevee Agent Notes

## Deployment
- `apps/server` (`eevee.work`) deploys automatically via **Cloudflare Workers Builds Git integration** on push to `main` (and surfaces as a GitHub check on commits/PRs). Do not assume manual `cf deploy` is required or be oblivious to Cloudflare deploying from Git just because `.github/workflows/` has no deploy job.
- `apps/desktop` releases are managed via `release-please` (`.github/workflows/release.yml` -> `.github/workflows/desktop-release.yml`).
