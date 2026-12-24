const VERSION = Buffer.from('RFB 003.008\n');
const SECURITY_NONE = 1;
/** Version (12 bytes), security choice (1) and ClientInit (1): what a viewer answers during the greeting. */
const VIEWER_GREETING_BYTES = VERSION.length + 2;

export interface RfbGreeting {
  /** Takes what the VNC server sent and returns what to pass to the viewer. Null when the server refuses. */
  fromServer(chunk: Buffer): Buffer | null;
  /** Takes what the viewer sent and returns what to pass to the VNC server. */
  fromViewer(chunk: Buffer): Buffer;
}

/**
 * Greets the VNC server on the viewer's behalf. RFB's opening is three questions and answers, each a full trip
 * between the viewer and this machine. Done here, the viewer gets every question at once, already settled, and its
 * answers are dropped when they arrive.
 */
export function createRfbGreeting(reply: (data: Buffer) => void): RfbGreeting {
  let step: 'version' | 'security' | 'result' | 'done' = 'version';
  let buffered: Buffer = Buffer.alloc(0);
  let toDrop = VIEWER_GREETING_BYTES;

  return {
    fromServer(chunk) {
      if (step === 'done') return chunk;
      buffered = Buffer.concat([buffered, chunk]);
      if (step === 'version' && buffered.length >= VERSION.length) {
        if (!buffered.subarray(0, VERSION.length).equals(VERSION)) return null;
        buffered = buffered.subarray(VERSION.length);
        reply(VERSION);
        step = 'security';
      }
      if (step === 'security' && buffered.length > 0 && buffered.length >= 1 + buffered[0]!) {
        const count = buffered[0]!;
        if (!buffered.subarray(1, 1 + count).includes(SECURITY_NONE)) return null;
        buffered = buffered.subarray(1 + count);
        reply(Buffer.from([SECURITY_NONE]));
        step = 'result';
      }
      if (step === 'result' && buffered.length >= 4) {
        if (buffered.readUInt32BE(0) !== 0) return null;
        const rest = buffered.subarray(4);
        reply(Buffer.from([1])); // Shared: other viewers stay connected.
        step = 'done';
        return Buffer.concat([VERSION, Buffer.from([1, SECURITY_NONE, 0, 0, 0, 0]), rest]);
      }
      return Buffer.alloc(0);
    },
    fromViewer(chunk) {
      const dropped = Math.min(toDrop, chunk.length);
      toDrop -= dropped;
      return chunk.subarray(dropped);
    },
  };
}
