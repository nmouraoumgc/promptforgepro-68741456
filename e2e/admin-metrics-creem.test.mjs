import test from 'node:test';
import assert from 'node:assert/strict';
import { loadEdge } from './helpers/edgeHarness.mjs';

const mod = await loadEdge('supabase/functions/_shared/adminMetrics.ts', { exportedModule: true });
const now = new Date('2026-12-15T12:00:00Z');
const products = {
  prod_m: { id: 'prod_m', price: 900, currency: 'EUR', recurring_interval: 'month', recurring_interval_count: 1 },
  prod_a: { id: 'prod_a', price: 9000, currency: 'EUR', recurring_interval: 'year', recurring_interval_count: 1 },
  prod_p: { id: 'prod_p', price: 1900, currency: 'EUR', recurring_interval: null },
};
const noLinks = { bySubscription: {}, byCustomer: {}, byOrder: {} };
// The module runs in its own VM realm: round-trip through JSON so deepStrictEqual compares plain objects.
const run = (input) => JSON.parse(JSON.stringify(mod.computeAdminMetrics({ subs: [], txns: [], discounts: [], products, links: noLinks, ...input }, now)));
const dec = '2026-12-05T10:00:00Z';
const txn = (o) => ({ object: 'transaction', currency: 'EUR', status: 'paid', created_at: dec, ...o });
const sub = (o) => ({ object: 'subscription', status: 'active', customer: 'cus_x', canceled_at: null, ...o });

test('FOUNDER50 first month counts what was actually paid', () => {
  const m = run({
    subs: [sub({ id: 'sub_f', product: 'prod_m', last_transaction: { amount_paid: 450 } })],
    txns: [txn({ id: 't1', type: 'invoice', subscription: 'sub_f', amount: 900, amount_paid: 450, discount_amount: 450 })],
  });
  assert.deepEqual(m.mrr_paid, { EUR: 450 });
  assert.deepEqual(m.mrr_forecast, { EUR: 900 });
  assert.deepEqual(m.revenue_month, { EUR: 450 });
});

test('annual plan is normalised to monthly', () => {
  const m = run({ subs: [sub({ id: 'sub_a', product: { id: 'prod_a' }, last_transaction: { amount_paid: 9000 } })] });
  assert.deepEqual(m.mrr_paid, { EUR: 750 });
});

test('refund and chargeback leave gross, reduce net and drop the payer', () => {
  const m = run({
    txns: [
      txn({ id: 't1', type: 'payment', order: 'ord_1', customer: 'cus_1', amount: 1900, amount_paid: 1900, status: 'refunded', refunded_amount: 1900 }),
      txn({ id: 't2', type: 'invoice', subscription: 'sub_c', amount: 900, amount_paid: 900, status: 'chargedBack' }),
    ],
    links: { bySubscription: {}, byCustomer: {}, byOrder: { ord_1: 'u1' } },
  });
  assert.deepEqual(m.revenue_all_time, { EUR: 2800 });
  assert.deepEqual(m.revenue_all_time_net, { EUR: 0 });
  assert.equal(m.refunds_chargebacks_count, 2);
  assert.ok(!m.paying_user_ids.includes('u1'));
});

test('scheduled cancel stays in paid MRR but leaves the forecast', () => {
  const m = run({ subs: [sub({ id: 'sub_s', status: 'scheduled_cancel', product: 'prod_m', last_transaction: { amount_paid: 900 } })] });
  assert.deepEqual(m.mrr_paid, { EUR: 900 });
  assert.deepEqual(m.mrr_forecast, {});
});

test('timestamps in seconds, milliseconds and ISO land in the right month', () => {
  const m = run({
    txns: [1793700000, 1793700000000, '2026-11-03T10:00:00Z'].map((c, i) =>
      txn({ id: 'ts' + i, type: 'payment', amount: 100, amount_paid: 100, created_at: c })),
  });
  assert.deepEqual(m.revenue_by_month.find((r) => r.month === '2026-11').amounts, { EUR: 300 });
  assert.equal(mod.toDate(1793700000).toISOString(), '2026-11-03T10:00:00.000Z');
});

