import dgram from 'node:dgram';

const MAC_REGEX = /^([0-9a-fA-F]{2}[:-]?){5}[0-9a-fA-F]{2}$/;

/** Parses a MAC address like `AA:BB:CC:DD:EE:FF` into a 6-byte buffer. */
export function parseMacAddress(mac: string): Buffer {
  const cleaned = mac.trim();
  if (!MAC_REGEX.test(cleaned)) {
    throw new Error(`Invalid MAC address "${mac}". Expected format like AA:BB:CC:DD:EE:FF.`);
  }
  const hex = cleaned.replace(/[:-]/g, '');
  return Buffer.from(hex, 'hex');
}

/** Builds a standard 102-byte Wake-on-LAN magic packet (6x 0xFF + 16x MAC). */
export function buildMagicPacket(mac: string): Buffer {
  const macBytes = parseMacAddress(mac);
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export interface WakeOnLanOptions {
  broadcastAddress?: string;
  port?: number;
  count?: number;
  intervalMs?: number;
}

/** Sends Wake-on-LAN magic packet bursts over UDP to wake a sleeping LG TV. */
export async function sendWakeOnLan(mac: string, options: WakeOnLanOptions = {}): Promise<void> {
  const packet = buildMagicPacket(mac);
  const address = options.broadcastAddress || '255.255.255.255';
  const port = options.port ?? 9;
  const count = Math.max(1, options.count ?? 3);
  const intervalMs = options.intervalMs ?? 100;

  const socket = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        socket.setBroadcast(true);
        resolve();
      });
    });

    for (let i = 0; i < count; i += 1) {
      await new Promise<void>((resolve, reject) => {
        socket.send(packet, 0, packet.length, port, address, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
      if (i + 1 < count) {
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    }
  } finally {
    socket.close();
  }
}
