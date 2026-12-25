# AGENTS.md

`kite-cli` — unofficial ESM TypeScript CLI & library (`src/index.ts`) for Zerodha Kite Connect v3 (Node >= 22.19). Places real orders with real money: correctness, safety, and secret handling outrank features.

## Commands

```bash
npm run dev -- <args>        # run CLI from source
npm test                     # vitest (unit, E2E, built-binary smoke)
npm run typecheck            # tsc --noEmit (src, test, *.config.ts)
npm run lint                 # Biome check (CI: `npx biome ci`; fix: `lint:fix`)
npm run build                # tsc -p tsconfig.build.json -> dist/
npm run check:deps           # prod dep budget (scripts/check-deps.mjs)
npm run docs:commands:check  # verify docs/commands.md matches --help
npm run lint:publish         # publint + attw on packed tarball (post-build)
npm run docs:build           # VitePress build (isolated docs/ workspace)
```

- **Command/flag changes:** run `npm run build && npm run docs:commands` and commit `docs/commands.md` (CI fails on drift).
- **Dependencies & hooks:** `.npmrc` sets `ignore-scripts=true` and `min-release-age=1`, so enable `.githooks/pre-commit` once with `npm run hooks:install`. `check:deps` caps runtime deps at 12 direct / 52 closure (update `scripts/check-deps.mjs` intentionally in the same commit).
- **TypeScript:** `erasableSyntaxOnly` (no enums, namespaces, or parameter properties), `noUncheckedIndexedAccess`, `verbatimModuleSyntax`.
- **Testing:** no Kite sandbox — use `--dry-run` against live accounts. Tests mock HTTP in-process (`vitest.config.ts` pins `TZ=Asia/Kolkata`; `test/setup.ts` disables the keyring, sandboxes dirs, and aborts if real-looking `KITE_API_KEY`/`KITE_API_SECRET`/`KITE_ACCESS_TOKEN` are set). `test/smoke.test.ts` auto-builds `dist/cli.js` if missing.

## Architecture boundaries

- `src/commands/*` stays thin (parse, prompt, render); keep networking, validation, batching, and rate limiting in `src/core/*` so library consumers (`src/index.ts`) match CLI behaviour.
- Register commands in `src/commands/register.ts` (lazy-loaded, shared with `kite completion`).
- `src/cli.ts` validates Node version before importing `./run.js`; `dist/cli.js` must keep `#!/usr/bin/env node` (enforced by CI and `check:dist`).
- `src/output/io.ts`: data on stdout, notes/errors on stderr; `writeJson` redacts automatically.
- `src/core/mcp.ts`: intentionally hand-rolled (no MCP SDK, for dep budget) and read-only (no TTY for order confirmations).

## Invariants — do not weaken without a test and a reason

1. **Fail closed on safety (`src/safety.ts`).** Kill switch (`trading.enabled`) blocks order mutations pre-network. For `increasesExposure` actions, `trading.maxOrderValue` refuses and `strictConfirmAbove` escalates on unknown notional value. Order mutations (`mutatesOrders: true`) always confirm regardless of `trading.confirm`; `--yes` is call-site only.
2. **Redact secrets (`src/core/redact.ts`).** Never leak tokens/secrets into logs, errors, or stacks. Call `registerSecret` for runtime tokens; add new secret shapes with a `test/redact.test.ts` case.
3. **Never auto-retry writes (`src/core/client.ts`).** Never retry `POST`/`PUT`/`DELETE` (no Kite idempotency key; 25-edit cap per order). Reconcile ambiguous placements via `buildOrderTag` (`src/safety.ts`). Keep `undici`'s `fetch` (not global `fetch`) and `throwOnError: false` on the retry interceptor.
4. **Key instruments by `EXCHANGE:TRADINGSYMBOL`, never token (`src/core/instruments.ts`).** Exchanges reuse numeric tokens after expiry.
5. **Loose Zod schemas (`src/core/schemas.ts`).** Validate JSON API responses with `z.looseObject(...)` (Kite adds fields without notice) and `z.string()` for statuses (not exhaustive enums).
6. **Multi-account safety (`src/core/profiles.ts`, `src/context.ts`, `src/safety.ts`).** Money-moving previews show Kite's verified `user_id`, not just the profile label. Namespace secrets/sessions via `storagePrefixFor` (`default` stays unprefixed). Explicit `--profile`/`KITE_PROFILE` + `KITE_ACCESS_TOKEN` or `KITE_API_SECRET` fails closed.

## Kite API gotchas

- Sessions expire at 06:00 IST daily; Kite-web login/logout also invalidates API tokens (only detectable via 403).
- Historical data is a paid add-on — 403 there usually means missing permission, not an expired session.
- Rate limits: quotes 1/s, historical 3/s, orders 10/s + 400/min + 5000/day. Order acceptance ≠ execution (check `orders get <id>`).
- `MARKET`/`SL-M` orders (place, modify, GTT, ATO alert legs) require `market_protection` (`-1` for auto band; `src/core/api.ts` defaults it on `placeOrder`/`modifyOrder`).
- Order endpoints only accept requests from the app's whitelisted static IPs (reads and the ticker are unaffected).
- `src/core/ticker.ts` dispatches binary WebSocket packets by **byte length** (8/28/32/44/184), not subscribed mode; index vs tradeable OHLC order differs, and price divisors depend on token segment (`divisorFor`).

## Conventions

- British spelling in user-facing text (`authorise`, `colour`) to match Zerodha/SEBI usage.
- Add user-facing changes to `CHANGELOG.md` under `## [Unreleased]`.
- Release process and docs deployment: `CONTRIBUTING.md`.
