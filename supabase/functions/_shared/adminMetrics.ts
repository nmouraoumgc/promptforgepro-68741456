// Pure computation of admin revenue metrics from raw Creem API objects (no Deno/Node deps, unit-testable).
// Amounts are in minor units (cents) per currency. Nothing here ever touches secrets or personal data.
//
// Formulas (Creem current / Paddle historical stays out of these figures):
//   bruto  = sum(amount_paid) of settled txns
//   reembolsos = refunded/chargedBack amounts
//   líquido (após reembolsos) = bruto - reembolsos  ← NOT merchant net after Creem platform fees
//   taxas Creem = sum of an explicit fee field on each txn, only when every paid txn exposes one
// Documented Creem Transaction schema (Dec 2026): amount, amount_paid, discount_amount, tax_amount,
// refunded_amount. No platform_fee / fee_amount. Pricing pages quote 3.9%+0.40; that rate is NEVER applied here.

export type Money = Record<string, number>; // currency -> cents

/** Documented gap: Creem Transaction API has no fee field as of this constant's date. */
export const CREEM_FEES_MISSING_SOURCE =
  'Creem Transaction API (GET /v1/transactions, /v1/transactions/search): no platform_fee/fee_amount in schema; only amount, amount_paid, discount_amount, tax_amount, refunded_amount.';

export interface AdminMetrics {
  generated_at: string;
  mrr_paid: Money;            // active subs whose last transaction was > 0, normalised to monthly
  mrr_paid_subs: number;
  mrr_forecast: Money;        // active subs at list price, without a scheduled cancel
  mrr_forecast_subs: number;
  active_subs: number;        // every active/trialing/past_due/scheduled_cancel sub in Creem
  zero_charge_active_subs: number; // active subs whose last transaction was 0 (e.g. 100% codes)
  revenue_month: Money;       // gross paid transactions created this calendar month (UTC)
  revenue_month_net: Money;   // bruto minus refunded/charged-back amounts of those transactions (not after Creem fees)
  paid_txns_month: number;
  free_txns_month: number;
  revenue_30d: Money;
  paid_txns_30d: number;
  revenue_all_time: Money;
  revenue_all_time_net: Money; // bruto minus refunds/chargebacks all-time (not after Creem fees)
  paid_txns_all_time: number;
  refunds_chargebacks_all_time: Money;
  refunds_chargebacks_count: number;
  /** Sum of explicit Creem fee fields when fees_data_available; otherwise {}. Never estimated. */
  fees_creem_all_time: Money;
  fees_creem_month: Money;
  /** True only when every settled paid txn exposes an explicit fee field (never a fixed %). */
  fees_data_available: boolean;
  /** Human-readable origin of the fee gap when fees_data_available is false. */
  fees_missing_source: string | null;
  paying_user_ids: string[];  // supabase user ids currently paying
  revenue_by_month: { month: string; amounts: Money }[]; // last 6 months, gross
  recent_paid: { id: string; billed_at: string; currency: string; total: number; origin: TxnOrigin; user_id: string | null }[];
  completed_txns_all_time: number; // settled incl. 0-value ones
  paid_txns: PaidTxn[];           // every settled transaction with value > 0 (newest first, max 200)
  discounts: DiscountInfo[];
  discounts_active: number;
  discounts_total: number;
  // exact signups per month (Europe/Lisbon months) and how many of them are Pro (flag or active/trialing sub)
  signups_by_month: SignupMonth[];
}

export interface SignupMonth { month: string; signups: number; pro: number }

