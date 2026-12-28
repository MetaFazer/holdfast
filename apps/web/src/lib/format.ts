import type {
  DeliveryStatus,
  DestinationMockMode,
  EventOverallStatus,
} from '@holdfast/shared';

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCurrency(
  amountCents: number | null | undefined,
  currency: string | null | undefined,
): string | null {
  if (amountCents == null || !Number.isFinite(amountCents)) return null;
  const code = (currency ?? 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: amountCents % 100 === 0 ? 2 : 2,
    }).format(amountCents / 100);
  } catch {
    return `${(amountCents / 100).toFixed(2)} ${code}`;
  }
}

export function formatCountdown(nextAttemptIso: string, nowMs: number): string | null {
  const targetMs = new Date(nextAttemptIso).getTime();
  if (Number.isNaN(targetMs)) return null;
  const diffSec = Math.ceil((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'due';
  return `${diffSec}s`;
}

export function sourceLabel(slug: string): string {
  switch (slug.toLowerCase()) {
    case 'stripe':
      return 'Stripe';
    case 'shopify':
      return 'Shopify';
    case 'github':
      return 'GitHub';
    default:
      return slug;
  }
}

export function sourceBadgeClasses(slug: string): string {
  switch (slug.toLowerCase()) {
    case 'stripe':
      return 'bg-[#EEF4FF] text-[#1D4ED8] border-[#C7DAFC]';
    case 'shopify':
      return 'bg-[#EEF7F1] text-[#15803D] border-[#CBE7D3]';
    case 'github':
      return 'bg-[#F3F2EE] text-[#161614] border-[#DDD9D1]';
    default:
      return 'bg-[#F3F2EE] text-[#68665E] border-[#E5E2DC]';
  }
}

export function deliveryStatusLabel(status: DeliveryStatus): string {
  switch (status) {
    case 'delivered':
      return 'Delivered';
    case 'retrying':
      return 'Retrying';
    case 'in_flight':
      return 'In flight';
    case 'pending':
      return 'Pending';
    case 'dead_letter':
      return 'Needs Attention';
  }
}

export function overallStatusLabel(status: EventOverallStatus): string {
  switch (status) {
    case 'needs_attention':
      return 'Needs Attention';
    case 'retrying':
      return 'Retrying';
    case 'in_flight':
      return 'In flight';
    case 'pending':
      return 'Pending';
    case 'delivered':
      return 'Delivered';
  }
}

export function statusPillClasses(
  status: EventOverallStatus | DeliveryStatus,
): string {
  switch (status) {
    case 'delivered':
      return 'bg-[#EEF7F1] text-[#15803D] border-[#CBE7D3]';
    case 'dead_letter':
    case 'needs_attention':
      return 'bg-[#FDF2F2] text-[#B91C1C] border-[#F3CECE]';
    case 'retrying':
    case 'in_flight':
    case 'pending':
      return 'bg-[#FDF6E9] text-[#B45309] border-[#F2D9AE]';
  }
}

export const SIMULATOR_MODES: Array<{
  label: string;
  mode: DestinationMockMode;
  activeClass: string;
  dotClass: string;
}> = [
  {
    label: 'Healthy',
    mode: 'ok',
    activeClass: 'bg-[#EEF7F1] text-[#15803D] border-[#B7DFC2]',
    dotClass: 'bg-[#15803D]',
  },
  {
    label: 'Slow',
    mode: 'slow',
    activeClass: 'bg-[#FDF6E9] text-[#B45309] border-[#ECCB93]',
    dotClass: 'bg-[#B45309]',
  },
  {
    label: 'Failing',
    mode: 'fail_500',
    activeClass: 'bg-[#FDF2F2] text-[#B91C1C] border-[#F0C1C1]',
    dotClass: 'bg-[#B91C1C]',
  },
  {
    label: 'Down',
    mode: 'timeout',
    activeClass: 'bg-[#FDF2F2] text-[#B91C1C] border-[#E7B1B1]',
    dotClass: 'bg-[#B91C1C]',
  },
];

export function formatMockModeLabel(mode: DestinationMockMode): string {
  switch (mode) {
    case 'ok':
    case 'none':
      return 'Healthy';
    case 'slow':
      return 'Slow';
    case 'fail_500':
      return 'Failing';
    case 'timeout':
      return 'Down';
    case 'flaky':
      return 'Flaky';
  }
}

export function truncateId(id: string | null | undefined, max = 16): string {
  if (!id) return '—';
  return id.length > max ? `${id.slice(0, max - 1)}…` : id;
}

export function formatAttemptSummary(params: {
  http_status: number | null;
  error_message: string | null;
  duration_ms: number | null;
}): string {
  const parts: string[] = [];
  if (params.http_status != null) {
    const label =
      params.http_status === 200
        ? '200 OK'
        : params.http_status === 500
          ? '500 Server Error'
          : params.http_status === 502
            ? '502 Bad Gateway'
            : params.http_status === 503
              ? '503 Unavailable'
              : params.http_status === 504
                ? '504 Gateway Timeout'
                : `HTTP ${params.http_status}`;
    parts.push(label);
  } else if (params.error_message) {
    parts.push(params.error_message);
  } else {
    parts.push('No response');
  }

  if (params.duration_ms != null) {
    parts.push(`(${params.duration_ms}ms)`);
  }

  return parts.join(' ');
}
