import type { ToolOutcome, ToolRegistration } from '../router.js';

/**
 * find_places: read-only place lookup. NON_BLOCKING, safe mid-conversation.
 *
 * TODO(credentials): set GOOGLE_PLACES_API_KEY. Without it the tool returns
 * `places_not_configured` and the assistant says it cannot look places up yet.
 * TODO(verify): confirm the Places API (New) text-search request and response
 * shape against the current Google documentation.
 */

const PLACES_ENDPOINT = 'https://places.googleapis.com/v1/places:searchText';

export function createFindPlacesTool(): ToolRegistration {
  return {
    definition: {
      name: 'find_places',
      description: 'Find places matching a query near a location. Read-only.',
      effect: 'NON_BLOCKING',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'e.g. "late night ramen"' },
          near: { type: 'string', description: 'Neighborhood, address or city. Optional.' },
          openNow: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 10 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    execute: async (invocation, ctx): Promise<ToolOutcome> => {
      const apiKey = ctx.config.tools.placesApiKey;
      if (apiKey === undefined) {
        return {
          error: {
            code: 'places_not_configured',
            message:
              'GOOGLE_PLACES_API_KEY is not set, so place lookups are disabled. ' +
              'Add it to .env to enable find_places.',
          },
        };
      }

      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      const query = raw.query;
      if (typeof query !== 'string' || query.trim() === '') {
        return { error: { code: 'invalid_input', message: 'query is required' } };
      }
      const textQuery = raw.near === undefined || typeof raw.near !== 'string' ? query : `${query} near ${raw.near}`;

      const response = await fetch(PLACES_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
          'x-goog-fieldmask':
            'places.displayName,places.formattedAddress,places.currentOpeningHours.openNow,places.rating,places.priceLevel,places.id',
        },
        body: JSON.stringify({
          textQuery,
          maxResultCount: typeof raw.limit === 'number' ? raw.limit : 5,
          ...(raw.openNow === true ? { openNow: true } : {}),
          regionCode: ctx.config.tools.placesRegion,
        }),
      });

      if (!response.ok) {
        return {
          error: {
            code: 'places_request_failed',
            message: `Places API returned ${response.status}: ${(await response.text()).slice(0, 300)}`,
          },
          urgency: 'urgent',
        };
      }

      const payload = (await response.json()) as { places?: unknown[] };
      return { output: { places: payload.places ?? [] } };
    },
  };
}
