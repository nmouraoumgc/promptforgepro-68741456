// Offline UI test for the PADDLE_TRANSITION_FOLLOWUP admin card. No network: the edge call is mocked.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create, act, type ReactTestRenderer, type ReactTestInstance } from 'react-test-renderer';
const f = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { functions: { invoke: f.invoke } } }));
vi.mock('@/lib/sonner-toast', () => ({ toast: { success: () => {}, error: () => {} } }));
import { AdminPaddleFollowup } from '@/components/admin/AdminPaddleFollowup';

const renderers: ReactTestRenderer[] = [];
async function render() {
  let r!: ReactTestRenderer;
  await act(async () => { r = create(<AdminPaddleFollowup isEnglish={false} />); });
  renderers.push(r);
  return r;
}
const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());
const button = (r: ReactTestRenderer, label: RegExp): ReactTestInstance =>
  r.root.findAll((n) => n.type === 'button' && label.test(JSON.stringify(n.children))).at(0)!;
const click = async (b: ReactTestInstance) => { await act(async () => { await b.props.onClick(); }); };

beforeEach(() => f.invoke.mockReset());
afterEach(() => { for (const r of renderers.splice(0)) act(() => r.unmount()); });

describe('AdminPaddleFollowup', () => {
  it('simulates first, needs a second confirmation, then sends with the exact approved count', async () => {
    f.invoke.mockResolvedValueOnce({ data: { dry_run: true, due_now: 36, first_notice_sent: 36, skipped: {} }, error: null });
    const r = await render();
    expect(button(r, /Enviar/)).toBeUndefined();
    await click(button(r, /Simular/));
    expect(f.invoke).toHaveBeenLastCalledWith('paddle-transition-email', { body: { campaign: 'followup' } });
    expect(text(r)).toContain('36');

    await click(button(r, /Enviar a 36/));
    expect(f.invoke).toHaveBeenCalledTimes(1); // nothing sent on the first click

    f.invoke.mockResolvedValueOnce({ data: { dry_run: false, sent: 36, failed: 0, due_now: 36, skipped: {} }, error: null });
    await click(button(r, /Confirmar envio/));
    expect(f.invoke).toHaveBeenLastCalledWith('paddle-transition-email',
      { body: { campaign: 'followup', action: 'send', dry_run: false, expect: 36 } });
    expect(text(r)).toMatch(/Enviados[^0-9]*36/);
  });

  it('offers no send when nobody is due', async () => {
    f.invoke.mockResolvedValueOnce({ data: { dry_run: true, due_now: 0, first_notice_sent: 36, skipped: { already_sent: 36 } }, error: null });
    const r = await render();
    await click(button(r, /Simular/));
    expect(button(r, /Enviar/)).toBeUndefined();
  });
});
