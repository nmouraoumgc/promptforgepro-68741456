# Backoffice Creem: plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** O backoffice (`/admin`) passa a mostrar receita, MRR, pagantes, transações e descontos reais da Creem, sem qualquer referência à Paddle.

**Architecture:** A edge function `admin-metrics` deixa de chamar a Paddle e lê a API da Creem (só GET) via `creemRequest`. A função pura `computeAdminMetrics` em `_shared/adminMetrics.ts` transforma os objetos Creem na mesma forma de resposta de hoje, para o frontend mudar pouco. O frontend troca textos e a condição de disponibilidade.

**Tech Stack:** Supabase Edge Functions (Deno, TypeScript), React + Vite, testes `node:test` com `e2e/helpers/edgeHarness.mjs` e `vitest`.

**Spec:** `docs/superpowers/specs/2026-12-09-backoffice-creem-design.md`

## Global Constraints

- Só pedidos GET à Creem; nunca escritas. Usar `creemRequest` de `supabase/functions/_shared/creem.ts` (decide live/sandbox e falha fechado).
- Nenhuma referência visível a "Paddle" em `src/components/admin/AdminOverview.tsx` nem nos separadores de `src/pages/Admin.tsx` tocados aqui.
- A resposta nunca inclui emails, nomes nem a chave; só IDs da Creem e `user_id` internos.
- Se a Creem falhar: campos financeiros aparecem `n/d` com aviso, nunca `0`. Contagens da base de dados continuam.
- Sem migrações, sem alterações ao webhook nem ao checkout.
- Textos em português europeu sem travessão (—); versão inglesa ao lado, como no código atual.
- Dinheiro em cêntimos por moeda (`Money = Record<string, number>`), nunca convertido.

## Review Focus

1. Datas da Creem em segundos, milissegundos ou ISO: uma transação tem de cair no mês certo em qualquer formato (teste na Task 1).
2. Falha parcial da API (ex.: `discounts/search` com 403 e o resto OK): `financial_data_complete=false`, `creem_error='no_permission'`, página continua a responder 200 (teste na Task 2).
3. Transação reembolsada ou com chargeback: entra no bruto, sai do líquido, e o cliente deixa de contar como pagante (teste na Task 1).
4. Subscrição com cancelamento agendado: conta no MRR pago enquanto está ativa, mas não no MRR previsto (teste na Task 1).
5. Transação de um cliente sem ligação na base de dados: conta na receita, não nos pagantes, sem erro (teste na Task 1).
6. Mais do que uma página de resultados: todas as páginas lidas, paragem em `total_pages` (teste na Task 2).

---

### Task 1: Cálculo das métricas a partir de objetos Creem

**Files:**
- Modify: `supabase/functions/_shared/adminMetrics.ts` (reescrever `computeAdminMetrics`; manter `toSignupMonths`, `SignupMonth`, `Money`)
- Test: `e2e/admin-metrics-creem.test.mjs` (novo)

**Interfaces:**
- Produces:
  ```ts
  export interface CreemLinks {            // creem id -> supabase user_id
    bySubscription: Record<string, string>;
    byCustomer: Record<string, string>;
    byOrder: Record<string, string>;
  }
  export interface CreemInput { subs: Any[]; txns: Any[]; discounts: Any[]; products: Record<string, Any>; links: CreemLinks }
  export function computeAdminMetrics(input: CreemInput, now?: Date): AdminMetrics
  export function toDate(v: unknown): Date   // number < 1e12 = segundos, >= 1e12 = ms, string = ISO
  ```
- `AdminMetrics` mantém os campos atuais, com estas mudanças:
  - `PaidTxn.origin`: `'one_time' | 'subscription_new' | 'subscription_recurring'`; `PaidTxn.discount_code` passa a `null` sempre (a Creem não devolve o código na transação), e acrescenta `discount_amount: number`.
  - `DiscountInfo.times_used: number | null` (a Creem não devolve contagem; `null`), `recur = duration !== 'once'`, `amount` = `percentage` para tipo percentagem ou `amount` para fixo, `usage_limit = max_redemptions ?? null`, `expires_at = expiry_date ?? null`.
  - Remove o parâmetro de ajustes (`adjs`): reembolsos vêm de `refunded_amount` da transação.

