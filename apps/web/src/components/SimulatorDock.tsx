'use client';

import type { DestinationDTO, DestinationMockMode, SourceSlug } from '@holdfast/shared';
import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { SIMULATOR_MODES } from '@/lib/format';

interface SimulatorDockProps {
  destinations: DestinationDTO[];
  onChangeMockMode: (destId: string, mode: DestinationMockMode) => Promise<void>;
  onSendSingle: (source: SourceSlug) => Promise<void>;
  onSendBurst: () => Promise<void>;
}

export function SimulatorDock({
  destinations,
  onChangeMockMode,
  onSendSingle,
  onSendBurst,
}: SimulatorDockProps) {
  const [isOpen, setIsOpen] = useState(true);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    if (window.innerWidth < 768) {
      setIsOpen(false);
    }
  }, []);

  const flashStatus = (msg: string) => {
    setStatusMessage(msg);
    setTimeout(() => {
      setStatusMessage((prev) => (prev === msg ? null : prev));
    }, 3000);
  };

  const handleMode = async (dest: DestinationDTO, mode: DestinationMockMode, label: string) => {
    const key = `mode:${dest.id}:${mode}`;
    setPendingAction(key);
    try {
      await onChangeMockMode(dest.id, mode);
      flashStatus(`${dest.name} → ${label}`);
    } finally {
      setPendingAction(null);
    }
  };

  const handleSingle = async (source: SourceSlug, label: string) => {
    setPendingAction(`send:${source}`);
    try {
      await onSendSingle(source);
      flashStatus(`Sent ${label} event`);
    } finally {
      setPendingAction(null);
    }
  };

  const handleBurst = async () => {
    setPendingAction('burst');
    try {
      await onSendBurst();
      flashStatus('Accepted 100 events');
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <div className="sticky bottom-0 z-20 border-t border-border bg-surface">
      <div className="mx-auto max-w-[1600px] px-4 py-2 lg:px-5">
        {/* Header bar (always visible, toggles collapse on mobile / optional on desktop) */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-secondary">
              Simulator Dock (Test Bench)
            </span>
            {statusMessage && (
              <span className="font-mono text-[11px] text-[#15803D]">{statusMessage}</span>
            )}
          </div>

          <button
            type="button"
            onClick={() => setIsOpen((open) => !open)}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-secondary hover:bg-canvas hover:text-ink"
          >
            {isOpen ? (
              <>
                Hide <ChevronDown className="h-3.5 w-3.5" />
              </>
            ) : (
              <>
                Show <ChevronUp className="h-3.5 w-3.5" />
              </>
            )}
          </button>
        </div>

        {isOpen && (
          <div className="mt-2 flex flex-col gap-2.5 pb-1 xl:flex-row xl:items-center xl:justify-between">
            {/* Destination mode toggles */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {destinations.map((dest) => {
                const effectiveMode: DestinationMockMode =
                  dest.mock_mode === 'none' ? 'ok' : dest.mock_mode;

                return (
                  <div key={dest.id} className="flex items-center gap-2">
                    <span className="text-[12px] font-medium text-secondary">
                      {dest.name}:
                    </span>
                    {!dest.enabled ? (
                      <span className="inline-flex items-center gap-1.5 rounded border border-border bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-secondary">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#A19E95]" />
                        Disabled
                      </span>
                    ) : dest.mock_mode === 'none' && !dest.target_url.includes('/mock/') ? (
                      <span className="inline-flex items-center gap-1.5 rounded border border-border bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-secondary">
                        External URL
                      </span>
                    ) : (
                      <div className="flex items-center gap-1">
                        {SIMULATOR_MODES.map((item) => {
                          const isActive = effectiveMode === item.mode;
                          const isPending = pendingAction === `mode:${dest.id}:${item.mode}`;
                          return (
                            <button
                              key={item.mode}
                              type="button"
                              disabled={pendingAction !== null}
                              onClick={() => handleMode(dest, item.mode, item.label)}
                              className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[11.5px] font-medium transition-colors disabled:opacity-60 ${isActive
                                ? item.activeClass
                                : 'border-border bg-surface text-ink hover:bg-canvas'
                                }`}
                            >
                              {item.label}
                              {isPending ? (
                                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              ) : isActive ? (
                                <span className={`h-1.5 w-1.5 rounded-full ${item.dotClass}`} />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Trigger events & burst */}
            <div className="flex flex-wrap items-center gap-2 xl:border-l xl:border-border xl:pl-4">
              <span className="text-[12px] font-medium text-secondary">
                Trigger Fake Events:
              </span>
              {(
                [
                  { slug: 'stripe', label: 'Send Stripe' },
                  { slug: 'shopify', label: 'Send Shopify' },
                  { slug: 'github', label: 'Send GitHub' },
                ] as const
              ).map((src) => (
                <button
                  key={src.slug}
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={() => handleSingle(src.slug, src.label.replace('Send ', ''))}
                  className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink transition-colors hover:bg-canvas disabled:opacity-60"
                >
                  {pendingAction === `send:${src.slug}` && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  {src.label}
                </button>
              ))}

              <button
                type="button"
                disabled={pendingAction !== null}
                onClick={handleBurst}
                className="inline-flex items-center gap-1.5 rounded bg-[#161614] px-3 py-1 text-[11.5px] font-medium text-white transition-colors hover:bg-[#2c2c28] disabled:opacity-60"
              >
                {pendingAction === 'burst' && <Loader2 className="h-3 w-3 animate-spin" />}
                Burst 100 Events
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
