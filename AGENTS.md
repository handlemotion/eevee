# Eevee Agent Notes

## Chat UI & Proactivity
- Eevee's chat is a **chat**, not a dashboard. Keep the conversation stream strictly to **message bubbles and attachments** (plus voice call rows).
- Do not add inline labels, captions, urgency badges, metadata headers, status text, or dismiss/action buttons above or around message bubbles—proactive alerts and check-ins render as plain assistant chat bubbles.
- Proactivity is a **core built-in behavior**, not a configurable settings panel: do not add Settings toggles/knobs for it, and do not block valuable messages with quiet-hours gates or artificial daily caps.
- Scheduled check-ins and watches are **hidden internal plumbing** managed by Eevee through its tools—never expose them as a separate UI list or dashboard.

## App Shell
- Web and desktop render the same `EeveeShell` and must look the same. Do not fork the layout on `isDesktop`; desktop may only add window chrome (the draggable title strip and the update pill). Change the shell once, for both.

## Deployment
- `apps/server` (`eevee.work`) deploys automatically via **Cloudflare Workers Builds Git integration** on push to `main` (and surfaces as a GitHub check on commits/PRs). Do not assume manual `cf deploy` is required or be oblivious to Cloudflare deploying from Git just because `.github/workflows/` has no deploy job.
- `apps/desktop` releases are managed via `release-please` (`.github/workflows/release.yml` -> `.github/workflows/desktop-release.yml`).
