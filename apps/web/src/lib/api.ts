import type {
  DestinationDTO,
  DestinationMockMode,
  EventDeliverySummaryDTO,
  EventListItemDTO,
  EventStatusCountsDTO,
  IngestResponseDTO,
  OutageDTO,
  OverviewDTO,
  SourceSlug,
} from '@holdfast/shared';

export const ENGINE_URL = (
  process.env.NEXT_PUBLIC_API_URL ??
  process.env.NEXT_PUBLIC_ENGINE_URL ??
  'http://localhost:4000'
).replace(/\/+$/, '');

export interface EventsResponse {
  events: EventListItemDTO[];
  counts: EventStatusCountsDTO;
  limit: number;
  offset: number;
}

export interface EventDetailResponse {
  event: EventListItemDTO;
  deliveries: EventDeliverySummaryDTO[];
}

export type EventStatusFilter = 'all' | 'needs_attention' | 'retrying' | 'delivered';

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${ENGINE_URL}${path}`, {
    ...init,
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // ignore non-JSON errors
    }
    throw new Error(message);
  }

  return (await res.json()) as T;
}

export function fetchOverview(): Promise<OverviewDTO> {
  return requestJson<OverviewDTO>('/api/overview');
}

export function fetchEvents(params: {
  q?: string;
  source?: string;
  status?: EventStatusFilter;
  limit?: number;
}): Promise<EventsResponse> {
  const sp = new URLSearchParams();
  if (params.q?.trim()) sp.set('q', params.q.trim());
  if (params.source && params.source !== 'all') sp.set('source', params.source);
  if (params.status && params.status !== 'all') sp.set('status', params.status);
  if (params.limit) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  return requestJson<EventsResponse>(`/api/events${qs ? `?${qs}` : ''}`);
}

export function fetchEventDetail(id: string): Promise<EventDetailResponse> {
  return requestJson<EventDetailResponse>(`/api/events/${id}`);
}

export interface DestinationFormPayload {
  slug?: string;
  name: string;
  target_url: string;
  timeout_ms: number;
  max_concurrency: number;
  mock_mode: DestinationMockMode;
  enabled?: boolean;
  subscribed_source_slugs: string[];
}

export function fetchDestinations(): Promise<{ destinations: DestinationDTO[] }> {
  return requestJson<{ destinations: DestinationDTO[] }>('/api/destinations');
}

export function createDestination(
  payload: DestinationFormPayload & { slug: string },
): Promise<{ destination: DestinationDTO }> {
  return requestJson<{ destination: DestinationDTO }>('/api/destinations', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateDestination(
  id: string,
  payload: Partial<DestinationFormPayload>,
): Promise<{ destination: DestinationDTO }> {
  return requestJson<{ destination: DestinationDTO }>(`/api/destinations/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export function updateDestinationMockMode(
  id: string,
  mockMode: DestinationMockMode,
): Promise<{ destination: DestinationDTO }> {
  return requestJson<{ destination: DestinationDTO }>(`/api/destinations/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ mock_mode: mockMode }),
  });
}

export function replayOutage(
  outageId: string,
  rateRps: number,
): Promise<{
  outage_id: string;
  scheduled_count: number;
  rate_rps: number;
  estimated_duration_seconds: number;
}> {
  return requestJson(`/api/outages/${outageId}/replay`, {
    method: 'POST',
    body: JSON.stringify({ rate_rps: rateRps }),
  });
}

export function dismissOutage(
  outageId: string,
): Promise<{ id: string; status: 'dismissed' }> {
  return requestJson(`/api/outages/${outageId}/dismiss`, {
    method: 'POST',
  });
}

export function replaySingleDelivery(
  deliveryId: string,
): Promise<{ delivery_id: string; status: 'pending'; max_attempts: number }> {
  return requestJson(`/api/deliveries/${deliveryId}/replay`, {
    method: 'POST',
  });
}

export function replayDeliveriesBulk(
  ids: string[],
  rateRps: number,
): Promise<{ scheduled_count: number; rate_rps: number }> {
  return requestJson('/api/deliveries/replay', {
    method: 'POST',
    body: JSON.stringify({ ids, rate_rps: rateRps }),
  });
}

export function simulateSingle(source: SourceSlug): Promise<IngestResponseDTO> {
  return requestJson<IngestResponseDTO>('/api/simulate/single', {
    method: 'POST',
    body: JSON.stringify({ source }),
  });
}

export function simulateBurst(
  source: SourceSlug = 'stripe',
  count = 100,
): Promise<{
  accepted: true;
  source: SourceSlug;
  events_accepted: number;
  deliveries_created: number;
}> {
  return requestJson('/api/simulate/burst', {
    method: 'POST',
    body: JSON.stringify({ source, count }),
  });
}

export function getActiveOutages(outages: OutageDTO[]): OutageDTO[] {
  return outages.filter((o) => o.status === 'open' || o.status === 'replaying');
}
