# Releases & Distribution

Granola Desktop releases are versioned by `release-please` and built automatically on GitHub Actions for **macOS** and **Windows**.

## Naming & Versioning Rules (Conventional Commits)

Pull request titles targeting `main` are enforced by `.github/workflows/pr-title.yml` using Conventional Commits:

```
<type>(<optional-scope>): <short description>
```

| Commit / PR title | Version bump | Appears in `CHANGELOG.md` |
| --- | --- | --- |
| `feat(desktop): add Windows installer` | Minor (`0.1.0` -> `0.2.0`) | Features |
| `fix(desktop): keep tray icon visible on dark taskbar` | Patch (`0.1.0` -> `0.1.1`) | Fixes |
| `perf(desktop): reduce wake-word idle CPU` | Patch (`0.1.0` -> `0.1.1`) | Performance |
| `revert: ...` | Patch | Reverts |
| `feat(desktop)!: ...` or `BREAKING CHANGE:` footer | Breaking / Major | Features |
| `chore`, `docs`, `ci`, `test`, `refactor`, `build`, `style` | No version bump | Hidden |

Recommended scopes: `desktop`, `shared`, `backend`, `edge`, `ci`, `release`.

Do not hand-edit `apps/desktop/package.json` version numbers or `apps/desktop/CHANGELOG.md` — `release-please` owns both. To force a specific version (for example `1.0.0`), include `Release-As: 1.0.0` in the commit body on `main`.

## Shipping a Release

1. Merge PRs into `main` with Conventional Commit titles (squash-merge so the PR title becomes the commit on `main`).
2. `.github/workflows/release.yml` maintains a single open release PR (`chore(main): release main`) with the next version and generated changelog.
3. Merge that release PR. Merging it:
   - Tags `desktop-vX.Y.Z` and creates the GitHub Release.
   - Triggers `.github/workflows/desktop-release.yml`, which builds in parallel:
     - **macOS (`macos-26`)**: `.dmg`, `.zip`, `.blockmap`, and `latest-mac.yml`.
     - **Windows (`windows-2025`)**: NSIS Setup `.exe`, `.blockmap`, and `latest.yml`.
   - Uploads all artifacts to the GitHub Release.
4. Running Granola apps check GitHub Releases automatically (on startup and every 4 hours, or manually via **Check for Updates…** in the menu bar / system tray) and either auto-download + offer one-click **Restart to Install**, or recommend downloading the new release directly from the menu bar.

To rebuild or retry any existing tag, open **Actions → Desktop release → Run workflow** and enter the tag (e.g. `desktop-v0.2.0`).

## iPhone App

`.github/workflows/mobile.yml` ships `apps/mobile` from GitHub's macOS runners on every push to `main` that touches it. Expo stores the build counter and over-the-air updates; it never runs a build.

| Change | What happens |
| --- | --- |
| JavaScript, styles or images | Published as an over-the-air update. Phones download it on one launch and run it on the next. |
| `version` raised in `apps/mobile/app.json` | Built, uploaded to TestFlight and tagged `mobile-vX.Y.Z`. |
| Native code without a new `version` | The job fails and asks for a new version, because an update cannot carry native code. |

To upload another build of the same version, open **Actions → Mobile → Run workflow**.

Required repository secrets: `EXPO_TOKEN`, `ASC_API_KEY_P8` (the `.p8` text), `ASC_KEY_ID`, `ASC_ISSUER_ID`, `IOS_DISTRIBUTION_P12_BASE64`, `IOS_DISTRIBUTION_P12_PASSWORD` and `IOS_APP_STORE_PROFILE_BASE64`. The App Store Connect key must be a team key. The certificate is shared with Omni; it and the profile expire on 2027-11-18, and the profile must be regenerated whenever the app gains a new entitlement. Set them in Doppler (project `eevee`, config `ci`), which syncs them to GitHub; do not edit them in GitHub.

Notifications need the Worker secrets `APNS_KEY_P8`, `APNS_KEY_ID` and `APPLE_TEAM_ID`. Without them the server sends none.

The App Store Connect listing is named "Eevee Work" because "Eevee" was taken. The name under the icon is Eevee.

## Optional Secrets

Releases work out of the box with zero extra secrets (unsigned builds still publish `.dmg`, `.zip`, `.exe`, `latest-mac.yml`, and `latest.yml`). Add these repository secrets when you are ready for signed / notarized builds:

| Secret | Purpose |
| --- | --- |
| `RELEASE_PLEASE_TOKEN` | Optional fine-grained PAT (`contents: write`, `pull-requests: write`) so `Checks` runs automatically on the release PR. |
| `MAC_CSC_LINK` | Base64-encoded macOS Developer ID Application `.p12` certificate. |
| `MAC_CSC_KEY_PASSWORD` | Export password for `MAC_CSC_LINK`. |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Optional Apple notarization credentials (or `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`). |
| `WIN_CSC_LINK` | Base64-encoded Windows Authenticode `.pfx`/`.p12` certificate. |
| `WIN_CSC_KEY_PASSWORD` | Export password for `WIN_CSC_LINK`. |
