import crypto from 'node:crypto';
import type { SourceSlug } from '@holdfast/shared';

export interface SimulatedWebhook {
  sourceSlug: SourceSlug;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
}

const SAMPLE_EMAILS = [
  'riya@copperline.store',
  'aarav.mehta@gmail.com',
  'maya.patel@outlook.com',
  'dev.kapoor@proton.me',
  'elena.ross@icloud.com',
  'sam.kim@hey.com',
];

function pick<T>(items: readonly T[], index: number): T {
  return items[index % items.length]!;
}

export function generateSimulatedWebhook(sourceSlug: SourceSlug, index = 0): SimulatedWebhook {
  const unique = crypto.randomUUID().slice(0, 8);
  const email = pick(SAMPLE_EMAILS, index);
  const orderNum = 10400 + (index % 500);
  const amountCents = 2900 + (index % 12) * 1500;

  if (sourceSlug === 'stripe') {
    const types = ['payment_intent.succeeded', 'charge.succeeded', 'invoice.paid'] as const;
    const eventType = pick(types, index);
    return {
      sourceSlug: 'stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=sim_${unique}`,
      },
      payload: {
        id: `evt_sim_${unique}_${index}`,
        type: eventType,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: `pi_sim_${unique}`,
            amount: amountCents,
            currency: 'usd',
            receipt_email: email,
            metadata: {
              order_ref: `ORD-${orderNum}`,
            },
          },
        },
      },
    };
  }

  if (sourceSlug === 'shopify') {
    const topics = ['orders/create', 'orders/paid', 'orders/fulfilled'] as const;
    const topic = pick(topics, index);
    return {
      sourceSlug: 'shopify',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': topic,
        'x-shopify-webhook-id': `shp_${unique}_${index}`,
      },
      payload: {
        id: Number(`${Date.now()}`.slice(-9)) + index,
        name: `#${orderNum}`,
        email,
        total_price: (amountCents / 100).toFixed(2),
        currency: 'USD',
        financial_status: 'paid',
        customer: {
          email,
        },
      },
    };
  }

  const actions = ['opened', 'synchronize', 'closed'] as const;
  return {
    sourceSlug: 'github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': `gh_${unique}_${index}`,
    },
    payload: {
      action: pick(actions, index),
      repository: {
        full_name: 'copperline/storefront',
      },
      pull_request: {
        number: 200 + (index % 80),
        title: `Update checkout retry handling (${unique})`,
        html_url: `https://github.com/copperline/storefront/pull/${200 + (index % 80)}`,
      },
      sender: {
        login: 'riya',
        email,
      },
    },
  };
}
