# F2: Codex inline-table secrets stay out of argv

## Purpose
`codexConfigProviderArgs` copies a custom provider's TOML into `codex exec -c` overrides. Headers and bearer tokens move to env only when written as separate keys. Two documented TOML shapes put the secret in argv, readable with `ps`:
- `http_headers = { Authorization = "Bearer sk-…" }`
- `foo = { base_url = "…", experimental_bearer_token = "sk-…" }` under `[model_providers]`

## Architecture
- In `server/drivers/codex-config-provider.ts`, expand inline-table values into one entry per leaf key (`{ a = "x", b = { c = "y" } }` → paths `a`, `b.c`) before `overrides` runs. Existing rules then route `http_headers.*` and `experimental_bearer_token` to env.
- Fail closed: an entry under `http_headers` or `experimental_bearer_token` whose value can't be read as a string is dropped, never copied raw.

## Impact map
- `codex-config-provider.ts` (only module). Caller `codex-background-text.ts` → `codexBackgroundArgs` (titles, summaries). No test file exists; add `codex-config-provider.test.ts`.
- Risk: a malformed inline table must not throw; unparseable values are dropped like today's `null` raw.

## Edge cases
- Nested inline tables, quoted keys (`"X-Api-Key"`), commas and `}` inside strings, empty `{}`, arrays inside tables (`[..]` with commas).
- Literal strings `'…'`.

## Acceptance criteria
1. Inline `http_headers` with a secret → secret in env, argv only has the env var name.
2. Inline provider table with `experimental_bearer_token` → token in env, `env_key` names it, token not in argv.
3. Non-secret inline keys (`base_url`, `wire_api`) still reach argv.
4. Existing subtable/dotted shapes behave as before.
5. Unparseable header value → dropped, not in argv.
