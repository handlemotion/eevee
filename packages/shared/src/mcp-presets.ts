/**
 * Built-in recommended remote MCP servers and inline MCP connection request types
 * shared between Eevee server tools, Settings -> Connections, and inline chat cards.
 */

export type McpAuthMode = 'auto' | 'oauth' | 'token' | 'none';

export type RecommendedMcpCategory = 'productivity' | 'developer' | 'product';

export interface RecommendedMcp {
  id: string;
  category: RecommendedMcpCategory;
  name: string;
  url: string;
  faviconUrl: string;
  description: string;
  authMode: McpAuthMode;
  requiresOAuthClient?: boolean;
}

export const RECOMMENDED_MCP_SECTIONS: ReadonlyArray<{ id: RecommendedMcpCategory; title: string }> = [
  { id: 'productivity', title: 'Productivity' },
  { id: 'developer', title: 'Developer' },
  { id: 'product', title: 'Design & Payments' },
];

export const RECOMMENDED_MCPS: readonly RecommendedMcp[] = [
  // Productivity
  {
    id: 'gmail',
    category: 'productivity',
    name: 'Gmail',
    url: 'https://gmailmcp.googleapis.com/mcp/v1',
    faviconUrl: 'https://mail.google.com',
    description: 'Search, read, and send email',
    authMode: 'oauth',
    requiresOAuthClient: true,
  },
  {
    id: 'google-calendar',
    category: 'productivity',
    name: 'Google Calendar',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    faviconUrl: 'https://calendar.google.com',
    description: 'Check schedule and manage events',
    authMode: 'oauth',
    requiresOAuthClient: true,
  },
  {
    id: 'google-drive',
    category: 'productivity',
    name: 'Google Drive',
    url: 'https://drivemcp.googleapis.com/mcp/v1',
    faviconUrl: 'https://drive.google.com',
    description: 'Search and read Drive files',
    authMode: 'oauth',
    requiresOAuthClient: true,
  },
  {
    id: 'linear',
    category: 'productivity',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp',
    faviconUrl: 'https://linear.app',
    description: 'Issues, projects, and cycles',
    authMode: 'auto',
  },
  {
    id: 'notion',
    category: 'productivity',
    name: 'Notion',
    url: 'https://mcp.notion.com/mcp',
    faviconUrl: 'https://notion.so',
    description: 'Pages, docs, and databases',
    authMode: 'auto',
  },
  // Developer
  {
    id: 'vercel',
    category: 'developer',
    name: 'Vercel',
    url: 'https://mcp.vercel.com',
    faviconUrl: 'https://vercel.com',
    description: 'Deployments, logs, and projects',
    authMode: 'auto',
  },
  {
    id: 'cloudflare',
    category: 'developer',
    name: 'Cloudflare',
    url: 'https://mcp.cloudflare.com/mcp',
    faviconUrl: 'https://cloudflare.com',
    description: 'Workers, D1, KV, R2, and DNS',
    authMode: 'auto',
  },
  {
    id: 'github',
    category: 'developer',
    name: 'GitHub',
    url: 'https://api.githubcopilot.com/mcp/',
    faviconUrl: 'https://github.com',
    description: 'Repositories, issues, and pull requests',
    authMode: 'auto',
  },
  {
    id: 'supabase',
    category: 'developer',
    name: 'Supabase',
    url: 'https://mcp.supabase.com/mcp',
    faviconUrl: 'https://supabase.com',
    description: 'Postgres, auth, and edge functions',
    authMode: 'auto',
  },
  {
    id: 'sentry',
    category: 'developer',
    name: 'Sentry',
    url: 'https://mcp.sentry.dev/mcp',
    faviconUrl: 'https://sentry.io',
    description: 'Errors, issues, and traces',
    authMode: 'auto',
  },
  // Design & Payments
  {
    id: 'figma',
    category: 'product',
    name: 'Figma',
    url: 'https://mcp.figma.com/mcp',
    faviconUrl: 'https://figma.com',
    description: 'Files, frames, and design tokens',
    authMode: 'auto',
  },
  {
    id: 'stripe',
    category: 'product',
    name: 'Stripe',
    url: 'https://mcp.stripe.com',
    faviconUrl: 'https://stripe.com',
    description: 'Customers, invoices, and payments',
    authMode: 'auto',
  },
];

export function normalizeMcpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const match = /^(https?):\/\/([^/?#]+)([^?#]*)/i.exec(trimmed);
  if (!match) {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
  const protocol = match[1]!.toLowerCase();
  const host = match[2]!.toLowerCase();
  const pathname = (match[3] ?? '').replace(/\/+$/, '');
  return `${protocol}://${host}${pathname}`;
}

export function findRecommendedMcp(query: {
  presetId?: string;
  url?: string;
  name?: string;
}): RecommendedMcp | undefined {
  if (query.presetId?.trim()) {
    const target = query.presetId.trim().toLowerCase().replace(/[\s_]+/g, '-');
    const byId = RECOMMENDED_MCPS.find(
      (p) => p.id === target || p.name.toLowerCase().replace(/\s+/g, '-') === target,
    );
    if (byId) return byId;
  }
  if (query.url?.trim()) {
    const norm = normalizeMcpUrl(query.url);
    const byUrl = RECOMMENDED_MCPS.find((p) => normalizeMcpUrl(p.url) === norm);
    if (byUrl) return byUrl;
  }
  if (query.name?.trim()) {
    const target = query.name.trim().toLowerCase();
    const byName = RECOMMENDED_MCPS.find((p) => p.name.toLowerCase() === target || p.id === target);
    if (byName) return byName;
  }
  return undefined;
}

/** Inline chat card payload asking the user to connect or sign in to a remote MCP server. */
export interface McpConnectRequestView {
  id: string;
  presetId?: string;
  connectionId?: string;
  name: string;
  url: string;
  description?: string;
  faviconUrl?: string;
  authMode: McpAuthMode;
  authHeaderName?: string;
  oauthClientId?: string;
  oauthScopes?: string;
  requiresOAuthClient?: boolean;
  createdAt: number;
}