/** Normalises rows from the admin_signups_pro_by_month SQL function (bigint may arrive as string). */
export function toSignupMonths(rows: Any[] | null | undefined): SignupMonth[] {
  return (rows ?? []).map((r) => ({ month: String(r.month), signups: num(r.signups), pro: num(r.pro) }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

export type TxnOrigin = 'one_time' | 'subscription_new' | 'subscription_recurring';
export interface PaidTxn {
  id: string; billed_at: string; currency: string; total: number; refunded: number; origin: TxnOrigin;
  subscription_id: string | null; discount_code: string | null; discount_amount: number;
  /** Explicit Creem fee in cents when the txn object exposes one; null if absent (never estimated). */
  fee: number | null;
}
export interface DiscountInfo { id: string; code: string | null; description: string | null; type: string; amount: string; currency: string | null; status: string; recur: boolean; times_used: number | null; usage_limit: number | null; expires_at: string | null; created_at: string }

/** Prefer documented-or-plausible fee field names; return null when none are present (do not estimate). */
const FEE_FIELDS = ['platform_fee', 'fee_amount', 'transaction_fee', 'creem_fee', 'fee'] as const;
export function explicitCreemFee(t: Any): number | null {
  for (const f of FEE_FIELDS) {
    if (t?.[f] != null && t[f] !== '') return num(t[f]);
  }
  return null;
}

/** Creem id -> Supabase user_id, built from our own tables (never from emails). */
export interface CreemLinks {
  bySubscription: Record<string, string>;
  byCustomer: Record<string, string>;
  byOrder: Record<string, string>;
}
export interface CreemInput { subs: Any[]; txns: Any[]; discounts: Any[]; products: Record<string, Any>; links: CreemLinks }

const add = (m: Money, cur: string, v: number) => { if (v) m[cur] = (m[cur] ?? 0) + v; };
const num = (v: unknown) => Number(v ?? 0) || 0;
const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const idOf = (v: Any): string | null => (typeof v === 'string' ? v : v?.id ?? null);

/** Creem timestamps arrive as Unix seconds, milliseconds or ISO strings. */
export function toDate(v: unknown): Date {
  if (typeof v === 'number') return new Date(v < 1e12 ? v * 1000 : v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return toDate(Number(v));
  return new Date(String(v));
}

const isoOrNull = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  const d = toDate(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const PERIOD_MONTHS: Record<string, number> = { 'every-month': 1, 'every-three-months': 3, 'every-six-months': 6, 'every-year': 12 };

/** Months per billing cycle of a Creem product, or null for one-time products. */
function cycleMonths(p: Any): number | null {
  const count = num(p?.recurring_interval_count) || 1;
  switch (p?.recurring_interval) {
    case 'day': return count / 30;
    case 'week': return (count * 12) / 52;
    case 'month': return count;
    case 'year': return count * 12;
  }
  return PERIOD_MONTHS[p?.billing_period] ?? null;
}

const SETTLED = new Set(['paid', 'refunded', 'partialRefund', 'chargedBack']);
const ACTIVE = new Set(['active', 'trialing', 'past_due', 'scheduled_cancel']);

export function computeAdminMetrics(input: CreemInput, now = new Date()): AdminMetrics {
  const { subs, txns, discounts, products, links } = input;
  const startMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const since30 = new Date(now.getTime() - 30 * 86400000);

  const m: AdminMetrics = {
    generated_at: now.toISOString(), mrr_paid: {}, mrr_paid_subs: 0, mrr_forecast: {}, mrr_forecast_subs: 0,
    active_subs: 0, zero_charge_active_subs: 0, revenue_month: {}, revenue_month_net: {}, paid_txns_month: 0,
    free_txns_month: 0, revenue_30d: {}, paid_txns_30d: 0, revenue_all_time: {}, revenue_all_time_net: {},
    paid_txns_all_time: 0, refunds_chargebacks_all_time: {}, refunds_chargebacks_count: 0,
    fees_creem_all_time: {}, fees_creem_month: {}, fees_data_available: false, fees_missing_source: CREEM_FEES_MISSING_SOURCE,
    paying_user_ids: [],
    revenue_by_month: [], recent_paid: [], completed_txns_all_time: 0, paid_txns: [],
    discounts: [], discounts_active: 0, discounts_total: 0, signups_by_month: [],
  };
  const paying = new Set<string>();
  let paidWithFee = 0;
  let paidMissingFee = 0;

  for (const s of subs) {
    if (!ACTIVE.has(s.status)) continue;
    m.active_subs++;
    const product = products[idOf(s.product) ?? ''];
    const months = cycleMonths(product);
    const cur = product?.currency ?? s.last_transaction?.currency ?? 'EUR';
    const lastPaid = num(s.last_transaction?.amount_paid);
    if (lastPaid <= 0) m.zero_charge_active_subs++;
    if (lastPaid > 0 && months) {
      add(m.mrr_paid, cur, Math.round(lastPaid / months)); m.mrr_paid_subs++;
      const uid = links.bySubscription[s.id] ?? links.byCustomer[idOf(s.customer) ?? ''];
      if (uid) paying.add(uid);
    }
    const listMonthly = months ? Math.round(num(product?.price) / months) : 0;
    if (listMonthly > 0 && s.status !== 'scheduled_cancel' && !s.canceled_at) {
      add(m.mrr_forecast, cur, listMonthly); m.mrr_forecast_subs++;
    }
  }

  // a transaction without a usable date cannot be placed in a month: skip it rather than fail the whole page
  const settled = txns.filter((t) => SETTLED.has(t.status) && !Number.isNaN(toDate(t.created_at).getTime()));
  m.completed_txns_all_time = settled.length;
  // the oldest invoice of each subscription is the new sale; later ones are renewals
  const firstBySub = new Map<string, Any>();
  for (const t of settled) {
    const subId = idOf(t.subscription);
    if (t.type !== 'invoice' || !subId) continue;
    const prev = firstBySub.get(subId);
    if (!prev || toDate(t.created_at) < toDate(prev.created_at)) firstBySub.set(subId, t);
  }

  const monthKeys: string[] = [];
  for (let i = 5; i >= 0; i--) monthKeys.push(monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  const byMonth = new Map<string, Money>(monthKeys.map((k) => [k, {}]));
  const refundedMonth: Money = {};

  for (const t of settled) {
    const v = num(t.amount_paid); const cur = t.currency ?? 'EUR'; const d = toDate(t.created_at);
    if (d >= startMonth) { if (v > 0) m.paid_txns_month++; else m.free_txns_month++; add(m.revenue_month, cur, v); }
    if (v <= 0) continue;
    // refunded/chargedBack mean the whole value left, whatever refunded_amount says; partialRefund uses refunded_amount
    const refunded = t.status === 'refunded' || t.status === 'chargedBack' ? v : Math.min(v, num(t.refunded_amount));
    const subId = idOf(t.subscription);
    if (refunded > 0) {
      m.refunds_chargebacks_count++; add(m.refunds_chargebacks_all_time, cur, refunded);
      if (d >= startMonth) add(refundedMonth, cur, refunded);
    }
    m.paid_txns_all_time++; add(m.revenue_all_time, cur, v);
    if (d >= since30) { m.paid_txns_30d++; add(m.revenue_30d, cur, v); }
    const bm = byMonth.get(monthKey(d)); if (bm) add(bm, cur, v);
    const fee = explicitCreemFee(t);
    if (fee == null) paidMissingFee++;
    else {
      paidWithFee++;
      add(m.fees_creem_all_time, cur, fee);
      if (d >= startMonth) add(m.fees_creem_month, cur, fee);
    }
    const origin: TxnOrigin = t.type === 'invoice' && subId
      ? (firstBySub.get(subId)?.id === t.id ? 'subscription_new' : 'subscription_recurring')
      : 'one_time';
    const uid = (subId ? links.bySubscription[subId] : undefined)
      ?? (t.order ? links.byOrder[idOf(t.order) ?? ''] : undefined)
      ?? links.byCustomer[idOf(t.customer) ?? ''] ?? null;
    // one-time (Packs) paid purchase in the last 30 days that was not fully refunded -> paying user
    if (uid && origin === 'one_time' && d >= since30 && refunded < v) paying.add(uid);
    m.paid_txns.push({ id: t.id, billed_at: d.toISOString(), currency: cur, total: v, refunded, origin,
      subscription_id: subId, discount_code: null, discount_amount: num(t.discount_amount), fee });
    m.recent_paid.push({ id: t.id, billed_at: d.toISOString(), currency: cur, total: v, origin, user_id: uid });
  }

  m.paid_txns.sort((a, b) => b.billed_at.localeCompare(a.billed_at)); m.paid_txns = m.paid_txns.slice(0, 200);
  m.recent_paid.sort((a, b) => b.billed_at.localeCompare(a.billed_at)); m.recent_paid = m.recent_paid.slice(0, 5);

  m.discounts = discounts.map((d) => ({
    id: d.id, code: d.code ?? null, description: d.name ?? null, type: d.type,
    amount: String(d.type === 'percentage' ? (d.percentage ?? d.amount) : d.amount),
    currency: d.currency ?? null, status: d.status, recur: d.duration !== 'once', times_used: null,
    usage_limit: d.max_redemptions ?? null, expires_at: isoOrNull(d.expiry_date),
    created_at: isoOrNull(d.created_at) ?? '',
  })).sort((a, b) => b.created_at.localeCompare(a.created_at));
  m.discounts_total = m.discounts.length;
  m.discounts_active = m.discounts.filter((d) => d.status === 'active' && (!d.expires_at || new Date(d.expires_at) > now)).length;

  for (const [cur, v] of Object.entries(m.revenue_month)) m.revenue_month_net[cur] = v;
  for (const [cur, v] of Object.entries(refundedMonth)) m.revenue_month_net[cur] = (m.revenue_month_net[cur] ?? 0) - v;
  for (const [cur, v] of Object.entries(m.revenue_all_time)) m.revenue_all_time_net[cur] = v;
  for (const [cur, v] of Object.entries(m.refunds_chargebacks_all_time)) m.revenue_all_time_net[cur] = (m.revenue_all_time_net[cur] ?? 0) - v;

  // Fees only when every paid txn carries an explicit field. Partial coverage or zero paid txns → unavailable.
  if (paidWithFee > 0 && paidMissingFee === 0) {
    m.fees_data_available = true;
    m.fees_missing_source = null;
  } else {
    m.fees_data_available = false;
    m.fees_creem_all_time = {};
    m.fees_creem_month = {};
    m.fees_missing_source = paidWithFee > 0 && paidMissingFee > 0
      ? 'Partial Creem fee fields on transactions; refusing incomplete fee totals (no estimation).'
      : CREEM_FEES_MISSING_SOURCE;
  }

  m.revenue_by_month = monthKeys.map((k) => ({ month: k, amounts: byMonth.get(k)! }));
  m.paying_user_ids = [...paying];
  return m;
}

// deno-lint-ignore no-explicit-any
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
