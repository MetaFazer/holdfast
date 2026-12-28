import type {
  DeliveryStatus,
  DestinationHealthState,
  DestinationMockMode,
  OutageStatus,
} from './enums.js';

export interface SourceDTO {
  id: string;
  slug: string;
  display_name: string;
  enabled: boolean;
  created_at: string;
}

export interface DestinationDTO {
  id: string;
  slug: string;
  name: string;
  target_url: string;
  timeout_ms: number;
  max_concurrency: number;
  health_state: DestinationHealthState;
  consecutive_failures: number;
  mock_mode: DestinationMockMode;
  enabled: boolean;
  subscribed_source_slugs: string[];
  in_flight_count?: number;
  pending_count?: number;
  retrying_count?: number;
  dead_letter_count?: number;
  delivered_count?: number;
  created_at: string;
  updated_at: string;
}

export interface EventDTO {
  id: string;
  source_id: string;
  source_slug: string;
  external_id: string | null;
  raw_headers: Record<string, string>;
  payload: Record<string, unknown>;
  event_type: string;
  customer_email: string | null;
  order_ref: string | null;
  amount_cents: number | null;
  currency: string | null;
  received_at: string;
}

export interface DeliveryAttemptDTO {
  id: string;
  delivery_id: string;
  attempt_number: number;
  started_at: string;
  duration_ms: number | null;
  http_status: number | null;
  response_body_snippet: string | null;
  error_message: string | null;
}

export interface DeliveryDTO {
  id: string;
  event_id: string;
  destination_id: string;
  destination_slug?: string;
  destination_name?: string;
  source_slug?: string;
  event_type?: string;
  customer_email?: string | null;
  order_ref?: string | null;
  amount_cents?: number | null;
  currency?: string | null;
  status: DeliveryStatus;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string;
  locked_until: string | null;
  locked_by: string | null;
  outage_id: string | null;
  last_http_status: number | null;
  last_error_message: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export type EventOverallStatus = 'needs_attention' | 'retrying' | 'pending' | 'in_flight' | 'delivered';

export interface EventDeliverySummaryDTO {
  id: string;
  event_id: string;
  destination_id: string;
  destination_slug: string;
  destination_name: string;
  status: DeliveryStatus;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: string;
  last_http_status: number | null;
  last_error_message: string | null;
  outage_id: string | null;
  delivered_at: string | null;
  updated_at: string;
  attempts?: DeliveryAttemptDTO[];
}

export interface EventListItemDTO extends EventDTO {
  overall_status: EventOverallStatus;
  deliveries: EventDeliverySummaryDTO[];
}

export interface EventStatusCountsDTO {
  all: number;
  needs_attention: number;
  retrying: number;
  delivered: number;
}

export interface OutageDTO {
  id: string;
  destination_id: string;
  destination_slug?: string;
  destination_name?: string;
  destination_health_state?: DestinationHealthState;
  status: OutageStatus;
  started_at: string;
  destination_recovered_at: string | null;
  resolved_at: string | null;
  last_error_summary: string | null;
  replay_rate_rps: number | null;
  replay_started_at: string | null;
  replay_completed_at: string | null;
  total_deliveries?: number;
  delivered_deliveries?: number;
  dead_letter_deliveries?: number;
  pending_deliveries?: number;
  retrying_deliveries?: number;
  in_flight_deliveries?: number;
  affected_customers_count?: number;
  affected_amount_cents?: number;
  affected_currency?: string | null;
  affected_sources?: string[];
}

export interface OverviewDTO {
  delivery_counts: Record<DeliveryStatus, number>;
  active_outages_count: number;
  destinations: DestinationDTO[];
  recent_outages: OutageDTO[];
}

export interface IngestResponseDTO {
  accepted: true;
  deduplicated: boolean;
  event_id: string;
  deliveries_created: number;
}
