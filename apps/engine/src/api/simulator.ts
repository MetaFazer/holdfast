import crypto from 'node:crypto';
import type { SourceSlug } from '@holdfast/shared';

export interface SimulatedWebhook {
  sourceSlug: SourceSlug;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
}

const SAMPLE_CUSTOMERS = [
  { name: 'Riya Sharma', email: 'riya@copperline.store', city: 'Bengaluru', country: 'IN' },
  { name: 'Aarav Mehta', email: 'aarav.mehta@gmail.com', city: 'Mumbai', country: 'IN' },
  { name: 'Maya Patel', email: 'maya.patel@outlook.com', city: 'Austin', country: 'US' },
  { name: 'Julia Chen', email: 'julia.chen@fastmail.com', city: 'Seattle', country: 'US' },
  { name: 'Dev Kapoor', email: 'dev.kapoor@proton.me', city: 'London', country: 'GB' },
  { name: 'Elena Ross', email: 'elena.ross@icloud.com', city: 'Toronto', country: 'CA' },
  { name: 'Sam Kim', email: 'sam.kim@hey.com', city: 'San Francisco', country: 'US' },
  { name: 'Nadia Ali', email: 'nadia.ali@vortex.io', city: 'New York', country: 'US' },
  { name: 'Marcus Reed', email: 'm.reed@domain.com', city: 'Chicago', country: 'US' },
  { name: 'Priya Nair', email: 'priya@studioleaf.co', city: 'Kochi', country: 'IN' },
  { name: 'Tomas Lind', email: 'tomas.lind@nordic.dev', city: 'Stockholm', country: 'SE' },
  { name: 'Kira Sato', email: 'kira.sato@zenmail.jp', city: 'Tokyo', country: 'JP' },
] as const;

const CATALOG_ITEMS = [
  { sku: 'CL-MUG-01', title: 'Copperline Ceramic Mug', unit_cents: 2400 },
  { sku: 'CL-KTL-04', title: 'Gooseneck Pour Kettle', unit_cents: 8900 },
  { sku: 'CL-GRD-02', title: 'Burr Hand Grinder', unit_cents: 12900 },
  { sku: 'CL-FLT-10', title: 'Paper Filters (100 pack)', unit_cents: 1450 },
  { sku: 'CL-BNS-07', title: 'Single Origin Beans 500g', unit_cents: 3200 },
  { sku: 'CL-SCL-03', title: 'Precision Brew Scale', unit_cents: 6450 },
] as const;

const REALISTIC_AMOUNTS_CENTS = [
  1850, 2900, 4299, 6850, 8900, 12450, 14900, 19900, 24500, 32000, 41200, 68400, 124000,
] as const;

let sequenceCounter = Math.floor(Date.now() / 1000) % 900;

export function nextSimulatorIndex(): number {
  sequenceCounter += 1;
  return sequenceCounter;
}

function pick<T>(items: readonly T[], index: number): T {
  return items[Math.abs(index) % items.length]!;
}

function buildLineItems(seed: number): Array<{
  sku: string;
  title: string;
  quantity: number;
  unit_amount_cents: number;
  line_total_cents: number;
}> {
  const count = 2 + (seed % 3);
  return Array.from({ length: count }, (_, idx) => {
    const item = pick(CATALOG_ITEMS, seed + idx * 2);
    const quantity = 1 + ((seed + idx) % 2);
    return {
      sku: item.sku,
      title: item.title,
      quantity,
      unit_amount_cents: item.unit_cents,
      line_total_cents: item.unit_cents * quantity,
    };
  });
}

