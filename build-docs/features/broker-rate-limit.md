# F5: Composio broker rate limit keyed on IP only

## Purpose
`REGISTRATION_LIMITER` keys on `sha256(ip | user-agent)`. Rotating the User-Agent gives unlimited installations (D1 rows, Composio users) and Grok link rows.

## Architecture
- Both call sites (`cloudflare/composio-broker/src/index.ts` `register`, `src/grok-link.ts`) key on `cf-connecting-ip` only, with IPv6 reduced to its /64.
- One shared helper in the broker so both sites can't drift.

## Impact map
- The two routes and their tests in `cloudflare/composio-broker`. Legitimate users behind one NAT now share a bucket (30/min): acceptable for registration.
- Deploy is the maintainer's (wrangler); this PR changes code only.

## Edge cases
- Missing `cf-connecting-ip` (local `wrangler dev`): one `unknown` bucket, as today.
- IPv4-mapped IPv6, compressed IPv6 (`2001:db8::1`): expand before taking /64.

## Acceptance criteria
1. Same IP, different User-Agents → same limiter key.
2. Two addresses in one IPv6 /64 → same key; different /64 → different keys.
3. IPv4 unchanged.
