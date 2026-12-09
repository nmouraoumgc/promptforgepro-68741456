export function setting(key: string): string {
  const value = Deno.env.get(key);
  if (!value) throw new Error('Missing billing configuration: ' + key);
  return value;
}

export function creemEnvironment() {
  const mode = setting('CREEM_MODE');
  const project = new URL(setting('SUPABASE_URL')).hostname.split('.')[0];
  // Fail closed: never use Live credentials outside production, or Sandbox in production.
  if (mode === 'live' && project === 'cwrxbxxfaemcvliasycz') return 'live';
  if (mode === 'test' && project === 'nzhjzdmuevwsaldpqlxd') return 'sandbox';
  throw new Error('Creem mode and Supabase project do not match an approved environment');
}

export function productFor(billing: 'monthly' | 'annual' | 'packs') {
  if (billing === 'packs') return setting('CREEM_PACKS_ID');
  return setting(billing === 'annual' ? 'CREEM_PRO_ANNUAL_ID' : 'CREEM_PRO_MONTHLY_ID');
}

export async function creemRequest(path: string, body?: Record<string, unknown>, signal?: AbortSignal) {
  const origin = creemEnvironment() === 'live' ? 'https://api.creem.io' : 'https://test-api.creem.io';
  const res = await fetch(origin + '/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-api-key': setting('CREEM_API_KEY'), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal,
  });
  if (!res.ok) throw new Error('Creem returned HTTP ' + res.status);
  return await res.json();
}

export function hostedUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !(url.hostname === 'creem.io' || url.hostname.endsWith('.creem.io'))) {
    throw new Error('Invalid Creem redirect');
  }
  return url.href;
}

export async function validSignature(raw: string, signature: string | null, secret: string) {
  if (!signature || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['verify']);
  const bytes = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair,16));
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(raw));
}
