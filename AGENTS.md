# AGENTS.md — Karakuri Harness Repository Map & Invariants

> Single source of truth for the shared `/ship` Core/Overlay SDLC harness. Keep this file concise (<= 50 lines).

## 1. Repository Map
- CLI & lockfile manager: `bin/karakuri.mjs` (`init`, `sync`, `verify`, `status`)
- Vendored Core payload copied downstream: `core/` (`.agents/`, `.githooks/`, `scripts/`)
- Overlay scaffolds: `templates/` (`AGENTS.md.tmpl`, `ship.config.json.tmpl`, `repo-guards.mjs.tmpl`, `workflows/`)
- Shared CI / Triage Reusable Workflows & downstream release sync: `.github/workflows/` (`reusable-harness.yml`, `reusable-triage.yml`, `sync-downstream.yml`)
- Downstream registry: `downstream.json`
- Test suite: `tests/karakuri-harness.test.cjs`

## 2. Hard Invariants
- **Zero External Dependencies**: Both `bin/karakuri.mjs` and `core/` must run on standard Node.js 22+ and Python 3.12+ with zero `npm install` or submodule dependencies.
- **Synchronous `runGuards` / `runRepoGuards`**: `core/scripts/guards/run-all-guards.mjs` and downstream `repo-guards.mjs` plugins must remain synchronous (`export function`, never returning a Promise).
- **Composable Agent Overlays**: `.agents/agent-overlays/<name>.md` stays repository-owned and deterministically composes into `.agents/agents/<name>.md` during `sync`, recording both `sha256` and `overlaySha256` in `.agents/karakuri.lock.json`.
- **Two-Layer Separation**: Never bake repository-specific domain rules into `core/` unless opt-in and config-driven via `.agents/ship.config.json` Schema 3 or `.agents/agent-overlays/`.
- Never add suppression directives or `.skip` / weakening hacks in code or tests.

## 3. Fast Local Verification
- `bash -n core/.githooks/pre-commit core/scripts/install-git-hooks.sh`
- `node --check bin/karakuri.mjs core/scripts/guards/*.mjs core/.agents/skills/ship/scripts/*.mjs`
- `node --test tests/karakuri-harness.test.cjs`