Regras (do spec e da API documentada):
- Transação paga: `status` em `paid | refunded | partialRefund | chargedBack` e `amount_paid > 0`. Valor = `amount_paid`. Devolvido = `refunded_amount ?? 0`, ou `amount_paid` se `status === 'chargedBack'` e `refunded_amount` vazio.
- Transação a 0 (`amount_paid === 0` com `status === 'paid'`) conta em `free_txns_month` e `completed_txns_all_time`.
- Origem: `type === 'payment'` → `one_time`; `type === 'invoice'` → `subscription_new` para a transação mais antiga dessa `subscription`, `subscription_recurring` para as seguintes.
- `refunds_chargebacks_all_time` = soma dos devolvidos; `refunds_chargebacks_count` = transações com devolvido > 0; líquidos = bruto menos devolvido, no mês da transação.
- Subscrição ativa = `status` em `active | trialing | past_due | scheduled_cancel`. `monthly` = preço do produto (`products[productId].price`) normalizado por `recurring_interval`/`recurring_interval_count` (fallback `billing_period`: `every-month`=1, `every-three-months`=3, `every-six-months`=6, `every-year`=12 meses). `productId` = `typeof s.product === 'string' ? s.product : s.product?.id`.
- MRR pago: ativas cuja `last_transaction.amount_paid > 0`; valor = `last_transaction.amount_paid` normalizado a mensal (o FOUNDER50 aparece a metade no 1.º mês). MRR previsto: ativas com `monthly > 0`, `status !== 'scheduled_cancel'` e `canceled_at` vazio, a preço de tabela.
- Pagantes: `user_id` via `links.bySubscription[s.id] ?? links.byCustomer[customerId]` das subscrições no MRR pago, mais compras `one_time` dos últimos 30 dias não totalmente devolvidas via `links.byOrder[t.order] ?? links.byCustomer[t.customer]`. Sem ligação = não conta, sem erro.
- Meses e "este mês" em UTC, como hoje.

- [ ] **Step 1: Escrever os testes que falham** em `e2e/admin-metrics-creem.test.mjs`, carregando o módulo com `loadEdge('supabase/functions/_shared/adminMetrics.ts', { exportedModule: true })` e `now = new Date('2026-12-15T12:00:00Z')`. Dados: produto mensal `prod_m` (900 EUR, `month`/1), anual `prod_a` (9000 EUR, `year`/1), Packs `prod_p` (1900, sem intervalo).

  ```js
  test('FOUNDER50 first month counts what was actually paid', ...)
    // sub_f active, product prod_m, last_transaction {amount_paid:450}; txn invoice 450 paid in Dec
    assert.deepEqual(m.mrr_paid, { EUR: 450 }); assert.deepEqual(m.mrr_forecast, { EUR: 900 });
    assert.deepEqual(m.revenue_month, { EUR: 450 });
  test('annual plan is normalised to monthly', ...)
    // sub_a active prod_a, last_transaction {amount_paid:9000}
    assert.deepEqual(m.mrr_paid, { EUR: 750 });
  test('refund and chargeback leave gross, reduce net and drop the payer', ...)
    // packs payment 1900 status refunded refunded_amount 1900 (order ord_1 -> u1); chargedBack invoice 900 without refunded_amount
    assert.deepEqual(m.revenue_all_time, { EUR: 2800 }); assert.deepEqual(m.revenue_all_time_net, { EUR: 0 });
    assert.equal(m.refunds_chargebacks_count, 2); assert.ok(!m.paying_user_ids.includes('u1'));
  test('scheduled cancel stays in paid MRR but leaves the forecast', ...)
    // status scheduled_cancel, last paid 900
    assert.deepEqual(m.mrr_paid, { EUR: 900 }); assert.deepEqual(m.mrr_forecast, {});
  test('timestamps in seconds, milliseconds and ISO land in the right month', ...)
    // three paid txns of 100 on 2026-11-03T10:00Z: created_at 1793700000 (s), 1793700000000 (ms), '2026-11-03T10:00:00Z'
    // revenue_by_month '2026-11' = { EUR: 300 }; toDate(1793700000).toISOString() === '2026-11-03T10:00:00.000Z'
  test('unlinked customer counts in revenue but not as payer', ...)
    // packs payment 1900 paid this month, order/customer absent from links
    assert.deepEqual(m.revenue_30d, { EUR: 1900 }); assert.deepEqual(m.paying_user_ids, []);
  test('zero-value invoice is completed but not paid', ...)
    assert.equal(m.free_txns_month, 1); assert.equal(m.paid_txns_all_time, 0);
  test('first invoice is new, later ones are renewals', ...)
    // two invoices of sub_x in Oct and Nov -> paid_txns origins ['subscription_recurring','subscription_new'] (newest first)
  test('discounts map Creem fields', ...)
    // {code:'FOUNDER50', type:'percentage', percentage:50, duration:'once', max_redemptions:50, expiry_date:'2026-12-31T23:59:59Z', status:'active'}
    assert.deepEqual(pick(m.discounts[0]), { code:'FOUNDER50', amount:'50', recur:false, usage_limit:50, times_used:null, status:'active' });
    assert.equal(m.discounts_active, 1);
  ```

