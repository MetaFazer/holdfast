'use client';

import type { OutageDTO } from '@holdfast/shared';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { formatCurrency, formatShortTime, sourceLabel } from '@/lib/format';

const RATE_OPTIONS = [5, 10, 20] as const;

interface OutageBannerProps {
  outage: OutageDTO;
  onReplay: (outageId: string, rateRps: number) => Promise<void>;
  onDismiss: (outageId: string) => Promise<void>;
}

export function OutageBanner({ outage, onReplay, onDismiss }: OutageBannerProps) {
  const [rateRps, setRateRps] = useState<number>(outage.replay_rate_rps ?? 10);
  const [busy, setBusy] = useState<'replay' | 'dismiss' | null>(null);

  const total = outage.total_deliveries ?? 0;
  const delivered = outage.delivered_deliveries ?? 0;
  const remaining = Math.max(0, total - delivered);
  const isReplaying = outage.status === 'replaying';
  const isRecovered = outage.destination_recovered_at != null;
  const progressPct = total > 0 ? Math.round((delivered / total) * 100) : 0;

  const amountStr =
    outage.affected_amount_cents && outage.affected_amount_cents > 0
      ? formatCurrency(outage.affected_amount_cents, outage.affected_currency)
      : null;

  const sourcesText =
    outage.affected_sources && outage.affected_sources.length > 0
      ? outage.affected_sources.map(sourceLabel).join(', ')
      : null;

  const summaryParts: string[] = [
    `${total} ${total === 1 ? 'delivery' : 'deliveries'}`,
  ];
  if (sourcesText) summaryParts[0] = `${summaryParts[0]} (${sourcesText})`;
  if (amountStr) summaryParts.push(`${amountStr} total`);
  if ((outage.affected_customers_count ?? 0) > 0) {
    const n = outage.affected_customers_count ?? 0;
    summaryParts.push(`${n} ${n === 1 ? 'customer' : 'customers'} affected`);
  }
  if (outage.last_error_summary) summaryParts.push(outage.last_error_summary);

  const accentBorder = isReplaying
    ? 'border-l-[#1D4ED8]'
    : isRecovered
      ? 'border-l-[#15803D]'
      : 'border-l-[#B91C1C]';

  const handleReplay = async () => {
    setBusy('replay');
    try {
      await onReplay(outage.id, rateRps);
    } finally {
      setBusy(null);
    }
  };

  const handleDismiss = async () => {
    setBusy('dismiss');
    try {
      await onDismiss(outage.id);
    } finally {
      setBusy(null);
    }
  };

  const endWindow = outage.destination_recovered_at
    ? formatShortTime(outage.destination_recovered_at)
    : 'now';

  return (
    <section
      className={`rounded-md border border-border border-l-[3px] ${accentBorder} bg-surface px-4 py-3`}
      aria-live="polite"
    >
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[13.5px] font-semibold text-ink">
              Outage on {outage.destination_name ?? outage.destination_slug ?? 'Destination'}
              <span className="ml-1.5 font-mono text-[12px] font-normal text-secondary tabular-nums">
                · {formatShortTime(outage.started_at)}–{endWindow}
              </span>
            </h2>

            {isRecovered && !isReplaying && (
              <span className="inline-flex items-center gap-1 rounded border border-[#CBE7D3] bg-[#EEF7F1] px-2 py-0.5 text-[11px] font-medium text-[#15803D]">
                <CheckCircle2 className="h-3 w-3" strokeWidth={1.75} />
                Destination recovered — safe to replay
              </span>
            )}

            {isReplaying && (
              <span className="inline-flex items-center gap-1.5 rounded border border-[#C7DAFC] bg-[#EEF4FF] px-2 py-0.5 text-[11px] font-medium text-[#1D4ED8] tabular-nums">
                <Loader2 className="h-3 w-3 animate-spin" strokeWidth={1.75} />
                Replaying at {outage.replay_rate_rps ?? rateRps}/sec ({delivered}/{total})
              </span>
            )}
          </div>

          <p className="mt-0.5 text-[12px] text-secondary tabular-nums">
            {summaryParts.join(' · ')}
          </p>

          {isReplaying && total > 0 && (
            <div className="mt-2 flex items-center gap-2.5 max-w-md">
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-canvas border border-border">
                <div
                  className="h-full bg-[#1D4ED8] transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <span className="font-mono text-[11px] text-secondary tabular-nums">
                {progressPct}%
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="flex items-center rounded border border-border bg-canvas p-0.5"
            role="group"
            aria-label="Replay rate"
          >
            {RATE_OPTIONS.map((rate) => (
              <button
                key={rate}
                type="button"
                onClick={() => setRateRps(rate)}
                className={`rounded px-2 py-1 font-mono text-[11px] font-medium tabular-nums transition-colors ${
                  rateRps === rate
                    ? 'bg-surface text-ink border border-border'
                    : 'text-secondary hover:text-ink border border-transparent'
                }`}
              >
                {rate}/s
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={busy !== null || remaining === 0}
            onClick={handleReplay}
            className="inline-flex items-center gap-1.5 rounded bg-[#1D4ED8] px-3 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-50 tabular-nums"
          >
            {busy === 'replay' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Replay {remaining} {remaining === 1 ? 'event' : 'events'} at {rateRps}/sec
          </button>

          <button
            type="button"
            disabled={busy !== null}
            onClick={handleDismiss}
            className="rounded px-2.5 py-1.5 text-[12px] font-medium text-secondary transition-colors hover:bg-canvas hover:text-ink disabled:opacity-50"
          >
            {busy === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
          </button>
        </div>
      </div>
    </section>
  );
}
