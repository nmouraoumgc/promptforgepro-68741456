// Offline UI test for the admin overview. Fictional figures only, no network.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { create, act, type ReactTestRenderer } from 'react-test-renderer';
vi.mock('@/i18n/lang', () => ({ useIsEnglish: () => false, isEnglishNow: () => false }));
vi.mock('recharts', () => {
  const Stub = ({ children }: React.PropsWithChildren) => <>{children}</>;
  const Leaf = () => null;
  const AreaChart = ({ children }: React.PropsWithChildren) => <figure data-chart="revenue">{children}</figure>;
  return { ResponsiveContainer: Stub, AreaChart, BarChart: Stub, PieChart: Stub, Pie: Stub, Area: Leaf, Bar: Leaf, Cell: Leaf, XAxis: Leaf, YAxis: Leaf, Tooltip: Leaf, CartesianGrid: Leaf, Legend: Leaf };
});
import { AdminOverview, type AdminMetrics } from '@/components/admin/AdminOverview';

const counts = { total: 100, pro: 3, premium: 1, free: 96, new30d: 5, signupsByMonth: [] };
const base: AdminMetrics = {
  generated_at: '2026-12-09T12:00:00Z', mrr_paid: { EUR: 450 }, mrr_paid_subs: 1, mrr_forecast: { EUR: 900 }, mrr_forecast_subs: 1,
  active_subs: 1, zero_charge_active_subs: 0, revenue_month: { EUR: 450 }, revenue_month_net: { EUR: 450 }, paid_txns_month: 1,
  free_txns_month: 0, revenue_30d: { EUR: 450 }, paid_txns_30d: 1, revenue_all_time: { EUR: 450 }, revenue_all_time_net: { EUR: 450 },
  paid_txns_all_time: 1, refunds_chargebacks_all_time: {}, refunds_chargebacks_count: 0, paying_user_ids: ['u1'],
  revenue_by_month: [], recent_paid: [], completed_txns_all_time: 1, paid_txns: [], discounts: [], discounts_active: 0, discounts_total: 0,
  provider_health: { creem: 'ok' }, financial_data_complete: true, creem_error: null, provider_subscriptions: { creem: 1, creem_active: 1 },
  fees_creem_all_time: {}, fees_creem_month: {}, fees_data_available: false,
  fees_missing_source: 'Creem Transaction API: no platform_fee field',
};

const renderers: ReactTestRenderer[] = [];
async function render(metrics: AdminMetrics) {
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<AdminOverview counts={counts} metrics={metrics} metricsError={null} />); });
  renderers.push(r);
  return r;
}
const strings = (r: ReactTestRenderer) => {
  const out: string[] = [];
  const walk = (n: unknown): void => {
    if (n == null) return;
    if (typeof n === 'string') { out.push(n); return; }
    if (Array.isArray(n)) { n.forEach(walk); return; }
    walk((n as { children?: unknown }).children);
  };
  walk(r.toJSON());
  return out;
};
afterEach(() => { for (const r of renderers.splice(0)) act(() => r.unmount()); });

describe('AdminOverview with Creem metrics', () => {
  it('shows Creem figures and never mentions Paddle', async () => {
    const all = strings(await render(base));
    const text = all.join(' ');
    expect(text).not.toMatch(/Paddle/i);
    expect(text).toMatch(/Fonte: Creem/);
    expect(all.some((s) => /^4,50\s€$/.test(s))).toBe(true);
  });

  it('shows n/d and the permission warning when Creem is unavailable', async () => {
    const all = strings(await render({ ...base, financial_data_complete: false, creem_error: 'no_permission', provider_health: { creem: 'unavailable' }, mrr_paid: {}, revenue_month: {} }));
    const text = all.join(' ');
    expect(all.filter((s) => s === 'n/d').length).toBeGreaterThan(0);
    expect(text).toMatch(/sem permissão de leitura/);
    expect(all.some((s) => /^0,00\s€$/.test(s))).toBe(false);
  });

  it('final review: hides the revenue chart and does not claim there are no sales when Creem is unavailable', async () => {
    const r = await render({ ...base, financial_data_complete: false, creem_error: 'unavailable', provider_health: { creem: 'unavailable' } });
    const text = strings(r).join(' ');
    expect(JSON.stringify(r.toJSON())).not.toContain('"data-chart":"revenue"');
    expect(text).not.toMatch(/Ainda sem transações pagas/);
    expect(text).toMatch(/Dados financeiros da Creem indisponíveis de momento/);
  });

  it('final review: shows the revenue chart when Creem data is complete', async () => {
    const r = await render(base);
    expect(JSON.stringify(r.toJSON())).toContain('"data-chart":"revenue"');
  });

  it('shows Creem fees as n/d and clarifies net is after refunds only when fee field is missing', async () => {
    const all = strings(await render(base));
    const text = all.join(' ');
    expect(text).toMatch(/Taxas Creem/);
    expect(text).toMatch(/Líquido após reembolsos/);
    expect(text).toMatch(/Taxas Creem indisponíveis/);
    expect(text).not.toMatch(/3,?9\s*%/);
  });

  it('shows Creem fee totals when every transaction exposes an explicit fee field', async () => {
    const all = strings(await render({
      ...base,
      fees_data_available: true,
      fees_missing_source: null,
      fees_creem_all_time: { EUR: 114 },
    }));
    const text = all.join(' ');
    expect(text).not.toMatch(/Taxas Creem indisponíveis/);
    expect(all.some((s) => /^1,14\s€$/.test(s))).toBe(true);
  });

  it('distinguishes partial fee coverage from a total schema gap', async () => {
    const all = strings(await render({
      ...base,
      fees_data_available: false,
      fees_missing_source: 'Partial Creem fee fields on transactions; refusing incomplete fee totals (no estimation).',
      fees_creem_all_time: {},
    }));
    const text = all.join(' ');
    expect(text).toMatch(/só algumas transações expõem campo de taxa/);
    expect(text).not.toMatch(/não expõe o campo de comissão/);
  });
});
