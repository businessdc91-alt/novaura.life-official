# NovAura Sovereign OS — Workspace Guardrails & Verification Rules

## Scope & Co-Working Boundaries
- Keep changes strictly inside `z:\Novaura platform\novaura OS soveriegn\` (plus top-level `MASTER_AUDIT_TODO.md` and `novaura_complete_overview_master.json` when logging completed work).
- Do NOT modify sibling repositories (`NovAura-WebOS/`, `Novaura-Desktop/`, `Novaura-Ops/`, etc.) unless explicitly requested.
- Respect active co-agent ownership boundaries: do NOT edit `sentinel/*`, `aunlock/*`, `tor*`, `src-tauri/src/preview.rs`, or bump Dexie `version(25)` without explicit user approval.
- Never run `git commit` or `git push` unless explicitly instructed.

## 6-Point Adversarial Branching Gate (Apply Before Calling Any Feature Done)
1. **Lifecycle & Non-Empty State**: Test populated DBs/stores, tab unmount/remount, mid-async project/store/track switching, rename cascades, deletion of active items, and running the flow twice.
2. **Negative-Path Triggers**: For every parser, regex, webhook handler, intent router, or auto-patcher, test ordinary and hostile inputs that must NOT trigger or mutate state.
3. **Strict Math & Scale Invariants**: Assert exact numerical/format invariants (e.g., 1-bit pixel sets, exact pan/fee/shipping math, `NaN`/0/huge inputs) and verify realistic full-scale CPU/RAM budgets (e.g., 3–10 min audio, 600+ line files).
4. **Concurrency, Replays & Resource Cleanup**: Guard polling loops, double-clicks, and webhooks with idempotency/in-flight locks; cancel async runs on unmount/switch; dispose timers, listeners, `AudioContext`/mic streams, Monaco URIs, and spawned child processes.
5. **Fallback Honesty & Fail-Closed**: Never silently degrade to unverified defaults or mislabel offline DSP/heuristics as neural/settled; fail closed on unknown providers or modes.
6. **End-to-End Policy Blast Radius**: Enforce Air-Gap Lock across every outbound JS, Rust, mesh, and model path; validate external URLs against open redirects (`//`) and `javascript:`; enforce protected paths case-insensitively on Windows (e.g., `.cybeni/`).

## Mandatory Verification Gates
- **JS Tests**: `npm test` (must have `0` failures).
- **Rust Tests & Typecheck (Windows Gotcha)**: Run `npm run tauri:test` and `npm run tauri:check` with `BypassSandbox: true` because Windows `subst N:` fails with `Access denied` inside the sandbox.
- **Lint & Bundle**: `npx oxlint` on all touched/added JS/JSX/MJS files (`0` errors, `0` new warnings) and `npx vite build` (exit `0`).
- **Live Browser E2E**: For UI/end-to-end pillars, run standalone headless Edge smoke scripts (`scripts/smoke/pillar*.mjs`) using self-managed `ensureViteServer(baseUrl)` on unique ports, assert `0` uncaught `pageerror`s, verify positive + negative/replay flows, and visually inspect screenshots with `read_file`.
- **Ledger Sync**: Update `MASTER_AUDIT_TODO.md` and `novaura_complete_overview_master.json`, then validate JSON syntax via `node -e "JSON.parse(...)"`.
