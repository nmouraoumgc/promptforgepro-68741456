# PromptForge Pro

Vite + React + TypeScript + Tailwind/shadcn, backend em Supabase (projeto `cwrxbxxfaemcvliasycz`), alojamento Vercel.
Pagamentos: Creem (atual) e Paddle (legado, em transição para a Creem).

## Desenvolvimento

O gestor de pacotes de referência é o npm (a Vercel instala com `npm ci`, ver `vercel.json`).

```sh
npm ci
npm run dev    # http://localhost:8080
npm test       # testes p0 (node:test), p1 (vitest) e cron de overrides
npm run lint
npm run build
```

O `npm run build` corre `scripts/postbuild.mjs`, que:

- gera as páginas SEO das lições públicas com leituras anónimas ao Supabase. Precisa de
  `VITE_SUPABASE_URL` e `VITE_SUPABASE_PUBLISHABLE_KEY` no ambiente da shell (o `.env` não é lido por este
  passo; localmente, `set -a; . ./.env; set +a` antes do build);
- pré-renderiza as rotas públicas com Chrome (`CHROME_PATH`, opcional; `PRERENDER=0` para saltar).

## Variáveis de ambiente (frontend)

- `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_PROJECT_ID`
- `VITE_PAYMENTS_CLIENT_TOKEN` (Paddle client token; `test_` = sandbox, `live_` = produção)

## Edge Functions (Supabase)

Em `supabase/functions`. Secrets (só os nomes; nunca guardar valores no repositório):

- IA: `GROQ_API_KEY`, `AI_MODEL`, `AI_REASONING_EFFORT`, `AI_RATE_LIMIT`, `OPENAI_API_KEY`;
  fallback OpenRouter: `OPENROUTER_API_KEY`, `OPENROUTER_MODELS`.
- Creem: `CREEM_API_KEY`, `CREEM_WEBHOOK_SECRET`, `CREEM_MODE`, `CREEM_CHECKOUT_ENABLED`, `CREEM_SITE_ORIGIN`,
  `CREEM_PRO_MONTHLY_ID`, `CREEM_PRO_ANNUAL_ID`, `CREEM_PACKS_ID`.
- Paddle (legado): `PADDLE_LIVE_API_KEY`, `PADDLE_SANDBOX_API_KEY`, `PADDLE_WEBHOOK_SECRET`,
  `PAYMENTS_LIVE_WEBHOOK_SECRET`, `PAYMENTS_SANDBOX_WEBHOOK_SECRET`; transição: `PADDLE_TRANSITION`,
  `PADDLE_TRANSITION_EMAILS_ENABLED`.
- Email: `RESEND_API_KEY`, `RESEND_FROM`, `RESEND_REPLY_TO`.
- Outros: `IP_HASH_SECRET`.

Os segredos do cron (`cron_secret`, `dunning_cron_key`) vivem no Supabase Vault.