- [ ] **Step 2: Correr e confirmar que falham**
  Run: `node --experimental-vm-modules --test e2e/admin-metrics-creem.test.mjs`
  Expected: FAIL (a função atual espera objetos Paddle).

- [ ] **Step 3: Reescrever `computeAdminMetrics(input, now)` e acrescentar `toDate`** em `supabase/functions/_shared/adminMetrics.ts` seguindo as regras acima. Atualizar o comentário do topo para "raw Creem API objects". Manter `// deno-lint-ignore no-explicit-any` + `// eslint-disable-line` no tipo `Any`.

- [ ] **Step 4: Correr e confirmar que passam**
  Run: `node --experimental-vm-modules --test e2e/admin-metrics-creem.test.mjs`
  Expected: `# fail 0`

- [ ] **Step 5: Commit**
  ```bash
  git add supabase/functions/_shared/adminMetrics.ts e2e/admin-metrics-creem.test.mjs
  git commit -m "feat(admin): métricas calculadas a partir de objetos Creem"
  ```

### Task 2: Edge function `admin-metrics` lê a Creem

**Files:**
- Modify: `supabase/functions/admin-metrics/index.ts`
- Modify: `e2e/admin-metrics-fallback.test.mjs` (passa a testar a Creem)
- Modify: `package.json` (acrescentar `e2e/admin-metrics-creem.test.mjs e2e/admin-metrics-fallback.test.mjs` a `test:p0`)

**Interfaces:**
- Consumes: `computeAdminMetrics(input: CreemInput, now?)`, `CreemLinks`, `toSignupMonths` (Task 1); `creemRequest(path)` de `_shared/creem.ts`.
- Produces (resposta JSON, consumida pela Task 3): todos os campos de `AdminMetrics` mais
  ```ts
  provider_health: { creem: 'ok' | 'unavailable' };
  financial_data_complete: boolean;           // true só se as 4 leituras Creem correram bem
  creem_error: 'no_permission' | 'unavailable' | null; // 401/403 -> no_permission
  provider_subscriptions: { creem: number; creem_active: number } | null;
  ```
  Removidos: `paddle_data_complete`, `provider_health.paddle`, contagens `paddle*`.

Comportamento:
- `creemList(path: string, maxPages = 20): Promise<unknown[]>`: GET `path` + `page_number=N&page_size=100`, junta `items`, pára quando `page_number >= pagination.total_pages` ou `items` vazio.
- Lê em paralelo (`Promise.allSettled`): `transactions/search`, `subscriptions/search`, `discounts/search`. Depois, para cada `productId` distinto das subscrições, `products/{id}` (falha de um produto = falha financeira).
- Links da base de dados: `subscriptions` (`user_id, status, current_period_end, creem_subscription_id, creem_customer_id`) e `purchases` (`user_id, creem_order_id`, só com `creem_order_id` não nulo).
- Qualquer leitura Creem falhada: `computeAdminMetrics` corre com listas vazias, `financial_data_complete=false`, `creem_error` pelo código HTTP na mensagem de erro (`/HTTP 40[13]/` → `no_permission`, resto → `unavailable`). Responde 200. Nunca regista a chave nem o corpo das respostas.
- Mantém: verificação de admin (401/403), `signups_by_month`, resposta 502 só se a própria função rebentar.

