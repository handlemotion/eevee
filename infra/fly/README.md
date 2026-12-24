# Eevee Scale-to-Zero Fly.io Machine

1 persistent x86_64 Firecracker microVM (`shared-cpu-2x`, 4 GB RAM, `dfw`) running **Claude Code + `cua-driver` MCP + Google Chrome + `TigerVNC :99`** on a 10 GB persistent `/data` volume:

- **Stopped (idle):** \$0/sec compute (~\$1.50/mo for the 10 GB volume)
- **Active:** ~\$0.035/hr billed per second only while tasks run
- **Auto-wake:** `TaskCoordinator` calls Fly's Machines API (`POST /v1/apps/:app/machines/:id/start`) whenever a cloud task is queued or resumed
- **Auto-sleep:** After 10 minutes (`EEVEE_IDLE_SHUTDOWN_SECONDS=600`) with no active tasks, `@eevee/vps-worker` exits 0 and Fly stops the machine

## Deploying

```bash
fly auth login
fly apps create eevee-worker
fly secrets set -a eevee-worker EEVEE_TOKEN="<token from Eevee Settings -> Cloud Worker (VPS)>"
fly deploy -c infra/fly/fly.toml --dockerfile infra/fly/Dockerfile .
```

## Wiring Auto-Wake in Eevee

Grab your Machine ID (`fly machine list -a eevee-worker`) and a deploy/app token (`fly tokens create deploy -a eevee-worker`), then save them in Eevee Settings (or Cloudflare Worker secrets):

- `FLY_API_TOKEN`
- `FLY_APP_NAME` (`eevee-worker`)
- `FLY_MACHINE_ID`

## Viewing Chrome / Logging into Sites (Optional)

```bash
fly machine start <machine-id> -a eevee-worker
fly proxy 6080:6080 -a eevee-worker
```

Open `http://127.0.0.1:6080/vnc.html` in your browser. Any Chrome profile cookies and `claude login` state persist on `/data`.
