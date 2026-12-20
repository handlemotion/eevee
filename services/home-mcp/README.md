# `@granola/home-mcp`

Local and remote MCP server that wires Eevee to your home devices:

- **LG webOS TV**: Wake-on-LAN power on, power off, launch apps (`netflix`, `youtube`, `apple_music`, `spotify`, `prime`, `disney`, `max`, `plex`, `twitch`, or any installed webOS app ID), switch HDMI inputs, volume/mute, playback controls, and on-screen toasts.
- **Apple Music (`target: "speaker"` vs `"tv"`)**:
  - **Windows / Linux / LAN**: Drives [Cider](https://cider.sh/) over its local RPC API (`http://127.0.0.1:10767`) so music plays straight out of your Windows PC (and your paired Alexa Bluetooth speaker).
  - **macOS**: Automatically falls back to native `Music.app` via AppleScript when Cider is not running.
  - **TV**: Launches Apple Music (or YouTube for music videos) on the LG webOS TV.
- **Dual transport**:
  - `stdio` (default) for direct local wiring in Eevee Desktop on **macOS** or **Windows**.
  - Streamable HTTP (`--http`) with Bearer token auth so your **Mac** can control your **Windows PC's speaker + LG TV** over LAN, and **iPhone / iMessage** (`apps/server`) can control your home via a **Cloudflare Tunnel**.

---

## 1. Build

```bash
pnpm --filter @granola/home-mcp build
```

## 2. Configure your LG TV + Music

Set environment variables (in Eevee's MCP server config) or create `~/.eevee-home/config.json`:

```json
{
  "tv": {
    "name": "Living Room TV",
    "ip": "192.168.1.50",
    "mac": "AA:BB:CC:DD:EE:FF"
  },
  "music": {
    "backend": "auto",
    "ciderUrl": "http://127.0.0.1:10767",
    "defaultTarget": "speaker",
    "storefront": "us"
  }
}
```

### LG TV one-time settings
1. On your LG TV, go to **Settings → General → External Devices → TV On With Mobile** (or **Network → LG Connect Apps**) and enable **Turn On via Wi-Fi**.
2. Find your TV's IP and MAC address in **Settings → Network → Wi-Fi / Wired Connection**.
3. The first time Eevee sends a command to the TV, press **Accept** on the pairing popup on your TV screen. The pairing key is saved automatically to `~/.eevee-home/lgtv-key.json`.

### Cider (Windows / Linux)
1. Open Cider → **Settings → Connectivity → Manage External Application Access (RPC)** and enable the API on port `10767`.
2. If you enable an App Token in Cider, pass it via `CIDER_TOKEN` (or `music.ciderToken`).

---

## 3. Connect to Eevee

### A. Direct local `stdio` (Mac or Windows Desktop)
In Eevee Desktop → **MCP Servers → Add Server**:
- **Transport:** `stdio`
- **Command:** `node`
- **Args:** `["/absolute/path/to/eevee/services/home-mcp/dist/index.js"]`
- **Env (optional if using `~/.eevee-home/config.json`):**
  - `LGTV_IP=192.168.1.50`
  - `LGTV_MAC=AA:BB:CC:DD:EE:FF`
  - `CIDER_URL=http://127.0.0.1:10767`

### B. Share Windows PC (Alexa speaker + TV) with your Mac over LAN
On the always-on Windows PC:
```bash
HOME_MCP_HOST=0.0.0.0 HOME_MCP_PORT=3847 HOME_MCP_AUTH_TOKEN=choose-a-strong-secret \
  pnpm --filter @granola/home-mcp start:http
```
Then on your **Mac Eevee Desktop** → **MCP Servers → Add Server**:
- **Transport:** `http`
- **URL:** `http://<windows-pc-lan-ip>:3847/mcp`
- **Auth Mode:** `token` → paste `HOME_MCP_AUTH_TOKEN`

### C. Control from iPhone / iMessage (`apps/server` Cloud MCP)
Keep `home-mcp` running in HTTP mode with `HOME_MCP_AUTH_TOKEN` set, and expose it through a Cloudflare Tunnel:
```bash
cloudflared tunnel --url http://127.0.0.1:3847
```
*(Or use a named Cloudflare Tunnel for a permanent hostname like `https://home-mcp.yourdomain.com/mcp`.)*

Add that HTTPS URL (`/mcp`) + Bearer token in Eevee's **Cloud MCP** settings. Now texting Eevee on iMessage ("turn on the TV and open Netflix" / "play Daft Punk on the speaker") hits your home MCP server securely.