- [ ] **Step 1: Reescrever o teste de fallback e acrescentar os novos** em `e2e/admin-metrics-fallback.test.mjs`. `env: { CREEM_MODE:'live', CREEM_API_KEY:'qa-fake-key', SUPABASE_URL:'https://cwrxbxxfaemcvliasycz.supabase.co' }`; o `fetch` falso responde por `URL.pathname`. O cliente falso passa a responder também a `purchases`.
  ```js
  test('Creem 403 keeps DB counts, flags no_permission and answers 200', ...)
    // fetch -> 403 for discounts/search, 200 for the rest
    assert.equal(res.status, 200); assert.equal(m.provider_health.creem, 'unavailable');
    assert.equal(m.financial_data_complete, false); assert.equal(m.creem_error, 'no_permission');
    assert.deepEqual(m.provider_subscriptions, { creem: 2, creem_active: 1 });
    assert.equal('paddle_data_complete' in m, false);
  test('reads every page of transactions and links payers by subscription', ...)
    // transactions/search page 1 and 2 (total_pages: 2), one active paid sub sub_creem -> user u_creem
    assert.equal(m.financial_data_complete, true); assert.equal(m.creem_error, null);
    assert.equal(m.paid_txns_all_time, 3); assert.deepEqual(m.paying_user_ids, ['u_creem']);
    assert.ok(calls.every((u) => u.startsWith('https://api.creem.io/v1/'))); assert.ok(calls.every((u, i) => methods[i] === 'GET'));
  test('non-admin gets 403', ...)
  ```

- [ ] **Step 2: Correr e confirmar que falham**
  Run: `node --experimental-vm-modules --test e2e/admin-metrics-fallback.test.mjs`
  Expected: FAIL (a função ainda chama a Paddle).

- [ ] **Step 3: Reescrever `supabase/functions/admin-metrics/index.ts`** conforme o comportamento acima; remover o import de `../_shared/paddle.ts`; atualizar o comentário do topo ("read-only revenue metrics from Creem (live)").

- [ ] **Step 4: Atualizar `test:p0` em `package.json`** com os dois ficheiros de teste.

- [ ] **Step 5: Correr os testes p0**
  Run: `npm run test:p0`
  Expected: `# fail 0`

- [ ] **Step 6: Commit**
  ```bash
  git add supabase/functions/admin-metrics/index.ts e2e/admin-metrics-fallback.test.mjs package.json
  git commit -m "feat(admin): admin-metrics lê transações, subscrições e descontos da Creem"
  ```

### Task 3: Frontend do backoffice sem Paddle

**Files:**
- Modify: `src/components/admin/AdminOverview.tsx` (tipo `AdminMetrics`, textos, aviso, rodapé)
- Modify: `src/pages/Admin.tsx:340-380` (cartões do topo), `:596-660` (separador Compras), `:688-745` (separador Códigos)
- Test: `e2e/admin-overview.test.tsx` (novo, vitest)

**Interfaces:**
- Consumes: resposta da Task 2 (`financial_data_complete`, `creem_error`, `provider_health.creem`, `provider_subscriptions.{creem,creem_active}`, `DiscountInfo.times_used: number | null`, `PaidTxn.origin`, `PaidTxn.discount_amount`).

