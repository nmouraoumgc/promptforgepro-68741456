// Admin-only, read-only revenue metrics from Creem (live). Caller must have the 'admin' role.
// Only GET requests are made to Creem; the API key stays server-side and is never returned or logged.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { creemRequest } from '../_shared/creem.ts';
import { computeAdminMetrics, toSignupMonths, type CreemLinks } from '../_shared/adminMetrics.ts';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

type Row = Record<string, unknown>;

/** Reads every page of a Creem search endpoint (page_size 100). Throws past maxPages: a truncated list is never a total. */
async function creemList(path: string, signal: AbortSignal, maxPages = 20): Promise<Row[]> {
  const out: Row[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const d = await creemRequest(`${path}?page_number=${page}&page_size=100`, undefined, signal);
    const items: Row[] = Array.isArray(d?.items) ? d.items : [];
    out.push(...items);
    const total = Number(d?.pagination?.total_pages ?? 1);
    if (!items.length || page >= total) return out;
  }
  throw new Error(`Creem list exceeds ${maxPages} pages`);
}

const idOf = (v: unknown): string | null =>
  typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as Row).id === 'string' ? (v as Row).id as string : null;

function creemErrorKind(reason: unknown): 'no_permission' | 'unavailable' {
  const msg = reason instanceof Error ? reason.message : String(reason);
  return /HTTP 40[13]/.test(msg) ? 'no_permission' : 'unavailable';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
    const { data: u } = await admin.auth.getUser(token);
    if (!u?.user) return json({ error: 'auth' }, 401);
    const { data: role } = await admin.from('user_roles').select('role').eq('user_id', u.user.id).eq('role', 'admin').maybeSingle();
    if (!role) return json({ error: 'forbidden' }, 403);

    const signups = await admin.rpc('admin_signups_pro_by_month', { p_months: 6, p_tz: 'Europe/Lisbon' }).then(({ data, error }) => {
      if (error) { console.error('signups_by_month failed', error.message); return []; }
      return data as unknown[];
    });

    const { data: subRows, error: subError } = await admin
      .from('subscriptions')
      .select('user_id,status,current_period_end,creem_subscription_id,creem_customer_id');
    if (subError) console.error('subscriptions read failed', subError.message);
    const { data: purchaseRows, error: purchaseError } = await admin
      .from('purchases')
      .select('user_id,creem_order_id')
      .not('creem_order_id', 'is', null);
    if (purchaseError) console.error('purchases read failed', purchaseError.message);

    const links: CreemLinks = { bySubscription: {}, byCustomer: {}, byOrder: {} };
    for (const r of (subRows ?? []) as Row[]) {
      const uid = r.user_id as string | null;
      if (!uid) continue;
      if (r.creem_subscription_id) links.bySubscription[r.creem_subscription_id as string] = uid;
      if (r.creem_customer_id) links.byCustomer[r.creem_customer_id as string] = uid;
    }
    for (const r of (purchaseRows ?? []) as Row[]) {
      if (r.user_id && r.creem_order_id) links.byOrder[r.creem_order_id as string] = r.user_id as string;
    }

    // A Creem outage or a key without read scopes must not blank the admin page:
    // keep the DB-backed numbers and report the financial data as incomplete.
    // One deadline for every Creem call, so a slow Creem yields n/d instead of a function timeout.
    const signal = AbortSignal.timeout(Number(Deno.env.get('ADMIN_METRICS_CREEM_TIMEOUT_MS')) || 8000);
    const reads = await Promise.allSettled([
      creemList('transactions/search', signal),
      creemList('subscriptions/search', signal),
      creemList('discounts/search', signal),
    ]);
    const failures: unknown[] = reads.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason);
    const value = (i: number): Row[] => reads[i].status === 'fulfilled' ? (reads[i] as PromiseFulfilledResult<Row[]>).value : [];
    let txns = value(0); let subs = value(1); let discounts = value(2);

    const products: Record<string, Row> = {};
    if (!failures.length) {
      const ids = [...new Set(subs.map((s) => idOf(s.product)).filter((x): x is string => !!x))];
      const got = await Promise.allSettled(ids.map((id) => creemRequest(`products/${encodeURIComponent(id)}`, undefined, signal)));
      got.forEach((r, i) => { if (r.status === 'fulfilled') products[ids[i]] = r.value; else failures.push(r.reason); });
    }
    const complete = failures.length === 0;
    if (!complete) {
      console.warn('admin-metrics: Creem financial data unavailable');
      txns = []; subs = []; discounts = [];
    }
    const creemError = complete ? null : failures.some((f) => creemErrorKind(f) === 'no_permission') ? 'no_permission' : 'unavailable';

    const metrics = computeAdminMetrics({ subs, txns, discounts, products: complete ? products : {}, links }, new Date());
    metrics.signups_by_month = toSignupMonths(signups);

    const rows = (subRows ?? []) as Row[];
    const active = (s: Row) =>
      ['active', 'trialing', 'past_due'].includes(s.status as string) &&
      (!s.current_period_end || new Date(s.current_period_end as string).getTime() > Date.now());
    return json({
      ...metrics,
      provider_health: { creem: complete ? 'ok' : 'unavailable' },
      financial_data_complete: complete,
      creem_error: creemError,
      provider_subscriptions: subError ? null : {
        creem: rows.filter((s) => s.creem_subscription_id).length,
        creem_active: rows.filter((s) => s.creem_subscription_id && active(s)).length,
      },
    });
  } catch (e) {
    console.error('admin-metrics failed', e instanceof Error ? e.message : String(e));
    return json({ error: 'metrics_unavailable' }, 502);
  }
});