export function generateSimulatedWebhook(sourceSlug: SourceSlug, index?: number): SimulatedWebhook {
  const seq = index ?? nextSimulatorIndex();
  const unique = crypto.randomUUID().slice(0, 8);
  const customer = pick(SAMPLE_CUSTOMERS, seq + Math.floor(Math.random() * 5));
  const orderNum = 10400 + seq;
  const includeLargePayload = seq % 4 === 0;

  const lineItems = includeLargePayload ? buildLineItems(seq) : null;
  const baseAmountCents = lineItems
    ? lineItems.reduce((sum, item) => sum + item.line_total_cents, 0)
    : pick(REALISTIC_AMOUNTS_CENTS, seq + Math.floor(Math.random() * REALISTIC_AMOUNTS_CENTS.length));

  if (sourceSlug === 'stripe') {
    const types = [
      'payment_intent.succeeded',
      'charge.succeeded',
      'invoice.paid',
      'checkout.session.completed',
      'charge.refunded',
    ] as const;
    const eventType = pick(types, seq);
    const paymentId = `pi_${unique}_${seq}`;
    const currency = seq % 7 === 0 ? 'eur' : 'usd';

    const dataObject: Record<string, unknown> = {
      id: paymentId,
      object: eventType.startsWith('invoice') ? 'invoice' : 'payment_intent',
      amount: baseAmountCents,
      amount_received: eventType === 'charge.refunded' ? 0 : baseAmountCents,
      currency,
      receipt_email: customer.email,
      status: eventType === 'charge.refunded' ? 'refunded' : 'succeeded',
      metadata: {
        order_ref: `ORD-${orderNum}`,
        customer_name: customer.name,
        channel: seq % 3 === 0 ? 'mobile_web' : 'storefront',
      },
    };

    if (includeLargePayload && lineItems) {
      dataObject['billing_details'] = {
        name: customer.name,
        email: customer.email,
        address: {
          line1: `${120 + (seq % 80)} Market Street`,
          city: customer.city,
          country: customer.country,
          postal_code: `${10000 + (seq % 89999)}`,
        },
      };
      dataObject['payment_method_details'] = {
        type: 'card',
        card: {
          brand: seq % 2 === 0 ? 'visa' : 'mastercard',
          last4: String(1000 + ((seq * 17) % 8999)),
          exp_month: 1 + (seq % 12),
          exp_year: 2028 + (seq % 3),
          network: seq % 2 === 0 ? 'visa' : 'mastercard',
        },
      };
      dataObject['line_items'] = lineItems;
      dataObject['tax_breakdown'] = {
        subtotal_cents: baseAmountCents,
        tax_cents: Math.round(baseAmountCents * 0.08),
        shipping_cents: 900,
      };
    }

    return {
      sourceSlug: 'stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=${crypto.randomBytes(8).toString('hex')}`,
        'user-agent': 'Stripe/1.0 (+https://stripe.com/docs/webhooks)',
      },
      payload: {
        id: `evt_${unique}_${seq}`,
        object: 'event',
        api_version: '2024-12-18.acacia',
        type: eventType,
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        data: { object: dataObject },
      },
    };
  }

  if (sourceSlug === 'shopify') {
    const topics = ['orders/create', 'orders/paid', 'orders/fulfilled', 'refunds/create'] as const;
    const topic = pick(topics, seq);
    const totalPrice = (baseAmountCents / 100).toFixed(2);
    const payload: Record<string, unknown> = {
      id: Date.now() + seq,
      name: `#${orderNum}`,
      email: customer.email,
      total_price: totalPrice,
      subtotal_price: totalPrice,
      currency: seq % 6 === 0 ? 'GBP' : 'USD',
      financial_status: topic === 'refunds/create' ? 'refunded' : 'paid',
      fulfillment_status: topic === 'orders/fulfilled' ? 'fulfilled' : null,
      customer: {
        id: 800000 + seq,
        email: customer.email,
        first_name: customer.name.split(' ')[0],
        last_name: customer.name.split(' ')[1] ?? '',
      },
    };

    if (includeLargePayload && lineItems) {
      payload['line_items'] = lineItems.map((item, idx) => ({
        id: 50000 + seq + idx,
        sku: item.sku,
        title: item.title,
        quantity: item.quantity,
        price: (item.unit_amount_cents / 100).toFixed(2),
      }));
      payload['shipping_address'] = {
        name: customer.name,
        address1: `${40 + (seq % 120)} Oak Avenue`,
        city: customer.city,
        country_code: customer.country,
      };
      payload['note_attributes'] = [
        { name: 'gift_wrap', value: seq % 2 === 0 ? 'yes' : 'no' },
        { name: 'checkout_surface', value: 'online_store' },
      ];
    }

    return {
      sourceSlug: 'shopify',
      headers: {
        'content-type': 'application/json',
        'x-shopify-topic': topic,
        'x-shopify-webhook-id': `shp_${unique}_${seq}`,
        'x-shopify-shop-domain': 'copperline.myshopify.com',
      },
      payload,
    };
  }

  const actions = ['opened', 'synchronize', 'closed', 'ready_for_review'] as const;
  const prNumber = 200 + (seq % 150);
  const payload: Record<string, unknown> = {
    action: pick(actions, seq),
    repository: {
      full_name: 'copperline/storefront',
      default_branch: 'main',
    },
    pull_request: {
      number: prNumber,
      title: `PR #${prNumber}: ${
        pick(
          [
            'Improve webhook retry jitter',
            'Fix cart tax rounding',
            'Add destination concurrency caps',
            'Update Stripe signature check',
          ],
          seq,
        )
      }`,
      html_url: `https://github.com/copperline/storefront/pull/${prNumber}`,
      user: { login: customer.name.toLowerCase().replace(/\s+/g, '.') },
    },
    sender: {
      login: customer.name.toLowerCase().replace(/\s+/g, '.'),
      email: customer.email,
    },
  };

  if (includeLargePayload) {
    payload['commits'] = [
      {
        id: crypto.randomBytes(20).toString('hex'),
        message: 'Handle timeout abort cleanly in dispatcher',
        author: { name: customer.name, email: customer.email },
        modified: ['apps/engine/src/worker/dispatcher.ts', 'apps/engine/src/worker/outcome.ts'],
      },
      {
        id: crypto.randomBytes(20).toString('hex'),
        message: 'Add integration test coverage for lease reclaim',
        author: { name: customer.name, email: customer.email },
        modified: ['apps/engine/src/engine.integration.test.ts'],
      },
    ];
  }

  return {
    sourceSlug: 'github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': `gh_${unique}_${seq}`,
      'user-agent': 'GitHub-Hookshot/1.0',
    },
    payload,
  };
}
