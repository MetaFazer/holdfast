'use client';

import {
  DESTINATION_MOCK_MODES,
  SOURCE_SLUGS,
  type DestinationDTO,
  type DestinationMockMode,
  type SourceSlug,
} from '@holdfast/shared';
import { Check, Copy, Pencil, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  createDestination,
  ENGINE_URL,
  fetchDestinations,
  updateDestination,
} from '@/lib/api';
import { formatMockModeLabel, sourceBadgeClasses, sourceLabel } from '@/lib/format';
import { TopBar } from './TopBar';

function buildCurlSnippet(source: SourceSlug): string {
  const url = `${ENGINE_URL}/ingest/${source}`;
  if (source === 'stripe') {
    return `curl -X POST ${url} \\
  -H "Content-Type: application/json" \\
  -d '{"id":"evt_test_001","type":"payment_intent.succeeded","data":{"object":{"amount":4900,"currency":"usd","receipt_email":"riya@copperline.store","metadata":{"order_ref":"ORD-10501"}}}}'`;
  }
  if (source === 'shopify') {
    return `curl -X POST ${url} \\
  -H "Content-Type: application/json" \\
  -H "X-Shopify-Topic: orders/paid" \\
  -H "X-Shopify-Webhook-Id: shp_test_001" \\
  -d '{"name":"#10501","email":"maya@example.com","total_price":"79.50","currency":"USD"}'`;
  }
  return `curl -X POST ${url} \\
  -H "Content-Type: application/json" \\
  -H "X-GitHub-Event: pull_request" \\
  -H "X-GitHub-Delivery: gh_test_001" \\
  -d '{"action":"opened","repository":{"full_name":"copperline/storefront"},"pull_request":{"number":214,"html_url":"https://github.com/copperline/storefront/pull/214"}}'`;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

interface FormState {
  id: string | null;
  name: string;
  slug: string;
  slugTouched: boolean;
  target_url: string;
  timeout_ms: string;
  max_concurrency: string;
  mock_mode: DestinationMockMode;
  subscribed_source_slugs: string[];
}

function emptyForm(): FormState {
  return {
    id: null,
    name: '',
    slug: '',
    slugTouched: false,
    target_url: '',
    timeout_ms: '5000',
    max_concurrency: '4',
    mock_mode: 'none',
    subscribed_source_slugs: ['stripe', 'shopify'],
  };
}

function formFromDestination(dest: DestinationDTO): FormState {
  return {
    id: dest.id,
    name: dest.name,
    slug: dest.slug,
    slugTouched: true,
    target_url: dest.target_url,
    timeout_ms: String(dest.timeout_ms),
    max_concurrency: String(dest.max_concurrency),
    mock_mode: dest.mock_mode,
    subscribed_source_slugs: [...dest.subscribed_source_slugs],
  };
}

export function DestinationsView() {
  const [destinations, setDestinations] = useState<DestinationDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [activeCurlSource, setActiveCurlSource] = useState<SourceSlug>('stripe');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await fetchDestinations();
      setDestinations(data.destinations);
      setOffline(false);
      setErrorBanner(null);
    } catch (err) {
      setOffline(true);
      setErrorBanner(
        err instanceof Error
          ? `Cannot reach engine at ${ENGINE_URL}: ${err.message}`
          : `Cannot reach engine at ${ENGINE_URL}`,
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 3000);
    return () => clearInterval(timer);
  }, [refresh]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleToggleEnabled = async (dest: DestinationDTO) => {
    setTogglingId(dest.id);
    try {
      await updateDestination(dest.id, { enabled: !dest.enabled });
      await refresh();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to update destination');
    } finally {
      setTogglingId(null);
    }
  };

  const openCreate = () => {
    setFormError(null);
    setForm(emptyForm());
  };

  const openEdit = (dest: DestinationDTO) => {
    setFormError(null);
    setForm(formFromDestination(dest));
  };

  const toggleSourceSubscription = (slug: string) => {
    setForm((prev) => {
      if (!prev) return prev;
      const exists = prev.subscribed_source_slugs.includes(slug);
      return {
        ...prev,
        subscribed_source_slugs: exists
          ? prev.subscribed_source_slugs.filter((s) => s !== slug)
          : [...prev.subscribed_source_slugs, slug],
      };
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setFormError(null);

    const timeoutMs = Number.parseInt(form.timeout_ms, 10);
    const maxConcurrency = Number.parseInt(form.max_concurrency, 10);

    if (!form.name.trim()) {
      setFormError('Destination name is required.');
      return;
    }
    if (!form.id && !/^[a-z0-9-]{2,64}$/.test(form.slug.trim())) {
      setFormError('Slug must be 2–64 lowercase letters, numbers, or hyphens.');
      return;
    }
    try {
      new URL(form.target_url.trim());
    } catch {
      setFormError('Enter a valid target URL (including http:// or https://).');
      return;
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
      setFormError('Timeout must be between 500 and 30,000 ms.');
      return;
    }
    if (!Number.isFinite(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 50) {
      setFormError('Max concurrency must be between 1 and 50.');
      return;
    }

    setSaving(true);
    try {
      if (form.id) {
        await updateDestination(form.id, {
          name: form.name.trim(),
          target_url: form.target_url.trim(),
          timeout_ms: timeoutMs,
          max_concurrency: maxConcurrency,
          mock_mode: form.mock_mode,
          subscribed_source_slugs: form.subscribed_source_slugs,
        });
      } else {
        await createDestination({
          slug: form.slug.trim(),
          name: form.name.trim(),
          target_url: form.target_url.trim(),
          timeout_ms: timeoutMs,
          max_concurrency: maxConcurrency,
          mock_mode: form.mock_mode,
          subscribed_source_slugs: form.subscribed_source_slugs,
          enabled: true,
        });
      }
      setForm(null);
      await refresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save destination');
    } finally {
      setSaving(false);
    }
  };

  const curlSnippet = buildCurlSnippet(activeCurlSource);

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <TopBar
        activeTab="destinations"
        destinations={destinations}
        engineOffline={offline}
      />

      <main className="mx-auto w-full max-w-[1600px] flex-1 space-y-5 p-4 lg:p-5">
        {errorBanner && (
          <div className="rounded-md border border-[#F3CECE] bg-[#FDF2F2] px-3.5 py-2.5 text-[12.5px] text-[#B91C1C]">
            {errorBanner}
          </div>
        )}

        {/* Inbound Ingest Endpoints */}
        <section className="rounded-md border border-border bg-surface p-4 lg:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <p className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-secondary">
                Inbound Ingest Endpoints
              </p>
              <p className="mt-1 text-[13px] text-secondary">
                Send real or test webhooks to these URLs. Each accepted request commits to
                PostgreSQL with all fan-out rows before returning <code className="font-mono text-[12px] text-ink">202 Accepted</code>.
              </p>
            </div>
          </div>

          <div className="mt-4 grid gap-2.5 md:grid-cols-3">
            {SOURCE_SLUGS.map((slug) => {
              const url = `${ENGINE_URL}/ingest/${slug}`;
              const isCopied = copiedKey === `url:${slug}`;
              return (
                <div
                  key={slug}
                  className="flex items-center justify-between gap-2 rounded border border-border bg-canvas px-3 py-2"
                >
                  <div className="min-w-0">
                    <span
                      className={`inline-flex rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${sourceBadgeClasses(slug)}`}
                    >
                      {sourceLabel(slug)}
                    </span>
                    <p className="mt-1 truncate font-mono text-[11.5px] text-ink tabular-nums" title={url}>
                      {url}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(`url:${slug}`, url)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-surface px-2 py-1 text-[11px] font-medium text-ink hover:bg-border/30"
                  >
                    {isCopied ? (
                      <>
                        <Check className="h-3 w-3 text-[#15803D]" strokeWidth={1.75} />
                        Copied
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3 text-secondary" strokeWidth={1.75} />
                        Copy
                      </>
                    )}
                  </button>
                </div>
              );
            })}
          </div>

          {/* Copyable curl snippet */}
          <div className="mt-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center rounded border border-border bg-canvas p-0.5">
                {SOURCE_SLUGS.map((slug) => (
                  <button
                    key={slug}
                    type="button"
                    onClick={() => setActiveCurlSource(slug)}
                    className={`rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                      activeCurlSource === slug
                        ? 'border border-border bg-surface text-ink'
                        : 'border border-transparent text-secondary hover:text-ink'
                    }`}
                  >
                    {sourceLabel(slug)} curl
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => copyText('curl', curlSnippet)}
                className="inline-flex items-center gap-1.5 rounded border border-border bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-canvas"
              >
                {copiedKey === 'curl' ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#15803D]" strokeWidth={1.75} />
                    Copied snippet
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-secondary" strokeWidth={1.75} />
                    Copy curl
                  </>
                )}
              </button>
            </div>

            <pre className="overflow-x-auto rounded-md border border-border bg-canvas p-3 font-mono text-[11.5px] leading-relaxed text-ink">
              {curlSnippet}
            </pre>
          </div>
        </section>

        {/* Destinations header + table/cards */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-[16px] font-semibold text-ink">
                Destinations
                <span className="ml-2 font-mono text-[12.5px] font-normal text-secondary tabular-nums">
                  ({destinations.length})
                </span>
              </h1>
              <p className="text-[12.5px] text-secondary">
                Each destination has an independent in-flight concurrency cap and outage circuit.
              </p>
            </div>

            <button
              type="button"
              onClick={openCreate}
              className="inline-flex items-center gap-1.5 rounded bg-[#1D4ED8] px-3 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:bg-[#1E40AF]"
            >
              <Plus className="h-4 w-4" strokeWidth={1.75} />
              Add Destination
            </button>
          </div>

          {loading && destinations.length === 0 ? (
            <div className="rounded-md border border-border bg-surface p-8 text-center text-[13px] text-secondary">
              Loading destinations…
            </div>
          ) : destinations.length === 0 ? (
            <div className="rounded-md border border-border bg-surface p-8 text-center text-[13px] text-secondary">
              No destinations configured yet. Add a custom webhook endpoint or run{' '}
              <code className="font-mono text-ink">npm run seed</code>.
            </div>
          ) : (
            <div className="grid gap-3 xl:grid-cols-2">
              {destinations.map((dest) => {
                const healthBadge = !dest.enabled
                  ? { label: 'Disabled', cls: 'bg-[#F3F2EE] text-[#68665E] border-[#DDD9D1]', dot: 'bg-[#A19E95]' }
                  : dest.health_state === 'outage'
                    ? { label: 'Outage', cls: 'bg-[#FDF2F2] text-[#B91C1C] border-[#F3CECE]', dot: 'bg-[#B91C1C]' }
                    : dest.health_state === 'degraded'
                      ? { label: `Degraded (${dest.consecutive_failures})`, cls: 'bg-[#FDF6E9] text-[#B45309] border-[#F2D9AE]', dot: 'bg-[#B45309]' }
                      : { label: 'Healthy', cls: 'bg-[#EEF7F1] text-[#15803D] border-[#CBE7D3]', dot: 'bg-[#15803D]' };

                return (
                  <div
                    key={dest.id}
                    className={`rounded-md border border-border bg-surface p-4 transition-opacity ${
                      dest.enabled ? '' : 'opacity-80'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-[14.5px] font-semibold text-ink">
                            {dest.name}
                          </h2>
                          <span className="font-mono text-[11px] text-secondary">
                            {dest.slug}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums ${healthBadge.cls}`}
                          >
                            <span className={`h-1.5 w-1.5 rounded-full ${healthBadge.dot}`} />
                            {healthBadge.label}
                          </span>
                        </div>

                        <div className="mt-1.5 flex items-center gap-1.5 min-w-0">
                          <span
                            className="truncate font-mono text-[11.5px] text-secondary"
                            title={dest.target_url}
                          >
                            {dest.target_url}
                          </span>
                          <button
                            type="button"
                            onClick={() => copyText(`dest:${dest.id}`, dest.target_url)}
                            aria-label={`Copy target URL for ${dest.name}`}
                            className="rounded p-1 text-secondary hover:bg-canvas hover:text-ink"
                          >
                            {copiedKey === `dest:${dest.id}` ? (
                              <Check className="h-3 w-3 text-[#15803D]" strokeWidth={1.75} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => openEdit(dest)}
                          className="inline-flex items-center gap-1 rounded border border-border bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-canvas"
                        >
                          <Pencil className="h-3 w-3 text-secondary" strokeWidth={1.75} />
                          Edit
                        </button>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={dest.enabled}
                          disabled={togglingId === dest.id}
                          onClick={() => handleToggleEnabled(dest)}
                          className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                            dest.enabled
                              ? 'border-[#CBE7D3] bg-[#EEF7F1] text-[#15803D] hover:bg-[#E1F1E6]'
                              : 'border-border bg-canvas text-secondary hover:text-ink'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              dest.enabled ? 'bg-[#15803D]' : 'bg-[#A19E95]'
                            }`}
                          />
                          {dest.enabled ? 'Enabled' : 'Disabled'}
                        </button>
                      </div>
                    </div>

                    {/* Metadata grid */}
                    <div className="mt-4 grid grid-cols-2 gap-3 border-t border-border pt-3 sm:grid-cols-4">
                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-[0.07em] text-secondary">
                          Subscribed Sources
                        </p>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {dest.subscribed_source_slugs.length > 0 ? (
                            dest.subscribed_source_slugs.map((slug) => (
                              <span
                                key={slug}
                                className={`rounded border px-1.5 py-0.5 text-[10.5px] font-medium ${sourceBadgeClasses(slug)}`}
                              >
                                {sourceLabel(slug)}
                              </span>
                            ))
                          ) : (
                            <span className="text-[11.5px] text-secondary">None</span>
                          )}
                        </div>
                      </div>

                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-[0.07em] text-secondary">
                          Timeout
                        </p>
                        <p className="mt-1 font-mono text-[12.5px] text-ink tabular-nums">
                          {dest.timeout_ms.toLocaleString()} ms
                        </p>
                      </div>

                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-[0.07em] text-secondary">
                          Max Concurrency
                        </p>
                        <p className="mt-1 font-mono text-[12.5px] text-ink tabular-nums">
                          {dest.max_concurrency}
                          <span className="ml-1 text-[11px] text-secondary">
                            ({dest.in_flight_count ?? 0} live)
                          </span>
                        </p>
                      </div>

                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-[0.07em] text-secondary">
                          Mode
                        </p>
                        <p className="mt-1 font-mono text-[12px] text-ink">
                          {dest.mock_mode === 'none'
                            ? 'external'
                            : `${dest.mock_mode} (${formatMockModeLabel(dest.mock_mode)})`}
                        </p>
                      </div>
                    </div>

                    {/* Queue breakdown */}
                    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2.5 font-mono text-[11px] text-secondary tabular-nums">
                      <span>
                        Delivered:{' '}
                        <strong className="font-medium text-[#15803D]">
                          {dest.delivered_count ?? 0}
                        </strong>
                      </span>
                      <span>
                        Retrying:{' '}
                        <strong className="font-medium text-[#B45309]">
                          {dest.retrying_count ?? 0}
                        </strong>
                      </span>
                      <span>
                        Pending:{' '}
                        <strong className="font-medium text-ink">
                          {dest.pending_count ?? 0}
                        </strong>
                      </span>
                      <span>
                        Dead letter:{' '}
                        <strong className="font-medium text-[#B91C1C]">
                          {dest.dead_letter_count ?? 0}
                        </strong>
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </main>

      {/* Add / Edit Destination Modal */}
      {form && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={form.id ? 'Edit destination' : 'Add destination'}
        >
          <div className="w-full max-w-[520px] rounded-md border border-border bg-surface">
            <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
              <h2 className="text-[14.5px] font-semibold text-ink">
                {form.id ? 'Edit Destination' : 'Add Custom Destination'}
              </h2>
              <button
                type="button"
                onClick={() => setForm(null)}
                aria-label="Close modal"
                className="rounded p-1 text-secondary hover:bg-canvas hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4 px-5 py-4">
              {formError && (
                <div className="rounded border border-[#F3CECE] bg-[#FDF2F2] px-3 py-2 text-[12px] text-[#B91C1C]">
                  {formError}
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[11.5px] font-medium text-secondary">Name</span>
                  <input
                    type="text"
                    required
                    value={form.name}
                    onChange={(e) => {
                      const name = e.target.value;
                      setForm((prev) =>
                        prev
                          ? {
                              ...prev,
                              name,
                              slug: prev.slugTouched ? prev.slug : slugify(name),
                            }
                          : prev,
                      );
                    }}
                    placeholder="Billing Worker"
                    className="mt-1 h-9 w-full rounded border border-border bg-surface px-2.5 text-[13px] text-ink focus:border-[#1D4ED8] focus:outline-none"
                  />
                </label>

                <label className="block">
                  <span className="text-[11.5px] font-medium text-secondary">Slug</span>
                  <input
                    type="text"
                    required
                    disabled={form.id !== null}
                    value={form.slug}
                    onChange={(e) =>
                      setForm((prev) =>
                        prev ? { ...prev, slug: e.target.value, slugTouched: true } : prev,
                      )
                    }
                    placeholder="billing-worker"
                    className="mt-1 h-9 w-full rounded border border-border bg-surface px-2.5 font-mono text-[12.5px] text-ink disabled:bg-canvas disabled:text-secondary focus:border-[#1D4ED8] focus:outline-none"
                  />
                </label>
              </div>

              <label className="block">
                <span className="text-[11.5px] font-medium text-secondary">Target URL</span>
                <input
                  type="url"
                  required
                  value={form.target_url}
                  onChange={(e) =>
                    setForm((prev) => (prev ? { ...prev, target_url: e.target.value } : prev))
                  }
                  placeholder="https://webhook.site/your-endpoint"
                  className="mt-1 h-9 w-full rounded border border-border bg-surface px-2.5 font-mono text-[12px] text-ink focus:border-[#1D4ED8] focus:outline-none"
                />
              </label>

              <div>
                <span className="text-[11.5px] font-medium text-secondary">Subscribed Sources</span>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {SOURCE_SLUGS.map((slug) => {
                    const checked = form.subscribed_source_slugs.includes(slug);
                    return (
                      <button
                        key={slug}
                        type="button"
                        onClick={() => toggleSourceSubscription(slug)}
                        className={`rounded border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                          checked
                            ? sourceBadgeClasses(slug)
                            : 'border-border bg-surface text-secondary hover:text-ink'
                        }`}
                      >
                        {sourceLabel(slug)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <label className="block">
                  <span className="text-[11.5px] font-medium text-secondary">Timeout (ms)</span>
                  <input
                    type="number"
                    min={500}
                    max={30000}
                    step={100}
                    value={form.timeout_ms}
                    onChange={(e) =>
                      setForm((prev) => (prev ? { ...prev, timeout_ms: e.target.value } : prev))
                    }
                    className="mt-1 h-9 w-full rounded border border-border bg-surface px-2.5 font-mono text-[12.5px] text-ink tabular-nums focus:border-[#1D4ED8] focus:outline-none"
                  />
                </label>

                <label className="block">
                  <span className="text-[11.5px] font-medium text-secondary">Max Concurrency</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={form.max_concurrency}
                    onChange={(e) =>
                      setForm((prev) =>
                        prev ? { ...prev, max_concurrency: e.target.value } : prev,
                      )
                    }
                    className="mt-1 h-9 w-full rounded border border-border bg-surface px-2.5 font-mono text-[12.5px] text-ink tabular-nums focus:border-[#1D4ED8] focus:outline-none"
                  />
                </label>

                <label className="block">
                  <span className="text-[11.5px] font-medium text-secondary">Mock Mode</span>
                  <select
                    value={form.mock_mode}
                    onChange={(e) =>
                      setForm((prev) =>
                        prev
                          ? { ...prev, mock_mode: e.target.value as DestinationMockMode }
                          : prev,
                      )
                    }
                    className="mt-1 h-9 w-full rounded border border-border bg-surface px-2 font-mono text-[12px] text-ink focus:border-[#1D4ED8] focus:outline-none"
                  >
                    {DESTINATION_MOCK_MODES.map((m) => (
                      <option key={m} value={m}>
                        {m === 'none' ? 'none (external)' : m}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="flex items-center justify-end gap-2 border-t border-border pt-3.5">
                <button
                  type="button"
                  onClick={() => setForm(null)}
                  className="rounded border border-border bg-surface px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-canvas"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded bg-[#1D4ED8] px-3.5 py-1.5 text-[12.5px] font-medium text-white hover:bg-[#1E40AF] disabled:opacity-50"
                >
                  {saving ? 'Saving…' : form.id ? 'Save Changes' : 'Create Destination'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
