'use client';

import type {
  DestinationMockMode,
  EventDeliverySummaryDTO,
  EventListItemDTO,
  EventStatusCountsDTO,
  OverviewDTO,
  SourceSlug,
} from '@holdfast/shared';
import { ChevronDown, RotateCw, Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  dismissOutage,
  ENGINE_URL,
  fetchEventDetail,
  fetchEvents,
  fetchOverview,
  getActiveOutages,
  replayDeliveriesBulk,
  replayOutage,
  replaySingleDelivery,
  simulateBurst,
  simulateSingle,
  updateDestinationMockMode,
  type EventStatusFilter,
} from '@/lib/api';
import {
  formatCountdown,
  formatCurrency,
  formatTime,
  overallStatusLabel,
  sourceBadgeClasses,
  sourceLabel,
  statusPillClasses,
  truncateId,
} from '@/lib/format';
import { EventInspector } from './EventInspector';
import { OutageBanner } from './OutageBanner';
import { SimulatorDock } from './SimulatorDock';
import { TopBar } from './TopBar';

const EMPTY_COUNTS: EventStatusCountsDTO = {
  all: 0,
  needs_attention: 0,
  retrying: 0,
  delivered: 0,
};

export function EventsWorkbench() {
  const [overview, setOverview] = useState<OverviewDTO | null>(null);
  const [events, setEvents] = useState<EventListItemDTO[]>([]);
  const [counts, setCounts] = useState<EventStatusCountsDTO>(EMPTY_COUNTS);
  const [engineOffline, setEngineOffline] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<EventStatusFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');

  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [detailEvent, setDetailEvent] = useState<EventListItemDTO | null>(null);
  const [detailDeliveries, setDetailDeliveries] = useState<EventDeliverySummaryDTO[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  const [checkedEventIds, setCheckedEventIds] = useState<Set<string>>(new Set());
  const [bulkRateRps, setBulkRateRps] = useState<number>(10);
  const [bulkReplaying, setBulkReplaying] = useState(false);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Debounce search input
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(searchInput), 180);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Keyboard shortcuts: '/' focuses search, 'Escape' closes mobile inspector
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === '/' && !isTyping) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape') {
        if (mobileInspectorOpen) setMobileInspectorOpen(false);
        if (document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileInspectorOpen]);

  // Live 1s tick for retry countdowns
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshData = useCallback(async () => {
    try {
      const [ov, ev] = await Promise.all([
        fetchOverview(),
        fetchEvents({
          q: debouncedQuery,
          source: sourceFilter,
          status: statusFilter,
          limit: 100,
        }),
      ]);
      setOverview(ov);
      setEvents(ev.events);
      setCounts(ev.counts);
      setEngineOffline(false);
      setErrorBanner(null);

      // Keep selection valid or auto-select the newest event on first load
      setSelectedEventId((prev) => {
        if (prev && ev.events.some((item) => item.id === prev)) return prev;
        return ev.events[0]?.id ?? null;
      });
    } catch (err) {
      setEngineOffline(true);
      setErrorBanner(
        err instanceof Error
          ? `Cannot reach engine at ${ENGINE_URL}: ${err.message}`
          : `Cannot reach engine at ${ENGINE_URL}`,
      );
    }
  }, [debouncedQuery, sourceFilter, statusFilter]);

  const refreshDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const detail = await fetchEventDetail(id);
      setDetailEvent(detail.event);
      setDetailDeliveries(detail.deliveries);
    } catch {
      // swallow transient errors during polling
    } finally {
      setDetailLoading(false);
    }
  }, []);

  // Poll every 2s for live updates
  useEffect(() => {
    void refreshData();
    const timer = setInterval(() => {
      void refreshData();
    }, 2000);
    return () => clearInterval(timer);
  }, [refreshData]);

  // Keep selected event inspector fresh every 2s
  useEffect(() => {
    if (!selectedEventId) {
      setDetailEvent(null);
      setDetailDeliveries([]);
      return;
    }
    void refreshDetail(selectedEventId);
    const timer = setInterval(() => {
      void refreshDetail(selectedEventId);
    }, 2000);
    return () => clearInterval(timer);
  }, [selectedEventId, refreshDetail]);

  // Drop checked IDs that are no longer visible
  useEffect(() => {
    setCheckedEventIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(events.map((e) => e.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [events]);

  const activeOutages = useMemo(
    () => getActiveOutages(overview?.recent_outages ?? []),
    [overview],
  );

  const selectedDeliveryIds = useMemo(() => {
    const ids: string[] = [];
    for (const ev of events) {
      if (!checkedEventIds.has(ev.id)) continue;
      const failed = ev.deliveries.filter(
        (d) => d.status === 'dead_letter' || d.status === 'retrying',
      );
      const chosen =
        failed.length > 0
          ? failed
          : ev.deliveries.filter((d) => d.status !== 'in_flight');
      for (const d of chosen) ids.push(d.id);
    }
    return ids;
  }, [events, checkedEventIds]);

  const allVisibleChecked =
    events.length > 0 && events.every((ev) => checkedEventIds.has(ev.id));

  const toggleCheckAll = () => {
    if (allVisibleChecked) {
      setCheckedEventIds(new Set());
    } else {
      setCheckedEventIds(new Set(events.map((e) => e.id)));
    }
  };

  const toggleCheckRow = (id: string) => {
    setCheckedEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBulkReplay = async () => {
    if (selectedDeliveryIds.length === 0) return;
    setBulkReplaying(true);
    try {
      await replayDeliveriesBulk(selectedDeliveryIds, bulkRateRps);
      setCheckedEventIds(new Set());
      await refreshData();
      if (selectedEventId) await refreshDetail(selectedEventId);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Bulk replay failed');
    } finally {
      setBulkReplaying(false);
    }
  };

  const handleOutageReplay = async (outageId: string, rateRps: number) => {
    await replayOutage(outageId, rateRps);
    await refreshData();
    if (selectedEventId) await refreshDetail(selectedEventId);
  };

  const handleOutageDismiss = async (outageId: string) => {
    await dismissOutage(outageId);
    await refreshData();
  };

  const handleReplayEvent = async (deliveryIds: string[]) => {
    await replayDeliveriesBulk(deliveryIds, 10);
    await refreshData();
    if (selectedEventId) await refreshDetail(selectedEventId);
  };

  const handleReplaySingleDelivery = async (deliveryId: string) => {
    await replaySingleDelivery(deliveryId);
    await refreshData();
    if (selectedEventId) await refreshDetail(selectedEventId);
  };

  const handleChangeMockMode = async (destId: string, mode: DestinationMockMode) => {
    await updateDestinationMockMode(destId, mode);
    await refreshData();
  };

  const handleSendSingle = async (source: SourceSlug) => {
    const res = await simulateSingle(source);
    await refreshData();
    if (res.event_id) {
      setSelectedEventId(res.event_id);
      await refreshDetail(res.event_id);
    }
  };

  const handleSendBurst = async () => {
    const source: SourceSlug =
      sourceFilter === 'shopify' || sourceFilter === 'github' ? sourceFilter : 'stripe';
    await simulateBurst(source, 100);
    await refreshData();
  };

  const handleRowSelect = (id: string) => {
    setSelectedEventId(id);
    setMobileInspectorOpen(true);
  };

  const statusPills: Array<{
    key: EventStatusFilter;
    label: string;
    count: number;
    activeClass: string;
  }> = [
      {
        key: 'all',
        label: 'All',
        count: counts.all,
        activeClass: 'bg-surface border-[#161614] text-ink',
      },
      {
        key: 'needs_attention',
        label: 'Needs attention',
        count: counts.needs_attention,
        activeClass: 'bg-[#FDF2F2] border-[#E7B1B1] text-[#B91C1C]',
      },
      {
        key: 'retrying',
        label: 'Retrying',
        count: counts.retrying,
        activeClass: 'bg-[#FDF6E9] border-[#ECCB93] text-[#B45309]',
      },
      {
        key: 'delivered',
        label: 'Delivered',
        count: counts.delivered,
        activeClass: 'bg-[#EEF7F1] border-[#B7DFC2] text-[#15803D]',
      },
    ];

  const fallbackDetailEvent =
    detailEvent ?? events.find((e) => e.id === selectedEventId) ?? null;

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <TopBar
        activeTab="events"
        destinations={overview?.destinations ?? []}
        engineOffline={engineOffline}
      />

      {/* Main split workspace */}
      <div className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col lg:grid lg:grid-cols-[minmax(0,1fr)_396px]">
        {/* Left column: Banner + Filters + Events table */}
        <main className="flex min-w-0 flex-col gap-3.5 p-4 lg:border-r lg:border-border lg:p-5">
          {errorBanner && (
            <div className="rounded-md border border-[#F3CECE] bg-[#FDF2F2] px-3.5 py-2.5 text-[12.5px] text-[#B91C1C]">
              {errorBanner}
            </div>
          )}

          {activeOutages.map((outage) => (
            <OutageBanner
              key={outage.id}
              outage={outage}
              onReplay={handleOutageReplay}
              onDismiss={handleOutageDismiss}
            />
          ))}

          {/* Search + filter bar */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[220px] flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-secondary"
                strokeWidth={1.75}
              />
              <input
                ref={searchInputRef}
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search payload, email, or order ID"
                className="h-9 w-full rounded-md border border-border bg-surface pl-8 pr-8 text-[12.5px] text-ink placeholder:text-secondary focus:border-[#1D4ED8] focus:outline-none"
              />
              {!searchInput && (
                <kbd className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-border bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-secondary md:inline-block">
                  /
                </kbd>
              )}
            </div>

            <div className="flex w-full flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 md:w-auto md:flex-wrap md:overflow-visible md:pb-0">
              {statusPills.map((pill) => {
                const isActive = statusFilter === pill.key;
                const baseInactive =
                  pill.key === 'needs_attention' && pill.count > 0
                    ? 'bg-[#FDF2F2]/60 border-[#F3CECE] text-[#B91C1C] hover:bg-[#FDF2F2]'
                    : pill.key === 'retrying' && pill.count > 0
                      ? 'bg-[#FDF6E9]/60 border-[#F2D9AE] text-[#B45309] hover:bg-[#FDF6E9]'
                      : 'bg-surface border-border text-secondary hover:text-ink';
                return (
                  <button
                    key={pill.key}
                    type="button"
                    onClick={() => setStatusFilter(pill.key)}
                    className={`shrink-0 whitespace-nowrap rounded border px-2.5 py-1.5 text-[12px] font-medium transition-colors tabular-nums ${isActive ? pill.activeClass : baseInactive
                      }`}
                  >
                    {pill.label} ({pill.count})
                  </button>
                );
              })}

              <div className="relative shrink-0">
                <select
                  aria-label="Filter by source"
                  value={sourceFilter}
                  onChange={(e) => setSourceFilter(e.target.value)}
                  className="h-[32px] appearance-none whitespace-nowrap rounded border border-border bg-surface pl-2.5 pr-7 text-[12px] font-medium text-ink focus:border-[#1D4ED8] focus:outline-none"
                >
                  <option value="all">All sources</option>
                  <option value="stripe">Stripe</option>
                  <option value="shopify">Shopify</option>
                  <option value="github">GitHub</option>
                </select>
                <ChevronDown
                  className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-secondary"
                  strokeWidth={1.75}
                />
              </div>
            </div>
          </div>

          {/* Bulk replay action bar when rows are checked */}
          {checkedEventIds.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#C7DAFC] bg-[#EEF4FF] px-3.5 py-2">
              <span className="text-[12.5px] font-medium text-[#1D4ED8] tabular-nums">
                {checkedEventIds.size} {checkedEventIds.size === 1 ? 'event' : 'events'} selected
                <span className="ml-1.5 text-[#1D4ED8]/80">
                  ({selectedDeliveryIds.length} replayable{' '}
                  {selectedDeliveryIds.length === 1 ? 'delivery' : 'deliveries'})
                </span>
              </span>

              <div className="flex items-center gap-2">
                <select
                  aria-label="Bulk replay rate"
                  value={bulkRateRps}
                  onChange={(e) => setBulkRateRps(Number(e.target.value))}
                  className="h-7 rounded border border-[#C7DAFC] bg-surface px-2 font-mono text-[11.5px] text-ink tabular-nums"
                >
                  <option value={5}>5/sec</option>
                  <option value={10}>10/sec</option>
                  <option value={20}>20/sec</option>
                </select>

                <button
                  type="button"
                  disabled={bulkReplaying || selectedDeliveryIds.length === 0}
                  onClick={handleBulkReplay}
                  className="inline-flex items-center gap-1.5 rounded bg-[#1D4ED8] px-2.5 py-1 text-[12px] font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50"
                >
                  <RotateCw
                    className={`h-3 w-3 ${bulkReplaying ? 'animate-spin' : ''}`}
                    strokeWidth={1.75}
                  />
                  Replay selected
                </button>

                <button
                  type="button"
                  onClick={() => setCheckedEventIds(new Set())}
                  className="px-2 py-1 text-[12px] text-secondary hover:text-ink"
                >
                  Clear
                </button>
              </div>
            </div>
          )}

          {/* Events list: stacked cards on mobile (< md), table on desktop (md+) */}
          <div className="overflow-hidden rounded-md border border-border bg-surface">
            {/* Mobile-only stacked card list */}
            <div className="md:hidden">
              {events.length === 0 ? (
                <div className="px-4 py-10 text-center text-[13px] text-secondary">
                  {engineOffline
                    ? 'Waiting for Holdfast engine to come online…'
                    : 'No events match this filter. Open the Simulator Dock below to send a webhook.'}
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {events.map((ev) => {
                    const isSelected = ev.id === selectedEventId;
                    const isChecked = checkedEventIds.has(ev.id);
                    const amountStr = formatCurrency(ev.amount_cents, ev.currency);
                    const metaParts = [ev.customer_email, amountStr].filter(
                      (p): p is string => Boolean(p),
                    );

                    return (
                      <li
                        key={ev.id}
                        onClick={() => handleRowSelect(ev.id)}
                        className={`cursor-pointer px-3.5 py-3 transition-colors ${isSelected
                          ? 'bg-[#EEF4FF]/45 shadow-[inset_3px_0_0_0_#1D4ED8]'
                          : 'active:bg-canvas/70'
                          }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="flex shrink-0 items-center"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                aria-label={`Select event ${ev.external_id ?? ev.id}`}
                                checked={isChecked}
                                onChange={() => toggleCheckRow(ev.id)}
                                className="h-3.5 w-3.5 rounded border-border accent-[#1D4ED8]"
                              />
                            </span>
                            <span
                              className={`inline-flex shrink-0 rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${sourceBadgeClasses(ev.source_slug)}`}
                            >
                              {sourceLabel(ev.source_slug)}
                            </span>
                            <span className="truncate text-[12.5px] font-medium text-ink">
                              {ev.event_type}
                            </span>
                          </div>

                          <span
                            className={`inline-flex shrink-0 rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${statusPillClasses(ev.overall_status)}`}
                          >
                            {overallStatusLabel(ev.overall_status)}
                          </span>
                        </div>

                        <div className="mt-2 flex items-baseline justify-between gap-2 pl-[22px]">
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-mono text-[11.5px] text-ink tabular-nums">
                              {ev.order_ref ?? ev.external_id ?? ev.id}
                            </div>
                            {metaParts.length > 0 && (
                              <div className="mt-0.5 truncate text-[11.5px] text-secondary tabular-nums">
                                {metaParts.join(' · ')}
                              </div>
                            )}
                          </div>
                          <span className="shrink-0 font-mono text-[11px] text-secondary tabular-nums">
                            {formatTime(ev.received_at)}
                          </span>
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-[22px]">
                          {ev.deliveries.map((del) => {
                            const codeLabel =
                              del.status === 'delivered'
                                ? String(del.last_http_status ?? 200)
                                : del.status === 'retrying'
                                  ? `retry ${formatCountdown(del.next_attempt_at, nowMs) ?? 'due'}`
                                  : del.status === 'in_flight'
                                    ? 'in flight'
                                    : del.status === 'pending'
                                      ? 'queued'
                                      : String(del.last_http_status ?? 'ERR');

                            return (
                              <span
                                key={del.id}
                                className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums ${statusPillClasses(del.status)}`}
                              >
                                {del.destination_name}: {codeLabel}
                              </span>
                            );
                          })}
                          {ev.deliveries.length === 0 && (
                            <span className="text-[11px] text-secondary">No targets</span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {/* Desktop table (untouched, md and up) */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[780px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-border bg-canvas/50 text-[10.5px] font-semibold uppercase tracking-[0.07em] text-secondary">
                    <th className="w-9 px-3 py-2.5">
                      <input
                        type="checkbox"
                        aria-label="Select all events"
                        checked={allVisibleChecked}
                        onChange={toggleCheckAll}
                        className="h-3.5 w-3.5 rounded border-border accent-[#1D4ED8]"
                      />
                    </th>
                    <th className="px-2 py-2.5">Source</th>
                    <th className="px-3 py-2.5">Event</th>
                    <th className="px-3 py-2.5">Identifier / Customer</th>
                    <th className="px-3 py-2.5">Destinations</th>
                    <th className="px-3 py-2.5">Timestamp</th>
                    <th className="px-3 py-2.5 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {events.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-12 text-center text-[13px] text-secondary"
                      >
                        {engineOffline
                          ? 'Waiting for Holdfast engine to come online…'
                          : 'No events match this filter. Use the Simulator Dock below to send a Stripe, Shopify, or GitHub webhook.'}
                      </td>
                    </tr>
                  ) : (
                    events.map((ev) => {
                      const isSelected = ev.id === selectedEventId;
                      const isChecked = checkedEventIds.has(ev.id);
                      const amountStr = formatCurrency(ev.amount_cents, ev.currency);

                      const subParts = [ev.customer_email, amountStr].filter(
                        (p): p is string => Boolean(p),
                      );

                      return (
                        <tr
                          key={ev.id}
                          onClick={() => handleRowSelect(ev.id)}
                          className={`group cursor-pointer transition-colors ${isSelected ? 'bg-[#EEF4FF]/45' : 'hover:bg-canvas/70'
                            }`}
                        >
                          <td
                            className={`relative w-9 px-3 py-3 ${isSelected
                              ? 'shadow-[inset_3px_0_0_0_#1D4ED8]'
                              : ''
                              }`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              aria-label={`Select event ${ev.external_id ?? ev.id}`}
                              checked={isChecked}
                              onChange={() => toggleCheckRow(ev.id)}
                              className="h-3.5 w-3.5 rounded border-border accent-[#1D4ED8]"
                            />
                          </td>

                          <td className="px-2 py-3 align-middle">
                            <span
                              className={`inline-flex rounded border px-2 py-0.5 text-[11px] font-medium ${sourceBadgeClasses(ev.source_slug)}`}
                            >
                              {sourceLabel(ev.source_slug)}
                            </span>
                          </td>

                          <td className="px-3 py-3 align-middle">
                            <span className="text-[12.5px] font-medium text-ink">
                              {ev.event_type}
                            </span>
                          </td>

                          <td className="px-3 py-3 align-middle">
                            <div className="font-mono text-[12px] text-ink tabular-nums">
                              {truncateId(ev.order_ref ?? ev.external_id ?? ev.id, 18)}
                            </div>
                            {subParts.length > 0 && (
                              <div className="mt-0.5 truncate max-w-[240px] text-[11.5px] text-secondary tabular-nums">
                                {subParts.join(' · ')}
                              </div>
                            )}
                          </td>

                          <td className="px-3 py-3 align-middle">
                            <div className="flex flex-col items-start gap-1">
                              {ev.deliveries.map((del) => {
                                const codeLabel =
                                  del.status === 'delivered'
                                    ? String(del.last_http_status ?? 200)
                                    : del.status === 'retrying'
                                      ? `retry ${formatCountdown(del.next_attempt_at, nowMs) ?? 'due'}`
                                      : del.status === 'in_flight'
                                        ? 'in flight'
                                        : del.status === 'pending'
                                          ? 'queued'
                                          : String(del.last_http_status ?? 'ERR');

                                return (
                                  <span
                                    key={del.id}
                                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10.5px] font-medium tabular-nums ${statusPillClasses(del.status)}`}
                                  >
                                    {del.destination_name}: {codeLabel}
                                  </span>
                                );
                              })}
                              {ev.deliveries.length === 0 && (
                                <span className="text-[11px] text-secondary">No targets</span>
                              )}
                            </div>
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-middle font-mono text-[11.5px] text-secondary tabular-nums">
                            {formatTime(ev.received_at)}
                          </td>

                          <td className="whitespace-nowrap px-3 py-3 align-middle text-right">
                            <span
                              className={`inline-flex rounded border px-2 py-0.5 text-[11px] font-medium ${statusPillClasses(ev.overall_status)}`}
                            >
                              {overallStatusLabel(ev.overall_status)}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </main>

        {/* Desktop Right Inspector */}
        <div className="hidden lg:block lg:sticky lg:top-[58px] lg:h-[calc(100vh-58px-64px)]">
          <EventInspector
            event={fallbackDetailEvent}
            deliveries={detailDeliveries}
            loading={detailLoading}
            nowMs={nowMs}
            onReplayEvent={handleReplayEvent}
            onReplayDelivery={handleReplaySingleDelivery}
          />
        </div>
      </div>

      {/* Mobile / Tablet Inspector Drawer */}
      {mobileInspectorOpen && fallbackDetailEvent && (
        <div className="fixed inset-0 z-40 flex flex-col justify-end bg-ink/25 lg:hidden">
          <div
            className="flex-1"
            onClick={() => setMobileInspectorOpen(false)}
            aria-hidden="true"
          />
          <div className="max-h-[82vh] overflow-hidden rounded-t-lg border-t border-border bg-surface">
            <EventInspector
              event={fallbackDetailEvent}
              deliveries={detailDeliveries}
              loading={detailLoading}
              nowMs={nowMs}
              onReplayEvent={handleReplayEvent}
              onReplayDelivery={handleReplaySingleDelivery}
              onCloseMobile={() => setMobileInspectorOpen(false)}
            />
          </div>
        </div>
      )}

      {/* Bottom Simulator Dock */}
      <SimulatorDock
        destinations={overview?.destinations ?? []}
        onChangeMockMode={handleChangeMockMode}
        onSendSingle={handleSendSingle}
        onSendBurst={handleSendBurst}
      />
    </div>
  );
}
