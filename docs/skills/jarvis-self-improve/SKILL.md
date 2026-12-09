---
name: jarvis-self-improve
description: Autonomous Jarvis self-improvement (jarvis-antigravity) via Antigravity Swarm, mandatory test gates, Jarvis Self-Signed build, and detached hot-swap rollback; also governs routing to other projects.
---

# Jarvis Self-Improvement & Smart Project Routing

Use this skill whenever Eduardo asks **Jarvis** to modify, fix, or upgrade **Jarvis itself**, or when deciding between self-improvement and delegating work to another Antigravity project.

## 1. Routing Rule: Self-Improvement vs. Other Projects

Always distinguish between improving Jarvis itself and working on another project:

- **Self-Improvement (`jarvis_self_improve` MCP tool / `self_improve_jarvis` sidecar tool)**:
  - Use ONLY when Eduardo asks to change, fix, tune, or add features to **Jarvis itself** (e.g., *"Jarvis, corrige esse bug em você mesmo"*, *"melhora seu filtro de ruído"*, *"adiciona uma opção nas suas configurações"*, *"fix your own panel"*).
  - Do **NOT** trigger self-improvement for normal greetings, questions, or tasks targeting other repos (e.g., *"Oi Jarvis, quanto é 12+5?"*, *"Jarvis, corrige o bug no glow-ai"*, *"Jarvis, abre o Chrome"*).
  - Never perform ad-hoc manual installs over `/Applications/Jarvis.app`; let the autonomous self-improvement pipeline handle the git checkpoint, verification gate, signed build, and detached hot-swap.

- **Other Antigravity Projects (`jarvis_route_antigravity` MCP tool / `antigravity_route` sidecar tool)**:
  - Whenever Eduardo delegates coding, debugging, or project work for **another repository**, ALWAYS call `jarvis_route_antigravity` (or `antigravity_route`) **first**:
    1. **Project-first resolution**: If `status === 'needs_project'`, ask Eduardo which project he wants to work on, naming the top 3 recent project candidates. Never guess across unrelated repositories.
    2. **Open/recent chat discovery (FTS5)**: Check open (`not_fully_idle`) and relevant recent chats in that resolved project from Antigravity's read-only `conversation_summaries.db`.
    3. **Resume vs. New Chat**: If `recommendation === 'ask_resume'`, ask Eduardo whether to continue the open/relevant chat (`topChat.title`) or open a fresh chat before launching work.

## 2. Repository Architecture & Hard Invariants

- **Repository**: `/Users/eduardocarezia/Applications/Apps/jarvis-antigravity`
- **Node 24 PATH**: `PATH="/Users/eduardocarezia/.nvm/versions/node/v24.13.0/bin:$PATH"`
- **Rust PATH**: `PATH="/Users/eduardocarezia/.nvm/versions/node/v24.13.0/bin:$HOME/.cargo/bin:$PATH"`
- **Components**:
  - **Node 24 Sidecar** (`showcase/tauri/sidecar`): ESM modules bundled by esbuild (`./bundle.sh`) into `dist/sidekick.mjs` and `dist/agentrun.mjs`. IPC control socket listens at `~/Jarvis/Data/control.sock` using newline-delimited JSON `{ id, method, params }` -> `{ id, ok, result | error }`.
  - **Rust Tauri 2 Shell** (`showcase/tauri/src-tauri`): Desktop shell, windowing, tray, audio bridge, plus `rnnoise-ffi` Rust staticlib.
  - **macOS Swift Helpers** (`showcase/tauri/src-tauri/voice`, `hands`, `shared`): Compiled by `build.rs` into `binaries/jarvis-voice-<triple>` and `binaries/jarvis-hands-<triple>` (with RNNoise staticlib linked into `jarvis-voice`).
  - **Shared UI & Panel** (`showcase/jarvis`, `showcase/panel`, `showcase/onboarding`): Browser JS UI with `showcase/jarvis/i18n.js` localization.
  - **Global MCP Server** (`mcp/jarvis-mcp.mjs`): Zero-dependency Node stdio MCP server talking to `~/Jarvis/Data/control.sock` with disk fallback.

### Non-Negotiable Invariants

1. **`safety.mjs` & `HANDS_OFF`**: NEVER bypass, disable, or weaken `showcase/tauri/sidecar/safety.mjs` or `HANDS_OFF` rules in `hands/main.swift` / `hands-win/src/logic.rs`. Every file/command/URL/app capability must stay guarded.
2. **100% `pt-BR` / `en` Parity**: Keep `showcase/jarvis/i18n.js` at 100% key parity between `pt-BR` and `en` with **0 missing static keys**, and keep `showcase/tauri/sidecar/test/panelpages.test.mjs` passing with no stray English UI copy in PT-BR views.
3. **Existing Test Invariants**:
   - Preserve the exact `const system = () => (config.lite ? litePrompt() : stablePrompt()) + secondBrainBlock(brain());` line in `sidekick.mjs` (`test/secondbrain.test.mjs`).
   - Preserve verbatim lines checked by `test/voicemode.test.mjs`.