test('unlinked customer counts in revenue but not as payer', () => {
  const m = run({ txns: [txn({ id: 't1', type: 'payment', order: 'ord_x', customer: 'cus_x', amount: 1900, amount_paid: 1900 })] });
  assert.deepEqual(m.revenue_30d, { EUR: 1900 });
  assert.deepEqual(m.paying_user_ids, []);
});

test('linked Packs buyer and paid subscriber count as payers', () => {
  const m = run({
    subs: [sub({ id: 'sub_p', product: 'prod_m', customer: { id: 'cus_s' }, last_transaction: { amount_paid: 900 } })],
    txns: [txn({ id: 't1', type: 'payment', order: 'ord_2', customer: 'cus_b', amount: 1900, amount_paid: 1900 })],
    links: { bySubscription: { sub_p: 'u_sub' }, byCustomer: {}, byOrder: { ord_2: 'u_buy' } },
  });
  assert.deepEqual([...m.paying_user_ids].sort(), ['u_buy', 'u_sub']);
});

test('zero-value invoice is completed but not paid', () => {
  const m = run({ txns: [txn({ id: 't0', type: 'invoice', subscription: 'sub_z', amount: 900, amount_paid: 0 })] });
  assert.equal(m.free_txns_month, 1);
  assert.equal(m.paid_txns_all_time, 0);
  assert.equal(m.completed_txns_all_time, 1);
});

test('first invoice is new, later ones are renewals', () => {
  const m = run({
    txns: [
      txn({ id: 'oct', type: 'invoice', subscription: 'sub_x', amount: 900, amount_paid: 900, created_at: '2026-10-05T10:00:00Z' }),
      txn({ id: 'nov', type: 'invoice', subscription: 'sub_x', amount: 900, amount_paid: 900, created_at: '2026-11-05T10:00:00Z' }),
      txn({ id: 'pk', type: 'payment', amount: 1900, amount_paid: 1900, created_at: '2026-09-05T10:00:00Z' }),
    ],
  });
  assert.deepEqual(m.paid_txns.map((t) => t.origin), ['subscription_recurring', 'subscription_new', 'one_time']);
});

test('discounts map Creem fields', () => {
  const m = run({
    discounts: [{ id: 'dis_1', code: 'FOUNDER50', type: 'percentage', percentage: 50, duration: 'once', max_redemptions: 50,
      expiry_date: '2026-12-31T23:59:59Z', status: 'active', created_at: '2026-11-27T10:00:00Z' }],
  });
  const d = m.discounts[0];
  assert.deepEqual(
    { code: d.code, amount: d.amount, recur: d.recur, usage_limit: d.usage_limit, times_used: d.times_used, status: d.status },
    { code: 'FOUNDER50', amount: '50', recur: false, usage_limit: 50, times_used: null, status: 'active' });
  assert.equal(m.discounts_active, 1);
});

test('pending and declined transactions are ignored', () => {
  const m = run({ txns: ['pending', 'declined', 'void'].map((s, i) => txn({ id: 'x' + i, type: 'payment', amount: 1900, amount_paid: 1900, status: s })) });
  assert.equal(m.completed_txns_all_time, 0);
  assert.deepEqual(m.revenue_all_time, {});
});

test('final review: transaction without a valid date is skipped instead of throwing', () => {
  const m = run({ txns: [txn({ id: 'bad', type: 'payment', amount_paid: 1900, created_at: undefined }), txn({ id: 'ok', type: 'payment', amount_paid: 1900 })] });
  assert.equal(m.paid_txns_all_time, 1);
  assert.deepEqual(m.revenue_all_time, { EUR: 1900 });
});

