import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

export interface MinimalWsOptions {
  url: string;
  timeoutMs?: number;
  rejectUnauthorized?: boolean;
}

/**
 * Zero-dependency RFC 6455 WebSocket client over `node:net` / `node:tls`.
 * Supports LG webOS self-signed TLS certificates on port 3001 (`wss://`)
 * as well as legacy plaintext `ws://` on port 3000.
 */
export class MinimalWebSocket extends EventEmitter {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private closed = false;
  private fragmentedOpcode = 0;
  private fragmentedChunks: Buffer[] = [];

  constructor(private readonly options: MinimalWsOptions) {
    super();
  }

  async connect(): Promise<void> {
    const parsed = new URL(this.options.url);
    const isSecure = parsed.protocol === 'wss:';
    const host = parsed.hostname;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : isSecure ? 443 : 80;
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const timeoutMs = this.options.timeoutMs ?? 6_000;
    const key = randomBytes(16).toString('base64');

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.close();
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new Error(`WebSocket connection to ${this.options.url} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onConnect = (): void => {
        const request = [
          `GET ${path} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n');
        socket.write(request);
      };

      const socket = isSecure
        ? tls.connect(
            {
              host,
              port,
              rejectUnauthorized: this.options.rejectUnauthorized ?? false,
              servername: net.isIP(host) ? undefined : host,
            },
            onConnect,
          )
        : net.connect({ host, port }, onConnect);

      this.socket = socket;

      socket.on('error', (err) => {
        if (!settled) {
          fail(err instanceof Error ? err : new Error(String(err)));
        } else if (!this.closed) {
          this.emit('error', err);
        }
      });

      socket.on('close', () => {
        if (!settled) {
          fail(new Error('WebSocket closed before handshake completed'));
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.emit('close');
        }
      });

      socket.on('data', (chunk: Buffer) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.handshakeDone) {
          const headerEnd = this.buffer.indexOf('\r\n\r\n');
          if (headerEnd === -1) return;
          const headerText = this.buffer.subarray(0, headerEnd).toString('utf8');
          this.buffer = this.buffer.subarray(headerEnd + 4);
          const statusLine = headerText.split('\r\n')[0] ?? '';
          if (!statusLine.includes('101')) {
            fail(new Error(`WebSocket upgrade failed: ${statusLine}`));
            return;
          }
          this.handshakeDone = true;
          settled = true;
          clearTimeout(timer);
          resolve();
        }
        this.drainFrames();
      });
    });
  }

  sendText(text: string): void {
    if (!this.socket || this.closed) {
      throw new Error('WebSocket is not open');
    }
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.socket && !this.socket.destroyed && this.handshakeDone) {
        this.sendFrame(0x8, Buffer.alloc(0));
      }
    } catch {
      // Best-effort close frame.
    }
    this.socket?.destroy();
    this.socket = null;
    this.emit('close');
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (!this.socket || this.socket.destroyed) return;
    const len = payload.length;
    const mask = randomBytes(4);
    let header: Buffer;

    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }

    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      masked[i] = payload[i]! ^ mask[i % 4]!;
    }

    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private drainFrames(): void {
    while (this.buffer.length >= 2) {
      const byte1 = this.buffer[0]!;
      const byte2 = this.buffer[1]!;
      const fin = (byte1 & 0x80) !== 0;
      const opcode = byte1 & 0x0f;
      const masked = (byte2 & 0x80) !== 0;
      let payloadLen = byte2 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < offset + 2) return;
        payloadLen = this.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this.buffer.length < offset + 8) return;
        const bigLen = this.buffer.readBigUInt64BE(offset);
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey: Buffer | null = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ maskKey[i % 4]!;
        }
      }

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        this.sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }

      if (opcode === 0x0) {
        this.fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragmentedChunks);
          const resolvedOpcode = this.fragmentedOpcode;
          this.fragmentedChunks = [];
          this.fragmentedOpcode = 0;
          if (resolvedOpcode === 0x1) {
            this.emit('message', full.toString('utf8'));
          }
        }
      } else if (!fin) {
        this.fragmentedOpcode = opcode;
        this.fragmentedChunks = [payload];
      } else if (opcode === 0x1) {
        this.emit('message', payload.toString('utf8'));
      }
    }
  }
}
