import http from 'node:http';
import {
  EEVEE_LOCAL_BRIDGE_PORTS,
  isPrivateLanIpv4,
  type DiscoveredTv,
  type LocalBridgeTvStatus,
} from '@eevee/shared';
import { discoverLgTvs } from './lgtv/discover.js';
import { pairLgTv, syncHomeMcpTvConfig, type PairLgTvInput, type PairLgTvResult } from './lgtv/pair.js';

const MAX_BODY_BYTES = 16 * 1024;

export interface LocalBridgeServerOptions {
  ports?: readonly number[];
  getAllowedOrigins: () => Set<string>;
  getDeviceId: () => string;
  getTvStatus?: () => LocalBridgeTvStatus;
  scanTvs?: () => Promise<DiscoveredTv[]>;
  pairTv?: (input: PairLgTvInput) => Promise<PairLgTvResult>;
  syncTvConfig?: (input: { ip: string; name?: string; mac?: string }) => void;
  controlTv?: (args: Record<string, unknown>) => Promise<{ isError: boolean; result: Record<string, unknown> }>;
  onTvsDiscovered?: (tvs: DiscoveredTv[]) => void;
  onTvPaired?: (result: PairLgTvResult) => void;
  onTvConfigSynced?: (input: { ip: string; name?: string; mac?: string }) => void;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/**
 * Loopback-only HTTP bridge (`127.0.0.1`) that lets the Eevee web dashboard
 * trigger LAN LG webOS TV discovery, pairing, and local `~/.eevee-home` sync
 * via browser Local Network Access permissions.
 */
export class LocalBridgeServer {
  private server: http.Server | undefined;
  private boundPort: number | undefined;
  private scanInFlight: Promise<DiscoveredTv[]> | undefined;

  private readonly ports: readonly number[];
  private readonly scanTvs: () => Promise<DiscoveredTv[]>;
  private readonly pairTv: (input: PairLgTvInput) => Promise<PairLgTvResult>;
  private readonly syncTvConfig: (input: { ip: string; name?: string; mac?: string }) => void;

  constructor(private readonly options: LocalBridgeServerOptions) {
    this.ports = options.ports ?? EEVEE_LOCAL_BRIDGE_PORTS;
    this.scanTvs = options.scanTvs ?? (() => discoverLgTvs({ timeoutMs: 2_200 }));
    this.pairTv = options.pairTv ?? ((input) => pairLgTv(input));
    this.syncTvConfig = options.syncTvConfig ?? ((input) => syncHomeMcpTvConfig(input));
  }

  getPort(): number | undefined {
    return this.boundPort;
  }

  async start(): Promise<number | undefined> {
    if (this.server && this.boundPort !== undefined) {
      return this.boundPort;
    }

    for (const candidatePort of this.ports) {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res);
      });

      const bound = await new Promise<number | undefined>((resolve) => {
        const onError = (): void => {
          try {
            server.close();
          } catch {
            // ignore
          }
          resolve(undefined);
        };
        server.once('error', onError);
        server.listen(candidatePort, '127.0.0.1', () => {
          server.removeListener('error', onError);
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : candidatePort);
        });
      });

      if (bound !== undefined) {
        this.server = server;
        this.boundPort = bound;
        return bound;
      }
    }

    return undefined;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundPort = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin !== undefined) {
      if (!this.options.getAllowedOrigins().has(origin)) {
        writeJson(res, 403, { error: 'forbidden_origin' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      const tv = this.options.getTvStatus ? this.options.getTvStatus() : undefined;
      writeJson(res, 200, {
        ok: true,
        app: 'eevee-desktop',
        deviceId: this.options.getDeviceId(),
        port: this.boundPort ?? null,
        ...(tv ? { tv } : {}),
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/tvs/scan') {
      try {
        if (!this.scanInFlight) {
          this.scanInFlight = this.scanTvs().finally(() => {
            this.scanInFlight = undefined;
          });
        }
        const tvs = await this.scanInFlight;
        try {
          this.options.onTvsDiscovered?.(tvs);
        } catch {
          // Best-effort callback.
        }
        writeJson(res, 200, { tvs, scannedAt: Date.now() });
      } catch (err) {
        writeJson(res, 500, {
          error: 'scan_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/tvs/pair') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, {
          error: 'invalid_body',
          message: err instanceof Error ? err.message : 'Invalid JSON body',
        });
        return;
      }

      const ip = typeof body.ip === 'string' ? body.ip.trim() : '';
      if (!isPrivateLanIpv4(ip)) {
        writeJson(res, 400, {
          error: 'invalid_ip',
          message: 'TV IP address must be a valid private LAN IPv4 address.',
        });
        return;
      }

      const input: PairLgTvInput = {
        ip,
        ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim().slice(0, 80) } : {}),
        ...(typeof body.mac === 'string' && body.mac.trim() ? { mac: body.mac.trim().slice(0, 32) } : {}),
        ...(typeof body.udn === 'string' && body.udn.trim() ? { udn: body.udn.trim().slice(0, 120) } : {}),
      };

      try {
        const result = await this.pairTv(input);
        try {
          this.options.onTvPaired?.(result);
        } catch {
          // Best-effort callback.
        }
        writeJson(res, 200, result);
      } catch (err) {
        writeJson(res, 502, {
          error: 'pair_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/tvs/sync-config') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, {
          error: 'invalid_body',
          message: err instanceof Error ? err.message : 'Invalid JSON body',
        });
        return;
      }

      const ip = typeof body.ip === 'string' ? body.ip.trim() : '';
      if (!isPrivateLanIpv4(ip)) {
        writeJson(res, 400, {
          error: 'invalid_ip',
          message: 'TV IP address must be a valid private LAN IPv4 address.',
        });
        return;
      }

      const syncInput = {
        ip,
        ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim().slice(0, 80) } : {}),
        ...(typeof body.mac === 'string' && body.mac.trim() ? { mac: body.mac.trim().slice(0, 32) } : {}),
      };
      try {
        this.syncTvConfig(syncInput);
        try {
          this.options.onTvConfigSynced?.(syncInput);
        } catch {
          // Best-effort callback.
        }
        writeJson(res, 200, { ok: true });
      } catch (err) {
        writeJson(res, 500, {
          error: 'sync_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/tvs/control') {
      if (!this.options.controlTv) {
        writeJson(res, 501, {
          error: 'not_supported',
          message: 'TV control is not enabled on this desktop bridge.',
        });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, {
          error: 'invalid_body',
          message: err instanceof Error ? err.message : 'Invalid JSON body',
        });
        return;
      }

      const action = typeof body.action === 'string' ? body.action.trim() : '';
      if (!action) {
        writeJson(res, 400, {
          error: 'invalid_action',
          message: 'TV control action is required.',
        });
        return;
      }

      try {
        const outcome = await this.options.controlTv(body);
        writeJson(res, outcome.isError ? 502 : 200, {
          ok: !outcome.isError,
          ...outcome.result,
        });
      } catch (err) {
        writeJson(res, 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    writeJson(res, 404, { error: 'not_found' });
  }
}