Textos (PT / EN), todos em vez das versões "Paddle":
- `MRR (pago)` / `MRR (paid)`; `MRR previsto` / `Forecast MRR`, sub: `{n} subscrições Creem ativas` / `{n} active Creem subscriptions`.
- `Receita este mês` / `Revenue this month`; `Receita (líquida)` / `Revenue (net)`; `Pagantes` / `Paying users`; `Conversão` / `Conversion`; `Receita 30d` / `Revenue 30d`; `Reembolsos/chargebacks` / `Refunds/chargebacks`.
- Gráfico: `Transações Creem pagas, por moeda` / `Paid Creem transactions, per currency`. Recentes: `Últimas 5 transações Creem pagas` / `Last 5 paid Creem transactions`. Rodapé: `Fonte: Creem (live), atualizado` / `Source: Creem (live), updated`.
- Topo: `Compras (pagas)` / `Paid purchases`; `Códigos Creem (ativos/total)` / `Creem codes (active/total)`.
- Compras: `Transações pagas (Creem, só leitura)` / `Paid transactions (Creem, read-only)`; badge `Packs` para `one_time`, `nova`/`new` para `subscription_new`, `renovação`/`renewal` para `subscription_recurring`; coluna Desconto mostra `fmtCur(discount_amount)` ou `-`. Tabela de base de dados: `Compras de Packs (base de dados)` / `Prompt Packs purchases (database)`, descrição `Registo interno das compras de Packs` / `Internal record of Packs purchases`.
- Códigos: `Descontos Creem (só leitura)` / `Creem discounts (read-only)`; Usos mostra `-` quando `times_used` é `null`, com `/ limite` se houver. Tabela interna: `Códigos internos, separados dos descontos Creem` / `Internal promo codes, separate from Creem discounts`.
- Aviso quando `metrics && !metrics.financial_data_complete`: `Dados financeiros da Creem indisponíveis: sem permissão de leitura (rever as permissões da chave Creem).` para `no_permission`; `Dados financeiros da Creem indisponíveis de momento.` para o resto (EN equivalente).
- Toda a condição `paddle_data_complete` passa a `financial_data_complete`.

- [ ] **Step 1: Escrever o teste que falha** `e2e/admin-overview.test.tsx` (seguir o padrão de render de `e2e/p1_product.test.tsx`):
  ```tsx
  it('shows Creem figures and never mentions Paddle', ...)
    // metrics with financial_data_complete true, mrr_paid {EUR:450}
    expect(container.textContent).not.toMatch(/Paddle/i); expect(screen.getByText(/Fonte: Creem/)).toBeTruthy();
    expect(screen.getByText('4,50 €')).toBeTruthy();
  it('shows n/d and the permission warning when Creem is unavailable', ...)
    // financial_data_complete false, creem_error 'no_permission'
    expect(screen.getAllByText('n/d').length).toBeGreaterThan(0);
    expect(screen.getByText(/sem permissão de leitura/)).toBeTruthy(); expect(screen.queryByText('0,00 €')).toBeNull();
  ```
- [ ] **Step 2: Correr e confirmar que falha**
  Run: `npx vitest run --config vitest.config.ts e2e/admin-overview.test.tsx`
  Expected: FAIL (textos Paddle).
- [ ] **Step 3: Atualizar `AdminOverview.tsx` e `Admin.tsx`** com os textos e condições acima. Confirmar sem resto: `grep -n -i paddle src/components/admin/AdminOverview.tsx` não devolve nada; em `Admin.tsx` não sobra "Paddle" nos cartões do topo nem nos separadores Compras e Códigos.
- [ ] **Step 4: Correr e confirmar que passa**
  Run: `npx vitest run --config vitest.config.ts e2e/admin-overview.test.tsx`
  Expected: `2 passed`
- [ ] **Step 5: Commit**
  ```bash
  git add src/components/admin/AdminOverview.tsx src/pages/Admin.tsx e2e/admin-overview.test.tsx
  git commit -m "feat(admin): backoffice mostra dados da Creem e aviso quando indisponível"
  ```

### Task 4: Verificação completa e PR

- [ ] **Step 1:** `npx tsc -p tsconfig.app.json --noEmit` → sem erros.
- [ ] **Step 2:** `npm run lint` → `0 errors`.
- [ ] **Step 3:** `npm test` → p0, p1 e cron com `fail 0`.
- [ ] **Step 4:** `npx vite build` → `built in`.
- [ ] **Step 5:** Push para `claude/sharp-allen-lrg47h` e abrir/atualizar o PR em rascunho com: o que muda, testes, e os passos de deploy abaixo. Não fazer merge.

**Deploy (fora deste plano; só com OK do Nuno e token `sbp_`):** deploy manual de `admin-metrics` no projeto `cwrxbxxfaemcvliasycz` e deploy de produção do frontend na Vercel, juntos. Validar logo a seguir em `/admin`: se aparecer o aviso de permissão, corrigir as permissões da chave Creem (leitura de transações, subscrições, produtos e descontos).
