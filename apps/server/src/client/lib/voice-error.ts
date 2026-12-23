/**
 * Desktop call failures arrive wrapped by Electron IPC and the backend client
 * (`Error invoking remote method '…': Error: Backend /v1/… failed (500): <reason>`).
 * Returns only the reason, which is the part worth showing.
 */
export function voiceErrorReason(message: string): string {
  const reason = message
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^(?:\w*Error:\s*)+/, '')
    .replace(/^Backend \S+ failed \(\d+\):\s*/, '')
    .trim();
  return reason || message;
}
