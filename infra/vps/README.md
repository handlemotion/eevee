# Eevee Persistent VPS Cloud Worker

Replace ephemeral per-task Boat.dev sandboxes with **one persistent Ubuntu VPS** (e.g. Hetzner CPX21 / CX32, ~\$6–8/mo) running:

- **Claude Code (`claude -p`)** as the primary cloud task engine (plus optional Codex / `agy`)
- **`cua-driver mcp`** exposed automatically as the `computer` MCP server
- **Real persistent desktop + Google Chrome** on `TigerVNC :99` (with localhost-only `noVNC` for signing into sites or solving CAPTCHAs over SSH/Tailscale)
- **Per-task temp isolation** so 1–2 concurrent tasks share your persistent workspace, repos, and logins without colliding on `vault.json`, `todos.json`, or `claude-mcp.json`

## Architecture

- **Main Eevee thread (chat, voice, memory, Cloud MCP, approvals):** stays on Cloudflare Workers (`apps/server`) for instant edge latency and D1 persistence.
- **Delegated cloud tasks (`target: 'cloud'`):** `TaskCoordinator` automatically routes to your connected VPS worker (`capabilities: ['cloud-worker', ...]`) instead of Boat.dev.
- **Zero inbound ports:** The VPS worker polls `eevee.work` outbound over HTTPS using a revocable bearer token (`POST /v1/computers/token`), streams live `stdout`/`stderr`/todos/artifacts to `/progress`, and honors cancellation immediately.

## 5-Minute Setup (Ubuntu 24.04 x86_64)

1. **Create an Ubuntu 24.04 x86_64 VPS** with at least 4–8 GB RAM (e.g. Hetzner CPX21 or CX32) and SSH in as a sudo-enabled user.
2. **Run the setup script:**
   ```bash
   git clone https://github.com/handlemotion/eevee.git ~/eevee
   bash ~/eevee/infra/vps/setup-ubuntu.sh
   ```
   *(Pass `INSTALL_CODEX=1` or `INSTALL_AGY=1` if you also want fallback engines installed.)*
3. **Sign into Claude Code once on the VPS** (or connect Claude in Eevee Settings—either works):
   ```bash
   claude login
   ```
4. **Generate a VPS Worker Token** in Eevee Settings → **Cloud Worker (VPS)** (or `POST /v1/computers/token`) and paste it into `/etc/eevee-worker.env`:
   ```bash
   nano /etc/eevee-worker.env
   ```
5. **Start the worker service:**
   ```bash
   sudo systemctl enable --now eevee-worker.service
   journalctl -u eevee-worker.service -f
   ```

Once registered, Eevee automatically routes `target: 'cloud'` tasks to your VPS worker—no Boat.dev account needed.

## Viewing the Persistent Desktop (Chrome Logins / 2FA)

`eevee-desktop.service` binds noVNC strictly to `127.0.0.1:6080` (never public). To open the desktop and sign into websites in Chrome:

```bash
ssh -L 6080:127.0.0.1:6080 <user>@<vps-ip>
```

Then open `http://127.0.0.1:6080/vnc.html` in your browser (or access via Tailscale). Any Chrome profile logins and cookies persist across tasks.
