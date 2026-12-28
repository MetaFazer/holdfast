export interface ExtractedTriageFields {
  external_id: string | null;
  event_type: string;
  customer_email: string | null;
  order_ref: string | null;
  amount_cents: number | null;
  currency: string | null;
  search_text: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function parseAmountCents(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return Math.round(parsed * (value.includes('.') ? 100 : 1));
    }
  }
  return null;
}

function normalizeCurrency(value: unknown): string | null {
  const s = asString(value);
  return s ? s.toUpperCase() : null;
}

function getHeader(headers: Record<string, string>, name: string): string | null {
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return asString(val);
    }
  }
  return null;
}

const MAX_SEARCH_TEXT_LENGTH = 8_000;

export function buildSearchText(
  sourceSlug: string,
  fields: Omit<ExtractedTriageFields, 'search_text'>,
  payload: Record<string, unknown>,
): string {
  const parts: string[] = [
    sourceSlug,
    fields.event_type,
    fields.external_id ?? '',
    fields.customer_email ?? '',
    fields.order_ref ?? '',
    fields.currency ?? '',
    fields.amount_cents != null ? String(fields.amount_cents) : '',
  ];

  let payloadText = '';
  try {
    payloadText = JSON.stringify(payload);
  } catch {
    payloadText = '';
  }

  const combined = [...parts.filter((p) => p.length > 0), payloadText].join(' ').toLowerCase();
  return combined.slice(0, MAX_SEARCH_TEXT_LENGTH);
}

export function extractTriageFields(
  sourceSlug: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
): ExtractedTriageFields {
  const slug = sourceSlug.toLowerCase();

  if (slug === 'stripe') {
    const dataObj = asRecord(asRecord(payload['data'])?.['object']);
    const billingDetails = asRecord(dataObj?.['billing_details']);
    const metadata = asRecord(dataObj?.['metadata']);

    const external_id = asString(payload['id']);
    const event_type = asString(payload['type']) ?? 'stripe.unknown';
    const customer_email =
      asString(dataObj?.['receipt_email']) ??
      asString(dataObj?.['customer_email']) ??
      asString(billingDetails?.['email']) ??
      asString(dataObj?.['email']);
    const order_ref =
      asString(metadata?.['order_ref']) ??
      asString(metadata?.['order_id']) ??
      asString(dataObj?.['payment_intent']) ??
      asString(dataObj?.['invoice']) ??
      asString(dataObj?.['id']);
    const amount_cents =
      parseAmountCents(dataObj?.['amount']) ??
      parseAmountCents(dataObj?.['amount_total']) ??
      parseAmountCents(dataObj?.['amount_paid']);
    const currency = normalizeCurrency(dataObj?.['currency']);

    const base = { external_id, event_type, customer_email, order_ref, amount_cents, currency };
    return { ...base, search_text: buildSearchText(slug, base, payload) };
  }

  if (slug === 'shopify') {
    const customer = asRecord(payload['customer']);
    const external_id =
      getHeader(headers, 'x-shopify-webhook-id') ??
      (payload['id'] != null ? String(payload['id']) : null);
    const event_type =
      getHeader(headers, 'x-shopify-topic') ??
      asString(payload['topic']) ??
      asString(payload['type']) ??
      'shopify.unknown';
    const customer_email =
      asString(payload['email']) ??
      asString(payload['contact_email']) ??
      asString(customer?.['email']);
    const order_ref =
      asString(payload['name']) ??
      (payload['order_number'] != null ? `#${String(payload['order_number'])}` : null) ??
      (payload['id'] != null ? String(payload['id']) : null);

    let amount_cents: number | null = null;
    if (typeof payload['total_price'] === 'string' && payload['total_price'].trim().length > 0) {
      const parsed = Number(payload['total_price']);
      if (Number.isFinite(parsed)) {
        amount_cents = Math.round(parsed * 100);
      }
    } else if (typeof payload['total_price'] === 'number' && Number.isFinite(payload['total_price'])) {
      amount_cents = Math.round(payload['total_price'] * 100);
    } else {
      amount_cents = parseAmountCents(payload['amount_cents']);
    }

    const currency = normalizeCurrency(payload['currency'] ?? payload['presentment_currency']);

    const base = { external_id, event_type, customer_email, order_ref, amount_cents, currency };
    return { ...base, search_text: buildSearchText(slug, base, payload) };
  }

  if (slug === 'github') {
    const sender = asRecord(payload['sender']);
    const pusher = asRecord(payload['pusher']);
    const repo = asRecord(payload['repository']);
    const pr = asRecord(payload['pull_request']);

    const ghEvent = getHeader(headers, 'x-github-event') ?? asString(payload['event_type']) ?? 'unknown';
    const action = asString(payload['action']);
    const external_id = getHeader(headers, 'x-github-delivery') ?? asString(payload['id']);
    const event_type = action ? `github.${ghEvent}.${action}` : `github.${ghEvent}`;
    const customer_email = asString(pusher?.['email']) ?? asString(sender?.['email']);
    const order_ref =
      asString(pr?.['html_url']) ??
      (pr?.['number'] != null ? `${asString(repo?.['full_name']) ?? 'repo'}#${String(pr['number'])}` : null) ??
      asString(repo?.['full_name']);

    const base = {
      external_id,
      event_type,
      customer_email,
      order_ref,
      amount_cents: null,
      currency: null,
    };
    return { ...base, search_text: buildSearchText(slug, base, payload) };
  }

  const base = {
    external_id: asString(payload['id']),
    event_type: asString(payload['type']) ?? `${slug}.event`,
    customer_email: asString(payload['customer_email']) ?? asString(payload['email']),
    order_ref: asString(payload['order_ref']) ?? asString(payload['order_id']),
    amount_cents: parseAmountCents(payload['amount_cents']),
    currency: normalizeCurrency(payload['currency']),
  };
  return { ...base, search_text: buildSearchText(slug, base, payload) };
}

export function sanitizeHeaders(raw: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  raw.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie') {
      result[lower] = '[redacted]';
    } else {
      result[lower] = value;
    }
  });
  return result;
}
