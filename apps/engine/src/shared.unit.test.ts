import {
  BACKOFF_DELAYS_MS,
  computeRetryDelayMs,
  getAttemptPositionInCycle,
} from '@holdfast/shared';
import { describe, expect, it } from 'vitest';
import { resolveSslConfig } from './db/pool.js';
import { extractTriageFields } from './ingest/extract.js';

describe('retry backoff cycle math', () => {
  const noJitter = () => 0.5; // factor = 1.0

  it('follows 3s -> 8s -> 20s -> 45s -> dead_letter on initial cycle', () => {
    expect(computeRetryDelayMs(1, 5, { random: noJitter })).toBe(3_000);
    expect(computeRetryDelayMs(2, 5, { random: noJitter })).toBe(8_000);
    expect(computeRetryDelayMs(3, 5, { random: noJitter })).toBe(20_000);
    expect(computeRetryDelayMs(4, 5, { random: noJitter })).toBe(45_000);
    expect(computeRetryDelayMs(5, 5, { random: noJitter })).toBeNull();
  });

  it('keeps the exact same 3s -> 8s -> 20s -> 45s schedule after replay bumps max_attempts', () => {
    // After dead_letter at attempt 5, replay sets max_attempts = 10
    expect(getAttemptPositionInCycle(6, 10)).toBe(1);
    expect(computeRetryDelayMs(6, 10, { random: noJitter })).toBe(3_000);
    expect(computeRetryDelayMs(7, 10, { random: noJitter })).toBe(8_000);
    expect(computeRetryDelayMs(8, 10, { random: noJitter })).toBe(20_000);
    expect(computeRetryDelayMs(9, 10, { random: noJitter })).toBe(45_000);
    expect(computeRetryDelayMs(10, 10, { random: noJitter })).toBeNull();
  });

  it('handles mid-cycle replay (e.g. replayed after attempt 2 -> max_attempts = 7)', () => {
    expect(computeRetryDelayMs(3, 7, { random: noJitter })).toBe(3_000);
    expect(computeRetryDelayMs(4, 7, { random: noJitter })).toBe(8_000);
    expect(computeRetryDelayMs(5, 7, { random: noJitter })).toBe(20_000);
    expect(computeRetryDelayMs(6, 7, { random: noJitter })).toBe(45_000);
    expect(computeRetryDelayMs(7, 7, { random: noJitter })).toBeNull();
  });

  it('applies bounded +-20% jitter', () => {
    expect(computeRetryDelayMs(1, 5, { random: () => 0 })).toBe(
      Math.round(BACKOFF_DELAYS_MS[0] * 0.8),
    );
    expect(computeRetryDelayMs(1, 5, { random: () => 1 })).toBe(
      Math.round(BACKOFF_DELAYS_MS[0] * 1.2),
    );
  });

  it('honors Retry-After capped at 60s', () => {
    expect(computeRetryDelayMs(1, 5, { random: noJitter, retryAfterMs: 12_000 })).toBe(12_000);
    expect(computeRetryDelayMs(1, 5, { random: noJitter, retryAfterMs: 180_000 })).toBe(60_000);
  });
});

describe('triage field extraction & search_text', () => {
  it('extracts Stripe fields and builds lowercase search_text', () => {
    const fields = extractTriageFields(
      'stripe',
      { 'stripe-signature': 't=123,v1=abc' },
      {
        id: 'evt_123',
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_999',
            amount: 14900,
            currency: 'usd',
            receipt_email: 'Riya@Copperline.Store',
            metadata: { order_ref: 'ORD-10421' },
          },
        },
      },
    );

    expect(fields.external_id).toBe('evt_123');
    expect(fields.event_type).toBe('payment_intent.succeeded');
    expect(fields.customer_email).toBe('Riya@Copperline.Store');
    expect(fields.order_ref).toBe('ORD-10421');
    expect(fields.amount_cents).toBe(14900);
    expect(fields.currency).toBe('USD');
    expect(fields.search_text).toContain('riya@copperline.store');
    expect(fields.search_text).toContain('ord-10421');
    expect(fields.search_text).toContain('evt_123');
  });

  it('extracts Shopify fields from headers and decimal total_price', () => {
    const fields = extractTriageFields(
      'shopify',
      {
        'x-shopify-topic': 'orders/paid',
        'x-shopify-webhook-id': 'shp_abc',
      },
      {
        name: '#1088',
        total_price: '79.50',
        currency: 'eur',
        customer: { email: 'buyer@example.com' },
      },
    );

    expect(fields.external_id).toBe('shp_abc');
    expect(fields.event_type).toBe('orders/paid');
    expect(fields.order_ref).toBe('#1088');
    expect(fields.amount_cents).toBe(7950);
    expect(fields.currency).toBe('EUR');
    expect(fields.customer_email).toBe('buyer@example.com');
  });

  it('extracts GitHub pull request fields', () => {
    const fields = extractTriageFields(
      'github',
      {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'gh_42',
      },
      {
        action: 'opened',
        repository: { full_name: 'copperline/storefront' },
        pull_request: {
          number: 214,
          html_url: 'https://github.com/copperline/storefront/pull/214',
        },
        sender: { email: 'dev@copperline.store' },
      },
    );

    expect(fields.external_id).toBe('gh_42');
    expect(fields.event_type).toBe('github.pull_request.opened');
    expect(fields.customer_email).toBe('dev@copperline.store');
    expect(fields.order_ref).toBe('https://github.com/copperline/storefront/pull/214');
    expect(fields.amount_cents).toBeNull();
  });
});

describe('resolveSslConfig', () => {
  it('keeps local Docker and private internal URLs non-SSL', () => {
    expect(resolveSslConfig('postgresql://holdfast:holdfast@localhost:5433/holdfast', {})).toBe(false);
    expect(resolveSslConfig('postgresql://holdfast:holdfast@127.0.0.1:5432/holdfast', {})).toBe(false);
    expect(resolveSslConfig('postgresql://holdfast:holdfast@postgres:5432/holdfast', {})).toBe(false);
    expect(resolveSslConfig('postgresql://u:p@postgres.railway.internal:5432/railway', {})).toBe(false);
  });

  it('enables SSL automatically for hosted remote databases and honors PGSSL / sslmode', () => {
    expect(resolveSslConfig('postgresql://u:p@db.neon.tech:5432/neondb', {})).toEqual({
      rejectUnauthorized: false,
    });
    expect(resolveSslConfig('postgresql://u:p@localhost:5433/holdfast', { PGSSL: 'true' })).toEqual({
      rejectUnauthorized: false,
    });
    expect(
      resolveSslConfig('postgresql://u:p@db.neon.tech:5432/neondb', { PGSSL: 'false' }),
    ).toBe(false);
    expect(
      resolveSslConfig('postgresql://u:p@db.neon.tech:5432/neondb?sslmode=disable', {}),
    ).toBe(false);
    expect(
      resolveSslConfig('postgresql://u:p@localhost:5433/holdfast?sslmode=verify-full', {}),
    ).toEqual({ rejectUnauthorized: true });
  });
});