4. **Safe Git Hygiene**:
   - NEVER run `git reset --hard`, `git checkout -- .`, or `git clean -fd` over uncommitted user changes.
   - NEVER commit with `--no-verify`. Commit subjects must match `<emoji> [type] scope: subject` (see `.githooks/commit-msg`).
   - Always add or update unit tests covering any behavior change.
5. **No Direct `/Applications/Jarvis.app` Edits**:
   - During the code-change phase, do NOT run `./build.sh` or replace `/Applications/Jarvis.app`. The pipeline runs the mandatory verification gate, signed release build, and detached hot-swap automatically after edits finish.

## 3. Clean Swarm Usage Inside `jarvis-antigravity`

- For small single-file fixes: edit directly, add a targeted test, and run the relevant tests.
- For changes spanning multiple layers (e.g., Rust/Swift + Sidecar + Panel/i18n + MCP):
  - Spawn **non-overlapping workers** with explicit file ownership (two agents must never edit the same file).
  - Keep `sidekick.mjs`, `tools.mjs`, `panel.js`, and `i18n.js` wiring in a single owner or sequential integration step.
  - Use a dedicated **verifier** worker to review diffs and run the test suites before finalizing.

## 4. Autonomous Pipeline Phases & Mandatory Verification Gate

`showcase/tauri/sidecar/self-improve.mjs` executes five strict phases:

1. **Checkpoint**: Verifies git repo, records `baseCommit`; creates `self-improve/<YYYYMMDD-HHMMSS>-<slug>` branch if clean, or creates a lightweight `jarvis-checkpoint-<ts>` tag if dirty without touching uncommitted files.
2. **Swarm Edit**: Invokes headless `agy --output-format stream-json --dangerously-skip-permissions` with a clean env (`ANTIGRAVITY_*`, `AGY_*`, `JETSKI_*` stripped) and captures `conversationId`.
3. **Mandatory Verification Gate** (with at most 1 auto-repair cycle in the same conversation):
   - `cd showcase/tauri/sidecar && npm test && npm run build`
   - `cd showcase/tauri/src-tauri/rnnoise-ffi && cargo test --release`
   - `cd showcase/tauri/src-tauri && cargo test`
   - Compiled `jarvis-voice --test-rnnoise --test-livemic --test-wake`
   - `node mcp/jarvis-mcp.test.mjs`
   - If the gate still fails after repair, the pipeline **aborts cleanly** and never builds or touches `/Applications/Jarvis.app`.
4. **Signed Build & Manifest**:
   - Verifies free disk space (`>= 500 MB`).
   - Runs `TAURI_BUNDLES=app ./build.sh` in `showcase/tauri`.
   - Verifies `codesign --verify --deep --strict` AND `Authority=Jarvis Self-Signed` (`936660E63DEBE69BCF07DA3E2B20966D02B1165C`) so macOS TCC permissions remain intact across rebuilds.
   - Commits changes on the `self-improve/*` branch and atomically writes `~/Jarvis/Data/pending-update-report.json`.
5. **Detached Hot-Swap & 12s Rollback (`scripts/self-update-apply.sh`)**:
   - Stops running Jarvis cleanly (`SIGTERM` -> `SIGKILL`), clears dead `control.sock`, backs up `/Applications/Jarvis.app` -> `/Applications/Jarvis.app.prev`, copies the signed build with `ditto`, clears quarantine (`xattr -cr`), and launches the new bundle.
   - Polls `control.sock` with `{"id":1,"method":"status","params":{}}` for up to 12 seconds.
   - **Healthy**: exits `0`; newly booted Jarvis consumes `pending-update-report.json`, deletes `.app.prev`, and speaks the PT-BR/EN confirmation aloud.
   - **Crash / Timeout**: kills the unhealthy process, restores `/Applications/Jarvis.app.prev` -> `/Applications/Jarvis.app`, marks `"rolledBack": true` in `pending-update-report.json`, relaunches the previous stable version, and announces the safe rollback.

## 5. Required Summary Lines

When finishing a self-improvement edit turn inside `jarvis-antigravity`, always conclude with two concise one-sentence summary lines (used for post-restart spoken confirmation):

```text
SUMMARY_PT: <resumo curto em 1 frase em português do que foi alterado>
SUMMARY_EN: <short 1-sentence English summary of what was changed>
```
