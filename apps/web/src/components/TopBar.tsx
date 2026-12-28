'use client';

import type { DestinationDTO } from '@holdfast/shared';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { formatMockModeLabel } from '@/lib/format';

interface TopBarProps {
  activeTab: 'events' | 'destinations';
  destinations: DestinationDTO[];
  engineOffline?: boolean;
}

function destinationDotColor(dest: DestinationDTO): string {
  if (!dest.enabled) return 'bg-[#A19E95]';
  if (dest.health_state === 'outage') return 'bg-[#B91C1C]';
  if (dest.health_state === 'degraded' || dest.mock_mode === 'slow') return 'bg-[#B45309]';
  if (dest.mock_mode === 'fail_500' || dest.mock_mode === 'timeout') return 'bg-[#B91C1C]';
  return 'bg-[#15803D]';
}

function destinationSubtext(dest: DestinationDTO): string {
  if (!dest.enabled) return 'Disabled';
  if (dest.health_state === 'outage') {
    const dl = dest.dead_letter_count ?? 0;
    return dl > 0 ? `Outage · ${dl} dead letter` : 'Outage';
  }
  if (dest.health_state === 'degraded') {
    return `Degraded (${dest.consecutive_failures} fail)`;
  }
  const inFlight = dest.in_flight_count ?? 0;
  if (dest.mock_mode === 'slow') {
    return inFlight > 0 ? `Slow · ${inFlight} in flight` : 'Slow mode';
  }
  if (dest.mock_mode === 'fail_500' || dest.mock_mode === 'timeout') {
    return `${formatMockModeLabel(dest.mock_mode)} mode`;
  }
  return inFlight > 0 ? `Healthy · ${inFlight} in flight` : 'Healthy';
}

export function TopBar({ activeTab, destinations, engineOffline = false }: TopBarProps) {
  const [clock, setClock] = useState<string>('');

  useEffect(() => {
    const update = () => {
      setClock(
        new Date().toLocaleTimeString([], {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
      );
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-surface">
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 lg:px-5 lg:py-0 lg:min-h-[58px]">
        {/* Left: Wordmark + Navigation tabs */}
        <div className="flex items-center gap-6">
          <Link
            href="/"
            className="text-[15px] font-bold tracking-[0.08em] text-ink"
          >
            HOLDFAST
          </Link>

          <nav className="flex items-center gap-5" aria-label="Primary">
            <Link
              href="/"
              className={`relative py-2 lg:py-[18px] text-[13px] font-medium transition-colors ${
                activeTab === 'events'
                  ? 'text-ink'
                  : 'text-secondary hover:text-ink'
              }`}
            >
              Events
              {activeTab === 'events' && (
                <span className="absolute inset-x-0 bottom-0 h-[2px] bg-ink" />
              )}
            </Link>
            <Link
              href="/destinations"
              className={`relative py-2 lg:py-[18px] text-[13px] font-medium transition-colors ${
                activeTab === 'destinations'
                  ? 'text-ink'
                  : 'text-secondary hover:text-ink'
              }`}
            >
              Destinations
              {activeTab === 'destinations' && (
                <span className="absolute inset-x-0 bottom-0 h-[2px] bg-ink" />
              )}
            </Link>
          </nav>
        </div>

        {/* Right: Live destination health cards + clock */}
        <div className="flex flex-wrap items-center gap-2">
          {destinations.map((dest) => (
            <div
              key={dest.id}
              className="flex flex-col justify-center rounded border border-border bg-canvas/60 px-2.5 py-1 min-w-[126px]"
            >
              <span className="text-[11px] font-semibold leading-tight text-ink">
                {dest.name}
              </span>
              <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] leading-tight text-secondary tabular-nums">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${destinationDotColor(dest)}`}
                />
                <span className="truncate">{destinationSubtext(dest)}</span>
              </span>
            </div>
          ))}

          {engineOffline && (
            <span className="rounded border border-[#F3CECE] bg-[#FDF2F2] px-2 py-1 text-[11px] font-medium text-[#B91C1C]">
              Engine offline
            </span>
          )}

          <div className="ml-1 hidden h-6 w-px bg-border sm:block" />

          <span className="font-mono text-[12px] text-secondary tabular-nums">
            {clock || '--:--:--'}
          </span>
        </div>
      </div>
    </header>
  );
}
