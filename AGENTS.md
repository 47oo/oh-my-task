# AGENTS.md

`oh-my-task` is a standalone external Cordis plugin for DeepSeek Harness (DSH, `>=0.2.0-0 <1.0.0`). It ships a Node Host ESM bundle (`src/index.ts` → `lib/index.js`) and a Browser/Electron Client bundle (`src/client/index.ts` → `lib/client.js`) in one package. Local `devDependencies` link `@deepseek-ai/*` packages from the sibling `../deepseek-harness` checkout.

## Context pointers

- **Domain glossary:** read [CONTEXT.md](CONTEXT.md) before naming domain concepts, RPC fields, tool descriptions, or UI copy.
- **Architectural decisions:** see [docs/adr/](docs/adr/) (`0001` leaf triad invariant, `0002` `node:sqlite` storage, `0003` DSH IM connector reuse).
- **System architecture & schema:** read [docs/design.md](docs/design.md) before changing storage schema, reminders, AI tools, or Client slots.

## Compiler faces and tracked bundles

Two TypeScript programs isolate Host and Browser code; keep them strictly separate:

- **Host face** (`tsconfig.host.json`, `NodeNext`): `src/index.ts`, `src/shared/**`, `src/host/**`, `src/agent/**`. Import no `src/client/**`, DOM, or React modules.
- **Client face** (`tsconfig.client.json`, `Bundler`, `react-jsx`): `src/shared/**`, `src/client/**`. Import no `node:*` builtins, `src/host/**`, `src/agent/**`, or `src/index.ts`.
- **Shared pure modules** (`src/shared/**`): runtime-agnostic TypeScript (branded types, Zod schemas, triad/time/recurrence/citation logic) safe in both Node and browsers.

**Git-tracked runtime bundles:** `.gitignore` ignores `lib/*` except `!lib/index.js` and `!lib/client.js` so DSH Desktop and CLI can install straight from GitHub. Any change under `src/` requires rebuilding both bundles (`pnpm run build`) and verifying them (`pnpm run test:bundle`) before committing.

## Commands and completion checks

```sh
pnpm run typecheck     # Typecheck Host and Client compiler faces (tsc --noEmit)
pnpm run test          # Vitest unit/shared/host/agent/client tests (node env)
pnpm run build         # Emit lib/types + bundle lib/index.js and lib/client.js (tsdown)
pnpm run test:bundle   # Smoke-test built ESM Host + built Client in DSH __ModuleLoader__
git diff --check       # Verify trailing newlines and clean diff hygiene
```

## Domain & safety invariants

- **Leaf triad hard gate:** Every unfinished leaf task in `tracking`, `blocked`, or `on_hold` MUST have non-empty `nextAction`, valid `actorId`, and valid `followUp`. Only `needs_clarification` exempts the triad.
- **Parent rollup & acceptance:** Parent tasks with active subtasks derive their earliest follow-up time from children. When the last active subtask closes, the parent never silently auto-closes; it requires explicit closure, explicit acceptance triad, or falls back to a default acceptance triad assigned to `person_self` for today.
- **Zero native npm dependencies:** Storage uses Node's built-in `node:sqlite` (`DatabaseSync`) with monotonic `PRAGMA user_version` migrations and WAL mode.
- **Cordis lifecycle and quiescent teardown:** Register every tool, listener, HTTP/RPC route, UI slot, and timer inside `ctx.effect()` / `ctx.on()` with no module-level mutable singletons. Stop admission, drain side AI sessions and background tasks, stop reminder timers, close SSE, and close SQLite in ordered shutdown.
- **AI write safety:** Single creates, updates, check-ins, and completions execute directly with persisted undo snapshots. Deletions and batch mutations require explicit one-shot DSH approval (`ctx.approval`). Never send external IM messages automatically from background timers.
- **Errors and typing:** Throw typed `TaskError` across Host/RPC paths and `TaskToolError` (`HarnessError`) inside AI tools. Keep empty `catch` blocks to a single statement with a descriptive `_error` binding and inline rationale. Avoid `as unknown` casts.
- **UI and localization:** Route all product copy through `src/client/locales.ts` (`en` in sentence case, `zh` idiomatic Chinese) and manifest metadata in `locale/*.json`. Style with CSS Modules using DSH `--dsw-*` design tokens and `font-weight <= 500`.
