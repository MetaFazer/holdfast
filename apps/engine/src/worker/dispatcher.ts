import type { ClaimedDelivery } from './claim.js';

export interface DispatchResult {
  startedAt: Date;
  durationMs: number;
  httpStatus: number | null;
  responseBodySnippet: string | null;
  errorMessage: string | null;
  retryAfterMs: number | null;
  succeeded: boolean;
  retryable: boolean;
  countsTowardOutage: boolean;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : 0;
  }
  return null;
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return text;
  }
  return buf.subarray(0, maxBytes).toString('utf8');
}

export async function dispatchDelivery(
  delivery: ClaimedDelivery,
  maxSnippetBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<DispatchResult> {
  const startedAt = new Date();
  const startedMs = performance.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), delivery.timeout_ms);

  try {
    const body = JSON.stringify({
      event_id: delivery.event_id,
      source: delivery.source_slug,
      event_type: delivery.event_type,
      payload: delivery.payload,
    });

    const response = await fetchImpl(delivery.target_url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Holdfast-Webhook-Engine/0.1',
        'X-Holdfast-Event-Id': delivery.event_id,
        'X-Holdfast-Delivery-Id': delivery.id,
        'X-Holdfast-Attempt': String(delivery.attempt_count),
      },
      body,
    });

    const rawText = await response.text();
    const durationMs = Math.max(0, Math.round(performance.now() - startedMs));
    const snippet = rawText.length > 0 ? truncateUtf8(rawText, maxSnippetBytes) : null;
    const status = response.status;

    if (status >= 200 && status < 300) {
      return {
        startedAt,
        durationMs,
        httpStatus: status,
        responseBodySnippet: snippet,
        errorMessage: null,
        retryAfterMs: null,
        succeeded: true,
        retryable: false,
        countsTowardOutage: false,
      };
    }

    const retryable = status === 408 || status === 429 || status >= 500;
    const countsTowardOutage = retryable || status === 401 || status === 403;

    return {
      startedAt,
      durationMs,
      httpStatus: status,
      responseBodySnippet: snippet,
      errorMessage: `HTTP ${status}`,
      retryAfterMs: status === 429 ? parseRetryAfterMs(response.headers.get('retry-after')) : null,
      succeeded: false,
      retryable,
      countsTowardOutage,
    };
  } catch (err) {
    const durationMs = Math.max(0, Math.round(performance.now() - startedMs));
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const message = isAbort
      ? `Timeout after ${delivery.timeout_ms}ms`
      : err instanceof Error
        ? err.message
        : 'Unknown delivery error';

    return {
      startedAt,
      durationMs,
      httpStatus: null,
      responseBodySnippet: null,
      errorMessage: message,
      retryAfterMs: null,
      succeeded: false,
      retryable: true,
      countsTowardOutage: true,
    };
  } finally {
    clearTimeout(timeout);
  }
}
