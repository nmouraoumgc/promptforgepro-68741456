# Backoffice: métricas da Creem em vez da Paddle

Data: 09/12/2026. Estado: proposta, à espera de aprovação do Nuno.

## Intenção

O backoffice (`/admin`) ainda lê receita, transações, reembolsos e descontos da API da Paddle.
A Paddle fechou a conta a 19/11/2026, por isso esses números estão `n/d` para sempre. O Nuno quer
ver os números reais do negócio, que hoje estão na Creem.

## Objetivos

- Todos os cartões, gráficos e separadores financeiros passam a usar dados da Creem (live).
- Receita real: valor efetivamente pago (com descontos como o FOUNDER50), menos reembolsos.
- MRR, receita do mês, receita 30d, receita acumulada, pagantes e conversão voltam a ter valores.
- Separador Compras: transações pagas da Creem. Separador Códigos de Promoção: descontos da Creem.
- Nenhuma referência à Paddle no backoffice.

## Fora de âmbito

- Histórico da Paddle (fica só nos exports do backup; não entra no backoffice).
- Migrações de base de dados, alterações ao webhook ou ao checkout.
- Escritas na Creem: a função só faz GET.

## Anti-objetivos

- Mostrar números inventados ou estimados como se fossem reais. Se a Creem falhar, mostra `n/d`
  e um aviso, nunca zero.
- Expor a chave da Creem ou dados pessoais de clientes (sem emails nem nomes na resposta).

## Abordagens consideradas

- **A. API da Creem em direto (escolhida pelo Nuno).** `admin-metrics` lê `transactions/search`,
  `subscriptions/search` e `discounts/search`. Receita real sem mudar o esquema.
- B. Só base de dados: Packs reais + Pro estimado a preço de tabela. Rejeitada: o MRR seria uma
  estimativa e ignoraria descontos e reembolsos.
- C. Webhook grava cada pagamento numa tabela nova. Rejeitada: exige migração em produção e
  importação do histórico, demasiado custo para o ganho.

## Desenho

1. **`supabase/functions/admin-metrics`**: deixa de chamar a Paddle. Com `creemRequest` (GET,
   ambiente decidido por `creemEnvironment()`, que já falha fechado), pagina
   `transactions/search`, `subscriptions/search` e `discounts/search` (página de 100, limite de
   páginas como hoje). Mantém a verificação de admin, `signups_by_month` e as contagens da tabela
   `subscriptions`.
2. **`_shared/adminMetrics.ts`**: `computeAdminMetrics` passa a receber objetos da Creem. A forma
   da resposta mantém-se (mesmos campos) para o frontend mudar pouco:
   - transação paga = `status` pago e `amount_paid > 0`; valor = `amount_paid`; devolvido =
     `refunded_amount`; data = `created_at`; renovação vs nova pelo `type`/subscrição.
   - MRR pago = subscrições ativas cuja última transação teve valor > 0, normalizado a mensal.
     MRR previsto = preço de tabela das subscrições ativas sem cancelamento agendado.
   - pagantes = utilizadores com subscrição Creem paga ativa, ou compra de Packs nos últimos 30 dias
     não reembolsada. A ligação a `user_id` faz-se pela tabela `subscriptions`
     (`creem_subscription_id`/`creem_customer_id`) e `purchases` (`creem_order_id`), nunca por email.
   - descontos: código, tipo, valor, estado, usos e limite, expiração.
3. **Saúde da fonte**: `provider_health: { creem: 'ok' | 'unavailable' }` e
   `financial_data_complete`. Se uma chamada à Creem falhar (ex.: chave sem permissão de leitura),
   a página continua a carregar as contagens da base de dados e os campos financeiros ficam `n/d`.
   O motivo aparece num aviso discreto ("Creem indisponível: sem permissão de leitura").
4. **Frontend** (`AdminOverview.tsx`, `Admin.tsx`): textos "Paddle" passam a "Creem", a condição
   `paddle_data_complete` passa a `financial_data_complete`, rodapé "Fonte: Creem (live)". O
   cartão "Tabela antiga de compras" passa a "Compras de Packs (base de dados)".
5. **Testes**: testes unitários de `computeAdminMetrics` com objetos Creem de exemplo (paga, a 0,
   com FOUNDER50, reembolsada, anual) e o teste de fallback atualizado para a Creem, incluído em
   `npm test`.

## Restrições

- Edge function só chega a produção com deploy manual, token `sbp_` do Nuno e OK explícito.
  O frontend sai pela Vercel, também com OK. Os dois devem sair juntos: o frontend novo com a
  função antiga mostraria tudo `n/d`.
- A chave da Creem pode não ter permissão para ler transações (pendente "corrigir os scopes").
  Validar logo a seguir ao deploy; se faltar, corrigir os scopes no painel da Creem.
- Sem migrações.

## Decisões deixadas a quem implementa

- Nomes exatos dos campos da resposta da Creem (`type`, estados) a confirmar contra a resposta
  real; os testes usam a forma documentada.
- Limite de páginas e tamanho de página, desde que a chamada fique abaixo de ~10 s.
