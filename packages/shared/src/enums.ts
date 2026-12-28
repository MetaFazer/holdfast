export const SOURCE_SLUGS = ['stripe', 'shopify', 'github'] as const;
export type SourceSlug = (typeof SOURCE_SLUGS)[number];

export const DESTINATION_HEALTH_STATES = ['healthy', 'degraded', 'outage'] as const;
export type DestinationHealthState = (typeof DESTINATION_HEALTH_STATES)[number];

export const DESTINATION_MOCK_MODES = [
  'none',
  'ok',
  'slow',
  'fail_500',
  'timeout',
  'flaky',
] as const;
export type DestinationMockMode = (typeof DESTINATION_MOCK_MODES)[number];

export const DELIVERY_STATUSES = [
  'pending',
  'in_flight',
  'retrying',
  'delivered',
  'dead_letter',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const OUTAGE_STATUSES = ['open', 'replaying', 'resolved', 'dismissed'] as const;
export type OutageStatus = (typeof OUTAGE_STATUSES)[number];
