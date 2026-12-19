# NightShift Crucible

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=janitestkr-collab_nightshift-crucible&metric=alert_status)](https://sonarcloud.io/project/overview?id=janitestkr-collab_nightshift-crucible)

An autonomous overnight mutation-hardening and verification harness built in TypeScript on **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), **Tirion CLI**, and **SonarQube Cloud** (fail-closed promotion gate), targeting a standalone deterministic UTC-minute order fulfillment allocator.

- **License:** MIT (`LICENSE`)
- **Runtime:** Node.js 24+ (built-in `node:sqlite`, `node:test`, `--experimental-test-coverage`)
- **SonarQube Cloud:** [Project Overview (`janitestkr-collab_nightshift-crucible`)](https://sonarcloud.io/project/overview?id=janitestkr-collab_nightshift-crucible)
- **Cost & Privacy:** `$0.00`, 100% local inference via Ollama loopback (`127.0.0.1:11434/v1`) and Tirion CLI in isolated git worktrees; offline runs make zero external network requests.

---

## 1. Quickstart & Judge Pull-the-Plug Verification

From a clean clone (no Ollama, Tirion, or cloud tokens required for the deterministic recovery & verification contract):

```bash
npm ci
npm test
```

### Live Crash-Recovery ("Pull the Plug") Contract

1. Pick a fresh UUID (for example `11111111-2222-4333-8444-555555555555`) and start the deterministic Omega 6-stage verification run:
   ```bash
   npm run judge -- --run-id <UUID>
   ```
   The process immediately prints its PID and active stage:
   ```text
   CRUCIBLE_PID=<PID> RUN_ID=<UUID> MODE=judge EPOCH=1 RESUMED=false
   [judge] PID=<PID> item=0 step=verify target=...
   ```
2. While `verify` is executing, open a second terminal and hard-kill **only that printed Node PID**:
   - **Windows (PowerShell / cmd):**
     ```powershell
     taskkill.exe /PID <PID> /T /F
     ```
   - **Linux / macOS:**
     ```bash
     kill -9 <PID>
     ```
3. Confirm the process has terminated, then re-run the **exact same command with the exact same `<UUID>`**:
   ```bash
   npm run judge -- --run-id <UUID>
   ```
   The runner detects the dead PID, increments `lock_epoch`, validates SQLite WAL integrity and input hashes, resumes from the last committed Omega checkpoint without re-executing `DONE` or `RECEIVED` steps, and completes cleanly.
4. Independently audit the SQLite ledger and derived JSONL log:
   ```bash
   npm run audit -- --run-id <UUID>
   ```
5. Generate the self-contained 07:00 AM morning briefing report (`runs/morning-report.html`):
   ```bash
   npm run report -- --run-id <UUID>
   ```

### Audit Pass Criteria (`npm run audit`)

`npm run audit` exits `0` only when **all** invariants hold simultaneously:
- `dbIntegrityOk === true` (`PRAGMA integrity_check` returns `ok`)
- `runCompleted === true`
- `extraStartAfterDone === 0` (zero re-execution of steps already committed `DONE`)
- `resultHashInvariant === true` (every terminal checkpoint has a non-null `step_results` row whose recomputed canonical SHA-256 matches `checkpoint.outputHash`, plus matching `effect_receipts` and event payload hashes)
- `maxDonePerKey <= 1` and `maxEffectsPerKey <= 1` per idempotency key
- `missingOrDuplicateCheckpointSeq === 0` and `missingOrDuplicateEventSeq === 0`
- `hashChainValid === true` (contiguous SHA-256 checkpoint chain from `GENESIS`)
- `accountingMatches === true` (`expectedItems === done + rejected + heldOrQuarantined`) and `activeItems === 0`
- `mainUnchanged === true` (`git rev-parse HEAD` equals recorded `baseSha`)
- `jsonlMatchesDb === true` (`runs/<runId>.jsonl` matches SQLite `events` full payload row-for-row with repo-relative POSIX paths only)

Restarting an already completed `<UUID>` executes `0` new work (`"alreadyCompleted": true, "newWorkExecuted": 0`) and leaves `runs/<runId>.jsonl` byte-identical. Launching a second concurrent runner on an active `<UUID>` is rejected with exit code `3`.

---

## 2. Target Product: Deterministic Order Allocator CLI

The hardened domain library (`src/domain/`, `src/cli/`) processes JSONL order events (`ALLOCATE`, `RESERVE`, `CONFIRM_RESERVATION`, `RELEASE_RESERVATION`, `CANCEL`, `RESTOCK`, `EXPIRE_RESERVATIONS`) against warehouse stock and UTC-minute cutoff/holiday schedules:

- **Integer UTC minutes & integer quantities**, deterministic warehouse tie-breaking by ascending warehouse ID.
- **Cutoff boundary rule:** order is eligible strictly before cutoff (`orderMinuteUtc < cutoffMinuteUtc`).
  - Example: stock `WH-A: 2` + `WH-B: 3` (cutoff `600`), order quantity `5`:
    - At minute `599` (1 min before cutoff): allocates `5` (`WH-A: 2`, `WH-B: 3`), shortage `0`.
    - At minute `600` (exact cutoff): allocates `0`, status `REJECTED`, reason `PAST_CUTOFF`.
- **Idempotent replay:** duplicate `eventId` with identical payload returns the cached decision without double-applying stock mutations; conflicting payload for a seen `eventId` is rejected.
- **Conservation law:** `initialStock === available + reserved + netShipped + quarantined` with zero negative counters.

Run the CLI directly:

```bash
npm run cli -- --warehouses <warehouses.json> --events <events.jsonl>
```

---

## 3. Full Autonomous Shift (`npm run shift`) with Local Ollama & Tirion

`npm run judge` verifies crash-recovery, 4-gate anti-cheat checking, and ledger invariants with zero model dependencies. To run the full local LLM + Tirion integration:

1. Start local Ollama bound to loopback (`127.0.0.1:11434`) with a local coder model (for example `ns-coder` built from `qwen2.5-coder:3b`; for low-RAM hosts you can disable the default host-RAM prompt cache and mmap via `LLAMA_ARG_CACHE_RAM=0`, `LLAMA_ARG_LOAD_MODE=none`, `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_CONTEXT_LENGTH=10240`, `OLLAMA_KEEP_ALIVE=5m`, and `OLLAMA_NO_CLOUD=1`):
   ```bash
   ollama serve
   ```
2. Verify local Omega tool calling and loopback isolation (`externalEndpoints: []`):
   ```bash
   npm run probe -- --cases 3
   ```
3. Ensure `tirion` is installed and reachable on `PATH` (or set `TIRION_BIN`). Before launching an autonomous shift, you may optionally run the 5-case A/B pilot (3 witness obligations + 2 survived mutation sites); `pilot` automatically persists `excludedPilotWitnessKeys` and `excludedPilotSiteIds` to `<stateDir>/pilot-exclusions.json`:
   ```bash
   node dist/src/crucible/runner.js pilot --run-id <PILOT_UUID> --offline-only
   ```
4. Run an autonomous shift (`shift` auto-loads `<stateDir>/pilot-exclusions.json` when present, or accepts `--pilot-exclusions <path>` to exclude all pilot-measured targets). The shift queue alternates disjoint M1–M5 mutation triage slices and bounded reachable untested transition witness obligations, followed by disjoint oracle slices (configurable via `--oracle-slices` and `--streams-per-slice`, defaulting to `60` slices × `50,000` streams):
   ```bash
   npm run shift -- --run-id <UUID>
   npm run calibrate -- --run-id <UUID>
   ```
5. Independently replay any verified transition witness (`replay-witness`) or write a standalone fail-closed Sonar promotion receipt (`check-candidate`) for a verified local candidate branch:
   ```bash
   node dist/src/crucible/runner.js replay-witness --run-id <UUID> --item-id <ITEM_ID>
   node dist/src/crucible/runner.js check-candidate --run-id <UUID> --item-id <ITEM_ID>
   ```

### Verified Unattended Shift Run (`runs/shift-20261218-865dd7b5.jsonl`)

Before archiving the raw run log and briefing report in `runs/`, the shift executed continuously in a single epoch on pinned `baseSha` `dc1c23bd69963a6c6d3508fd137451a26e820026` (`--oracle-slices 360 --streams-per-slice 200000`, with `pilot-exclusions.json` excluding `3` pilot witness transitions and `2` pilot mutation sites from prior local pilot runs; those separate pilot JSON files are kept outside this repository, and the resulting `469`-item post-exclusion queue is recorded directly in `runs/shift-20261218-865dd7b5.jsonl`):

| Metric | Verified Value |
|---|---|
| Run ID / Base SHA | `shift-20261218-865dd7b5` / `dc1c23bd69963a6c6d3508fd137451a26e820026` |
| Window (UTC) | `2026-12-17T20:43:19.862Z` to `2026-12-18T05:54:14.483Z` |
| Active Work / Wall Span | **`31,969.718 s` (`8h 52m`)** / `33,054.621 s` (`9h 10m`) |
| Restarts / Human Inputs / Max Gap | `0` / `0` / `2.489 s` (limit `< 300 s`) |
| Ledger Audit (`audit` at `baseSha`) | `passed: true`, `shiftEligible: true`, `hashChainValid: true`, `extraStartAfterDone: 0`, `jsonlMatchesDb: true`, `jsonlNoLocalPaths: true` |
| Queue Accounting | `469 / 469` (`395 DONE`, `74 REJECTED`, `0 QUARANTINED`, `0 ACTIVE`) |
| Baseline Mutation Score (per-site) | `107 killed / 170 scored` (`62.9%`) across `86` disjoint batches (`172` unique sites; `1` `typeError` batch excluded from denominator) |
| Tirion Edits & Gate Outcomes | `11 / 72` clean `apply_patch` diffs (`8` mutation tests: `5` stopped at `FIX_INTEGRITY`, `3` compiled & passed all baseline tests before Gate 4 `KILL_PROOF` rejected them as placebo tests on `src/domain/validation.ts:20, 24, 138`; `3` witness JSONs: `2` `REJECTED_SCHEMA`, `1` `REJECTED_UNREACHABLE`); **`0` code patches promoted** (`main` untouched) |
| Cross-Property Oracle Slices | `360` disjoint slices × `200,000` streams = **`72,000,000` streams** (`288,000,000` invariants, `12,000,000` oracle comparisons, **`0` anomalies**) |
| Log Artifact / Host RAM | `10,992` events (`12,681,798 B` LF JSONL), `373` heartbeats, free RAM `4.62–7.80 GB` (`>= 4.0 GB` floor) |

*Note on `mainUnchanged` & follow-up fixes: `npm run audit` checked `HEAD === dc1c23b` with exit `0` against the private local SQLite ledger immediately after the shift completed, before the archive commits added `runs/shift-20261218-865dd7b5.jsonl` and `runs/morning-report.html`. Follow-up fixes to `src/crucible/morning-report.ts` (per-site mutation counting, `selectedTargetId` attribution, ledger-audit button wording, and layout polish) were used to render the archived HTML, and follow-up prompt-template fixes in `src/crucible/crew.ts` (per-kind witness schema keys and target-line context preservation) were committed after `dc1c23b` without altering the archived shift log.*

### Coverage & LCOV Generation

Generate real TypeScript-mapped LCOV coverage (`coverage/lcov.info`) using Node 24's built-in `--experimental-test-coverage` + `--enable-source-maps` (zero third-party coverage packages):

```bash
npm run test:coverage
```

This verifies that combined `src/domain/` + `src/cli/` line coverage is `>= 80%` and normalizes `SF:` paths to POSIX `src/**/*.ts` for SonarQube Cloud (`sonar-project.properties`).

### Environment Variables (100% Portable Defaults)

| Variable | Default | Purpose |
|---|---|---|
| `TIRION_BIN` | `"tirion"` | Path or command name for the Tirion CLI binary |
| `TIRION_INSTRUCTIONS_FILE` | *(unset)* | Optional concise instructions file passed to Tirion if present |
| `CRUCIBLE_STATE_DIR` | `.crucible-state/` | Local SQLite WAL ledger, locks, and step receipts directory |
| `CRUCIBLE_TMP_DIR` | `os.tmpdir()` | Parent directory for ephemeral git worktrees and verification sandboxes |
| `CRUCIBLE_OLLAMA_URL` | `http://127.0.0.1:11434/v1` | Loopback OpenAI-compatible local Ollama endpoint (non-loopback blocked) |
| `OMEGA_LOCAL_MODEL` | `"ns-coder"` | Local Ollama model ID used by Omega agents |
| `SONAR_PROJECT_KEY` | *(unset)* | SonarQube Cloud project key (when unset, gate stays fail-closed `PENDING_LOCAL`) |
| `SONAR_TOKEN` | *(unset)* | SonarQube Cloud Bearer token for read-only issue/gate queries |
| `SONAR_PR` / `SONAR_BRANCH` | `main` | Pull request number or branch bound to the SonarQube Cloud analysis |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud base URL (overridable to `127.0.0.1` for local mock tests) |

---

## 4. Architecture & 4-Gate Anti-Cheat Verification

```text
  [1. Scout]  -->  [2. Plan]  -->  [3. Patch]  -->  [4. Verify]  -->  [5. Gate]  -->  [6. Handover]
   AST M1-M5       Omega Triage    Tirion CLI       4-Gate Read-Only  SonarQube Cloud  Morning Report
   & Oracle        (127.0.0.1)     Git Worktree     Anti-Cheat Suite  Fail-Closed SHA  (runs/*.html)
```

1. **Durable 6-Stage Omega Relay (`src/crucible/ledger.ts`, `src/crucible/crew.ts`):**
   - Single-file SQLite WAL (`PRAGMA synchronous = FULL`, single writer, PID lock + monotonic `lock_epoch` fencing).
   - Canonical SHA-256 `itemId = H([baseSha, kind, targetKey, seed, policyHash])` and `idempotencyKey = ns1/<runId>/<itemId>/<step>/<inputHash>`.
   - Each stage commits `INTENT` before execution, persists isolated artifacts and `RECEIVED` immediately after execution, and atomically commits the Omega `after_superstep` checkpoint + `DONE` + effect receipt + derived JSONL event in one transaction.
2. **Compiler-API Single-Node Mutator (`src/crucible/mutator.ts`, `src/crucible/mutator-runner.ts`):**
   - Five strict type-checked operators (`M1` numeric `<`/`<=`/`>`/`>=`, `M2` boolean `&&`/`||` whose RHS passes the static AST filter excluding calls, `new`, tagged templates, `await`/`yield`, `delete`, assignments, and `++`/`--` updates, `M3` single `if` null/undefined `===`/`!==` guard, `M4` numeric `+`/`-` outside `for`-loop headers passing the static AST/type filter excluding float literals, `/` division, float constants, and float-returning built-ins like `parseFloat`/`Number`/non-integer `Math.*`, `M5` non-literal sync boolean return negation) applied via in-memory overlay with immutable `src/`. Note: property getters with hidden side effects and user functions returning fractional values cannot be excluded by static AST filtering alone without whole-program purity/type refinement, since TypeScript `number` is IEEE-754 float64.
3. **Independent Read-Only 4-Gate Anti-Cheat Verifier (`src/crucible/verifier.ts`):**
   - **Gate 1 — `SCOPE`:** enforces pre-registered `allowedPaths`, `<= 60` total diff lines, max 1 new test file (or 1 function + 1 regression file for fixes), and blocks deletes/renames/symlinks/config edits.
   - **Gate 2 — `TEST_PRESERVATION`:** verifies SHA-256 identity of existing tests, helpers, and `package.json`, ensures zero missing baseline test IDs and non-decreasing assertion counts across the full default baseline suite, and blocks `.skip`/`.only`/`.todo`, `@ts-ignore`, `eslint-disable`, `NOSONAR`, snapshot updates, empty `catch`, and vacuous assertions via AST & comment scanning.
   - **Gate 3 — `FIX_INTEGRITY`:** rejects removed exports, decreased validation guards, `process.env` / hardcoded case branches in `src/`, and target mocking; compiles cleanly and passes full baseline suite + 2 unseen-seed property runs + zero regressions across all confirmed baseline-killed sites (`priorKilledSiteIds`, persisted in SQLite and rehydrated across restarts without truncation).
   - **Gate 4 — `KILL_PROOF`:** proves new tests pass on clean base and fail with `AssertionError` on the exact target mutant (while the full default baseline suite still passes on the mutant); for product fixes, proves the regression fails on unpatched base and passes on patched candidate. Cross-kill detection only credits sites confirmed to survive the full baseline suite. Verified candidates are committed onto an isolated local branch (`crucible/cand-<run>-<item>`, leaving `main` immutable) with `candidateHeadSha !== baseSha`.
4. **Transition Witness Obligations (`src/crucible/obligations.ts`):**
   - Captures lossless baseline domain transitions in an isolated temp copy of `dist/`, enumerates bounded reachable untested transition obligations (`<= 4` events, qty/stock `1..2`, warehouses `1..2`), and executes only the requested `transformId` (`conservation`, `redelivery`, or `warehouse_reversal` with `warehouses.length >= 2`).
   - Enforces recursive schema validation (rejecting nested `expectedOutput`/`code`/`__proto__`/`constructor`/`prototype` and malformed entries with `REJECTED_SCHEMA`), single-file witness output, `eventId`-stripped novelty hashing persisted/rehydrated across restarts, exact full `matchedObligationKey === true` for `GAP_CLOSED`, and event-deletion minimization with deterministic 2x reproduction matching both violation kind and canonical expected/observed values (otherwise `HOLD_FLAKY_VIOLATION`).
   - Verified witnesses are kept strictly separate from code patches (`entryKind: "witness"`, `sonarPromoted: false`, `mergeCommand: null`) and can be replayed offline via `replay-witness`.
5. **Fail-Closed SonarQube Cloud Promotion Gate & `check-candidate` Receipts (`src/crucible/sonar.ts`, `.github/workflows/sonar.yml`):**
   - Uses default SonarQube Cloud Quality Gate with zero custom exclusions (`sonar-project.properties`).
   - Binds `projectKey + baseSha + headSha + analysisId + gateStatus + utc` via SonarQube Cloud Web API (`/api/qualitygates/project_status`, `/api/project_analyses/search`, `/api/project_pull_requests/list`, `/api/issues/search`, `/api/hotspots/search`, `/api/measures/component`).
   - Fail-closed: rejects promotion if `candidateHeadSha === baseSha`, on `NONE`, `ERROR`, `NOT_COMPUTED`, `WARN`, HTTP/network errors, base branch drift, stale/synthetic/inconsistent `analysisId` or SHA, missing or mismatched `component.key`, empty/malformed hotspots JSON (`{}` without `Array.isArray(hotspots)` and finite `paging.total === 0`), any unreviewed security hotspot (`TO_REVIEW`), or if any of the 5 required new-code metrics (`new_bugs`, `new_vulnerabilities`, `new_maintainability_rating`, `new_coverage`, `new_duplicated_lines_density`) is missing/null or breaches threshold (`new_coverage < 80%`, `new_duplicated_lines_density > 3%`, `new_bugs > 0`, `new_vulnerabilities > 0`, maintainability below `A`).
   - `check-candidate` evaluates a recorded candidate item against the exact same fail-closed gate and writes a standalone receipt (`VERIFIED`, `HOLD`, or `PENDING_LOCAL`) with SHA-256 `receiptHash`. Nighttime runs hold zero remote write or merge permissions; unanalyzed local candidates stay `LOCAL_VERIFIED_PENDING_SONAR` until CI analyzes the exact `candidateHeadSha`.
6. **`auditRun` vs. `shiftEligible` Separation (`src/crucible/ledger.ts`):**
   - `npm run audit` reports both `auditRun` (`passed`) and `shiftEligibility` (`shiftEligible`).
   - `auditRun.passed === true` verifies ledger integrity, crash-recovery idempotency, hash-chain continuity, zero duplicate starts after `DONE`, and base immutability—and passes on short `judge` or resumed runs.
   - `shiftEligibility.shiftEligible === true` additionally requires `mode === "shift"`, `auditRun.passed === true`, `0` restarts/resumes (single epoch), `0` human interventions, `maxUnexplainedGapSec < 300s`, and `activeWorkSec >= 21,600s` (6h), where `activeWorkSec` is computed strictly as the merged union of actual item execution intervals (`INTENT`/`START` -> `DONE`/`HOLD`/`REJECTED`/`QUARANTINED`), excluding empty epoch wall time and 0-item heartbeats.

---

## 5. Honest Scope & Known Limits

- **Deterministic judge path vs. full LLM shift:** `npm run judge` runs without Ollama or Tirion to make crash-recovery and 4-gate verification reproducible on any machine (`auditRun.passed === true`, `shiftEligible === false`). End-to-end local model triage, pilot exclusion, and Tirion worktree editing are exercised separately via `npm run probe`, `pilot`, `npm run calibrate`, and `npm run shift`.
- **OS measurement boundary:** The 17/17 crash-recovery matrix (`test/crucible-recovery.test.ts`: 5 crash hooks x 3 repetitions + completed-run restart + concurrent-runner rejection) was measured on both Windows (using `taskkill.exe /PID <PID> /T /F` where hard termination applies) and Linux `ubuntu-latest` GitHub Actions CI run `#50242337780` (attempt 1: `166/166` PASS, `17/17` recovery cases on Linux using `SIGKILL` where hard termination applies, `domainAndCli 95.42%` `2,313/2,424`, `overallSrc 84.37%` `14,796/17,537`). macOS remains unmeasured.
- **Subprocess cleanup:** On Windows, `taskkill /T /F` terminates the full child tree; on POSIX systems, orphaned grandchildren depend on OS process-group isolation.
- **External side-effect boundary:** Exact once-only invocation of an external CLI cannot be mathematically guaranteed if the host loses power mid-call. If a `patch` step dies after writing `external.invoked` and before recording a valid `RECEIVED` receipt, resume quarantines the item rather than re-invoking Tirion blindly.
- **Local hardware budget:** Unattended `shift` mode monitors host memory and halts cleanly (`HOLD`) if free RAM drops below `4.0 GB`. SQLite state (`.crucible-state/`) and raw logs (`runs/`) are gitignored by default.

---

## 6. AI Tooling Disclosure (Rule 03)

- **Tirion CLI (`v0.5.0.983`, local Ollama `ns-coder`):** Used for domain/CLI implementation, boundary tests, bug fixes, and isolated worktree edits during development and autonomous shifts. Tirion session IDs are recorded directly in git commit history (including `8b327ce` `sess_2210f7ad4a22573c`, `985b82f` `sess_4dc006545dead11d`, `2ad3888` `sess_cbcff1af6288379b`, `078704b` `sess_edacee110ccedf09`, `76d04d4` `sess_a280227e4c76a5b7`, and `2a73e42` `sess_17835375da694049`).
- **Omega (`@future-agi/omega-core@1.4.2`, `@future-agi/omega-sdk@1.4.2`, `@future-agi/omega-memory@1.4.2`):** Orchestrates the 6-stage durable workflow relay (`AgentWorkflowRunner`), checkpoint recovery, and local mutation-triage tool calling over loopback (`127.0.0.1:11434/v1`).
- **Auxiliary AI Tools:** **Antigravity (Gemini 4 Neon)** and **OpenAI Codex (GPT-6.3 Astra)** were used for architecture planning, verification harness scaffolding, pre-publication auditing, and documentation editing. All code, tests, coverage metrics, and crash-recovery runs were executed and verified locally on this repository.
