'use client';

import type { EventDeliverySummaryDTO, EventListItemDTO } from '@holdfast/shared';
import { Check, Copy, RotateCw, X } from 'lucide-react';
import { useState } from 'react';
import {
  deliveryStatusLabel,
  formatAttemptSummary,
  formatCountdown,
  formatTime,
  sourceLabel,
  statusPillClasses,
} from '@/lib/format';

interface EventInspectorProps {
  event: EventListItemDTO | null;
  deliveries: EventDeliverySummaryDTO[];
  loading: boolean;
  nowMs: number;
  onReplayEvent: (deliveryIds: string[]) => Promise<void>;
  onReplayDelivery: (deliveryId: string) => Promise<void>;
  onCloseMobile?: () => void;
}

export function EventInspector({
  event,
  deliveries,
  loading,
  nowMs,
  onReplayEvent,
  onReplayDelivery,
  onCloseMobile,
}: EventInspectorProps) {
  const [viewMode, setViewMode] = useState<'payload' | 'headers'>('payload');
  const [copied, setCopied] = useState(false);
  const [replayingKey, setReplayingKey] = useState<string | null>(null);

  if (!event) {
    return (
      <aside className="flex h-full flex-col items-center justify-center bg-surface p-8 text-center">
        <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-secondary">
          Event Inspector
        </p>
        <p className="mt-2 max-w-[240px] text-[13px] text-secondary">
          Select an event row to inspect its delivery timeline, retry attempts, and raw JSON payload.
        </p>
      </aside>
    );
  }

  const rawJsonString = JSON.stringify(
    viewMode === 'payload' ? event.payload : event.raw_headers,
    null,
    2,
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(event.payload, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard blocked
    }
  };

  const replayableIds = deliveries
    .filter((d) => d.status !== 'in_flight')
    .map((d) => d.id);

  const failedFirstIds = deliveries
    .filter((d) => d.status === 'dead_letter' || d.status === 'retrying')
    .map((d) => d.id);

  const targetReplayIds = failedFirstIds.length > 0 ? failedFirstIds : replayableIds;

  const handleReplayAll = async () => {
    if (targetReplayIds.length === 0) return;
    setReplayingKey('event');
    try {
      await onReplayEvent(targetReplayIds);
    } finally {
      setReplayingKey(null);
    }
  };

  const handleReplayOne = async (deliveryId: string) => {
    setReplayingKey(deliveryId);
    try {
      await onReplayDelivery(deliveryId);
    } finally {
      setReplayingKey(null);
    }
  };

  return (
    <aside className="flex h-full flex-col bg-surface">
      {/* Header */}
      <div className="border-b border-border px-5 py-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-secondary">
              Event Inspector
            </p>
            <h2 className="mt-1 truncate text-[15px] font-semibold text-ink">
              {event.event_type}
            </h2>
          </div>
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close inspector"
              className="rounded p-1 text-secondary hover:bg-canvas hover:text-ink lg:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="mt-1.5 space-y-0.5 font-mono text-[11.5px] text-secondary tabular-nums">
          <p className="truncate">ID: {event.external_id ?? event.id}</p>
          <p>
            Source: <span className="font-sans text-ink">{sourceLabel(event.source_slug)}</span>
            <span className="mx-2 text-border">|</span>
            Arrived: {formatTime(event.received_at)}
          </p>
        </div>

        {/* Action buttons: Replay + Copy kept cleanly on one row */}
        <div className="mt-3.5 flex flex-nowrap items-center gap-2">
          <button
            type="button"
            disabled={targetReplayIds.length === 0 || replayingKey !== null}
            onClick={handleReplayAll}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded bg-[#1D4ED8] px-3 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RotateCw
              className={`h-3.5 w-3.5 ${replayingKey === 'event' ? 'animate-spin' : ''}`}
              strokeWidth={1.75}
            />
            Replay Event
          </button>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded border border-border bg-surface px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:bg-canvas"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[#15803D]" strokeWidth={1.75} />
                Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-secondary" strokeWidth={1.75} />
                Copy JSON
              </>
            )}
          </button>
        </div>
      </div>

      {/* Scrollable body: Delivery timeline + JSON viewer */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        <section>
          <h3 className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-secondary">
            Delivery Timeline
          </h3>

          {loading && deliveries.length === 0 ? (
            <p className="mt-3 text-[12px] text-secondary">Loading attempts…</p>
          ) : deliveries.length === 0 ? (
            <p className="mt-3 text-[12px] text-secondary">
              No subscribed destinations for this source.
            </p>
          ) : (
            <div className="mt-3 space-y-4">
              {deliveries.map((del) => {
                const dotClass =
                  del.status === 'delivered'
                    ? 'bg-[#15803D]'
                    : del.status === 'dead_letter'
                      ? 'bg-[#B91C1C]'
                      : 'bg-[#B45309]';

                const attemptsDesc = [...(del.attempts ?? [])].sort(
                  (a, b) => b.attempt_number - a.attempt_number,
                );

                const countdown =
                  del.status === 'retrying'
                    ? formatCountdown(del.next_attempt_at, nowMs)
                    : null;

                return (
                  <div key={del.id} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
                        <span className="truncate text-[13px] font-semibold text-ink">
                          {del.destination_name}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums ${statusPillClasses(del.status)}`}
                        >
                          {deliveryStatusLabel(del.status)}
                          {countdown ? ` · ${countdown}` : ''}
                        </span>

                        {del.status !== 'in_flight' && del.status !== 'delivered' && (
                          <button
                            type="button"
                            disabled={replayingKey !== null}
                            onClick={() => handleReplayOne(del.id)}
                            className="rounded border border-border px-1.5 py-0.5 text-[10.5px] font-medium text-[#1D4ED8] hover:bg-[#EEF4FF] disabled:opacity-50"
                          >
                            {replayingKey === del.id ? '…' : 'Retry'}
                          </button>
                        )}
                      </div>
                    </div>

                    <ul className="ml-1 border-l border-border pl-3.5 space-y-1.5">
                      {attemptsDesc.map((att) => (
                        <li
                          key={att.id}
                          className="font-mono text-[11px] leading-snug text-secondary tabular-nums"
                        >
                          <span className="text-ink/80">Attempt {att.attempt_number}</span>
                          {' · '}
                          {formatTime(att.started_at)}
                          {' · '}
                          {formatAttemptSummary(att)}
                        </li>
                      ))}

                      {attemptsDesc.length === 0 && (
                        <li className="font-mono text-[11px] text-secondary tabular-nums">
                          {del.status === 'pending'
                            ? `Queued · scheduled for ${formatTime(del.next_attempt_at)}`
                            : del.status === 'in_flight'
                              ? `Attempt ${del.attempt_count} in flight…`
                              : 'No attempts recorded yet'}
                        </li>
                      )}

                      {del.status === 'dead_letter' && (
                        <li className="text-[11px] text-[#B91C1C]">
                          Dead letter · retries exhausted ({del.attempt_count}/{del.max_attempts})
                        </li>
                      )}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="flex flex-col">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div
              className="inline-flex items-center rounded border border-border bg-canvas p-0.5"
              role="tablist"
              aria-label="JSON viewer mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'payload'}
                onClick={() => setViewMode('payload')}
                className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  viewMode === 'payload'
                    ? 'border border-border bg-surface text-ink'
                    : 'border border-transparent text-secondary hover:text-ink'
                }`}
              >
                Payload
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'headers'}
                onClick={() => setViewMode('headers')}
                className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  viewMode === 'headers'
                    ? 'border border-border bg-surface text-ink'
                    : 'border border-transparent text-secondary hover:text-ink'
                }`}
              >
                Headers
              </button>
            </div>
            <span className="font-mono text-[10.5px] text-secondary tabular-nums">
              {rawJsonString.length.toLocaleString()} B
            </span>
          </div>

          <pre className="max-h-[360px] overflow-auto rounded-md border border-border bg-canvas p-3 font-mono text-[11.5px] leading-relaxed text-ink tabular-nums">
            {rawJsonString}
          </pre>
        </section>
      </div>
    </aside>
  );
}