test('final review: refunded or charged back without refunded_amount counts the full value', () => {
  const m = run({
    txns: [
      txn({ id: 'r1', type: 'payment', order: 'ord_1', amount_paid: 1900, status: 'refunded', refunded_amount: null }),
      txn({ id: 'c1', type: 'payment', amount_paid: 900, status: 'chargedBack', refunded_amount: 0 }),
      txn({ id: 'p1', type: 'payment', amount_paid: 1000, status: 'partialRefund', refunded_amount: 300 }),
    ],
    links: { bySubscription: {}, byCustomer: {}, byOrder: { ord_1: 'u1' } },
  });
  assert.equal(m.refunds_chargebacks_count, 3);
  assert.deepEqual(m.refunds_chargebacks_all_time, { EUR: 3100 });
  assert.deepEqual(m.revenue_all_time_net, { EUR: 700 });
  assert.deepEqual(m.paying_user_ids, []);
});

test('final review: subscription given as an object is normalised to its id', () => {
  const m = run({
    txns: [
      txn({ id: 'i1', type: 'invoice', subscription: { id: 'sub_o' }, amount_paid: 900, created_at: '2026-11-05T10:00:00Z' }),
      txn({ id: 'i2', type: 'invoice', subscription: { id: 'sub_o' }, amount_paid: 900 }),
    ],
    links: { bySubscription: { sub_o: 'u9' }, byCustomer: {}, byOrder: {} },
  });
  const byId = Object.fromEntries(m.paid_txns.map((t) => [t.id, t]));
  assert.equal(byId.i1.origin, 'subscription_new');
  assert.equal(byId.i2.origin, 'subscription_recurring');
  assert.equal(byId.i2.subscription_id, 'sub_o');
  assert.equal(m.recent_paid.find((t) => t.id === 'i2').user_id, 'u9');
});

test('final review: discount expiry in Unix seconds is converted', () => {
  const m = run({ discounts: [{ id: 'd1', code: 'X', type: 'fixed', amount: 500, duration: 'once', status: 'active', expiry_date: 1798761600, created_at: 1795000000 }] });
  assert.equal(m.discounts[0].expires_at, '2027-01-01T00:00:00.000Z');
  assert.equal(m.discounts_active, 1);
});

test('Creem fees stay unavailable when Transaction objects have no fee field (no fixed %)', () => {
  const m = run({
    txns: [txn({ id: 't1', type: 'payment', amount: 1900, amount_paid: 1900 })],
  });
  assert.equal(m.fees_data_available, false);
  assert.deepEqual(m.fees_creem_all_time, {});
  assert.equal(m.paid_txns[0].fee, null);
  assert.match(m.fees_missing_source, /no platform_fee/);
  assert.deepEqual(m.revenue_all_time, { EUR: 1900 });
  assert.deepEqual(m.revenue_all_time_net, { EUR: 1900 });
});

test('Creem fees sum only from explicit fee fields on every paid txn', () => {
  const m = run({
    txns: [
      txn({ id: 't1', type: 'payment', amount_paid: 1900, platform_fee: 114 }),
      txn({ id: 't2', type: 'invoice', subscription: 'sub_a', amount_paid: 900, platform_fee: 75 }),
    ],
  });
  assert.equal(m.fees_data_available, true);
  assert.equal(m.fees_missing_source, null);
  assert.deepEqual(m.fees_creem_all_time, { EUR: 189 });
  assert.equal(m.paid_txns.find((t) => t.id === 't1').fee, 114);
});

test('partial fee coverage refuses totals instead of estimating missing fees', () => {
  const m = run({
    txns: [
      txn({ id: 't1', type: 'payment', amount_paid: 1900, platform_fee: 114 }),
      txn({ id: 't2', type: 'payment', amount_paid: 900 }),
    ],
  });
  assert.equal(m.fees_data_available, false);
  assert.deepEqual(m.fees_creem_all_time, {});
  assert.match(m.fees_missing_source, /Partial/);
});
