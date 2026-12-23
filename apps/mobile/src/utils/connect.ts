import * as WebBrowser from 'expo-web-browser';
import { api } from '@/api/client';

/** Runs a connection's sign-in in a browser sheet; resolves when the sheet closes, finished or not. */
export async function signInToConnection(connectionId: string): Promise<void> {
  const { url } = await api<{ url: string }>(`/v1/mcp/connections/${encodeURIComponent(connectionId)}/oauth/start`, {
    method: 'POST',
    body: { returnTo: '/v1/mobile/return' },
  });
  await WebBrowser.openAuthSessionAsync(url, 'eevee://connected');
}

/** The service will not register Eevee by itself: the person has to supply their own OAuth client. */
export function needsOAuthClient(message: string): boolean {
  return /dynamic client registration|oauth client id/i.test(message);
}
