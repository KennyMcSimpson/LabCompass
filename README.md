<div align="center">

<img src="assets/logo.svg" alt="LabCompass logo" width="92" />

# LabCompass

**Keep AI research agents causally rigorous and on-course: lock hypotheses, verify Step-1 lesions bidirectionally, block drop-in capacity creep and benchmark cherry-picking, and catch 12 classes of ML bugs — at zero LLM cost.**

[![CI](https://img.shields.io/github/actions/workflow/status/KennyMcSimpson/LabCompass/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/KennyMcSimpson/LabCompass/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-0.1.0-0ea5e9?style=flat-square)](CHANGELOG.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.15-16a34a?style=flat-square)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10b981?style=flat-square)](package.json)
[![Tests](https://img.shields.io/badge/tests-19%2F19%20passing-10b981?style=flat-square)](test)
[![License: MIT](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](LICENSE)

[Why LabCompass](#why-labcompass) · [30-Second Demo](#30-second-quick-start) · [Four Deterministic Pillars](#four-zero-llm-pillars) · [Host Matrix](#four-host-compatibility-matrix) · [CLI Reference](#cli-reference) · [Safety](#safety--engineering-guarantees)

</div>

---

## Why LabCompass

AI coding and research agents rarely fail because they cannot write PyTorch scripts. They fail along four predictable research-drift arcs:

1. **Silent Mechanism Drift & Zombie Stacking**: A hypothesis misses its prediction, and instead of lowering confidence or revising the root cause, the agent stacks `regularizer -> teacher -> gate -> extra layer`, or quietly swaps your scientific mechanism for a generic recipe.
2. **Accidental / Confounded Gains**: A headline metric ticks up `+2%` because a "loss-only" edit smuggled extra projection capacity, cherry-picked per-task configs, or dropped failed samples — while the original diagnostic lesion never actually improved.
3. **Classic Silent ML Footguns**: Fitting scalers on eval/test splits, applying decoupled `AdamW` weight decay to gradient-zeroed frozen layers, inverting LoRA scaling (`r / alpha`), truncating CoT thinking budgets (`<= 512`), or hardcoding dataset names and layer indices inside core Method code.
4. **Irreversible Eval Contamination & Macro Drift**: Repeatedly peeking at held-out test sets during iteration, or manually transcribing numbers into LaTeX tables that quietly drift from source JSON receipts.

**LabCompass turns pure-prose research discipline into deterministic `$0` CLI audits, tamper-evident `.research/` ledgers, and zero-noise lifecycle hooks — with zero LLM calls and zero npm dependencies.**

| Research Failure Mode | Pure-Prose Prompts Alone | With LabCompass (`$0` LLM Cost) |
|---|---|---|
| **Loss-only claim hides extra layers** | Passes code review unnoticed | `compass audit-diff --base main --scope loss` deterministically catches `P0_DROPIN_CAPACITY_CREEP` |
| **Metric up, original bug still alive** | Agent declares causal victory | `compass verify-gain` checks Step-1 lesion delta; tags unverified gains `UNVERIFIED_CORRELATION_ONLY` |
| **Failure -> stack teacher -> stack gate** | Infinite patchwork sprawl | `compass record dead-end` + PreToolUse hook trigger `ZOMBIE_STACKING_ALERT` after 2 unrevised failures |
| **Per-task tuned variants & dropped denominators** | Buried in big tables | `compass bench-check` blocks `P0_CHERRY_PICKED_VARIANT` / `P0_DENOMINATOR_DROP` & surfaces counterexamples |
| **ML leakage, frozen decay, eval bloat** | Discovered after burning GPUs | `compass check` runs a 12-rule Python stdlib AST linter + corpus-overlap/license packs + LaTeX↔JSON bijection |
| **Repeated test-set peeking** | "Confirmatory" claim silently invalid | `compass record unseal` applies an irreversible 1st=`CONFIRMATORY`, 2nd+=`POST_HOC_EXPLORATORY` watermark |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg" />
    <img src="assets/architecture-dark.svg" alt="LabCompass Four-Stage Zero-LLM Causal Rigor Pipeline" width="100%" />
  </picture>
</p>

---

## 30-Second Quick Start

Requires **Node.js `>= 22.15.0`** (zero runtime dependencies) and **Python 3** (stdlib `ast` only, for Python code scanning).

```bash
# 1. Run the <200ms zero-API-key live showcase in an isolated OS temp sandbox
node bin/compass.mjs demo

# 2. Check local runtime & host readiness
node bin/compass.mjs doctor

# 3. Preview non-destructive installation for Antigravity, Claude Code, or Codex
node bin/compass.mjs install --host antigravity --dry-run
node bin/compass.mjs install --host claude-code --dry-run
node bin/compass.mjs install --host codex --dry-run
```

<details open>
<summary><strong>Actual Verbatim Output of <code>node bin/compass.mjs demo</code> (0 API Keys, ~168ms)</strong></summary>

```text
LabCompass v0.1.0 — Live Zero-LLM Causal Rigor Demo (168.0ms, 0 API keys)
====================================================================================

[1/4] Pre-Run 12-Rule AST + Drop-In Isolation Audit (154.1ms)
  Preflight  : 4 P0, 5 WARN (P0_PRETRAIN_OVERLAP, P0_FIT_ON_EVAL_DATA, P0_ADAMW_FROZEN_DECAY, WARN_HARDCODED_INSTANCE, WARN_MAGIC_CONSTANT, WARN_DIAGNOSTIC_IN_EVAL)
  Drop-In    : scope=loss diff flagged 1 violation (P0_DROPIN_CAPACITY_CREEP)

[2/4] Unified External Benchmark Table Audit (0.4ms)
  Detected   : 3 P0, 2 WARN (WARN_MISSING_SIMPLE_BASELINE, P0_CHERRY_PICKED_VARIANT, P0_DENOMINATOR_DROP, WARN_COUNTEREXAMPLE_PRESENT)
  Counterex. : 1 negative slice surfaced for main text (Shift-B: -0.7)

[3/4] Bidirectional Lesion Audit & Zombie-Stacking Breaker (7.1ms)
  Gain #1    : macro_f1 +2.4, lesion 0.24 -> 0.25 => UNVERIFIED_CORRELATION_ONLY
  Gain #2    : macro_f1 +3.2, lesion 0.24 -> 0.08 => BIDIRECTIONAL_VERIFIED
  Stacking   : 2 unrevised dead-ends on H1 => zombieStackingAlert=true

[4/4] Irreversible Sealed-Eval Watermark (2.9ms)
  Touch #1   : CONFIRMATORY (single-shot confirmatory)
  Touch #2   : POST_HOC_EXPLORATORY (permanent watermark)
```

</details>

---

## Four Zero-LLM Pillars

### 1. SHA-256 Research Compass & 4-Slot Hypothesis Ledger (`init`, `hypothesis`, `verify-gain`, `pivot-note`)
- Locks problem provenance, protected core mechanism, authoritative baselines, Phase-0 falsification gates, forbidden detours, and sealed evaluation splits in `.research/compass.json`.
- Separates `exploratory-probe` ("worth trying under a bounded budget") from `targeted-fix` ("causal intervention"), requires competing explanations and a Step-1 diagnostic lesion metric, and closes the loop via **`compass verify-gain`** (`BIDIRECTIONAL_VERIFIED` vs. `UNVERIFIED_CORRELATION_ONLY`).
- Tracks consecutive unrevised failures in `.research/dead-ends.jsonl` and triggers an anti-stacking circuit breaker after 2 failures without revising or lowering root-hypothesis confidence.

### 2. Pre-Run 12-Rule ML AST Linter & Drop-In Isolation Diff Auditor (`check`, `audit-diff`)
- **8 Scientific Validity & Leakage Rules**: hardcoded sealed-eval paths, decoupled `AdamW` weight decay on gradient-zeroed frozen layers, unshuffled training/probe `DataLoader`, `fit`/`fit_transform` on eval/test/mixed tensors, missing group splits on subject/patient IDs, truncated CoT budgets (`<= 512`), inverted LoRA scaling (`r / alpha`), and GPU-CPU `.item()` sync inside eval loops.
- **4 Causal Minimalism Rules**: dataset-name branching or interior layer-index hardcoding inside Method code (`WARN_HARDCODED_INSTANCE`), unexplained empirical magic constants (`WARN_MAGIC_CONSTANT`, exempting stability epsilons like `1e-8`), `>= 4`-term patchwork loss stacking (`WARN_PATCHWORK_LOSS`), and heavy diagnostic dumps/hooks wired inside full benchmark loops (`WARN_DIAGNOSTIC_IN_EVAL`).
- **Git Drop-In Isolation Audit**: `compass audit-diff --base main --scope loss` deterministically flags `P0_DROPIN_CAPACITY_CREEP` when a claimed mechanism-only diff adds new learnable layers or parameters (`nn.Linear`, `nn.Conv*`, `nn.Parameter`, etc.).
- **Pluggable Corpus-Overlap & License Packs + LaTeX Bijection**: Ships `data/public-packs.json`, accepts custom lab packs via `.research/packs/*.json` or `--pack <file.json>`, and checks `--tex` numeric macros against source `--metrics` JSON.

### 3. Unified External Benchmark Integrity Auditor (`bench-check`)
- Parses `.json` or `.csv` evaluation tables with zero dependencies.
- Blocks per-task variant cherry-picking (`P0_CHERRY_PICKED_VARIANT`), self-only comparisons without external baselines (`P0_MISSING_EXTERNAL_BASELINE`), incompatible split/metric comparisons (`P0_INCOMPATIBLE_COMPARISON`), and silent sample drops (`P0_DENOMINATOR_DROP`).
- Outputs a clean opening **External Benchmark Comparison Markdown table** and automatically lifts negative slices into a mandatory **Counterexamples (Keep in Main Text)** list.

### 4. Zero-Noise Lifecycle Hooks & Cross-Host Skill (`hooks/dispatch.mjs`, `skills/lab-compass/`)
- **PreToolUse**: Guards unannounced local heavy training (`COMPASS_LOCAL_TRAIN_NOTIFIED=1`), unregistered sealed held-out eval reads/shells, large checkpoint `git add`, and training runs launched while an active hypothesis has a `ZOMBIE_STACKING_ALERT`.
- **Stop**: Emits a 0-token advisory `metadata.user_markdown` banner on Antigravity (never triggers repeated model replies) when unresolved P0 findings exist within 6 hours; strict blocking is opt-in via `COMPASS_STOP_MODE=block`.
- **Skill + 4 On-Demand Playbooks**: Domain-agnostic `SKILL.md`, Codex `agents/openai.yaml`, plus `correction-playbook.md`, `anti-drift-gates.md`, `overnight-and-swarm.md`, and `writing-and-collab.md`.

---

## Four-Host Compatibility Matrix

| Host | Install Command | Skill | CLI | Live Hooks | Notes |
|---|---|---|---|---|---|
| **Google Antigravity** | `node bin/compass.mjs install --host antigravity` | Full (`SKILL.md` + 4 playbooks) | Bundled | `PreToolUse` + 0-token `Stop` | Pure-copy to `~/.gemini/config/plugins/lab-compass`, zero `config.json` edits |
| **Claude Code** | `node bin/compass.mjs install --host claude-code` | Full (`SKILL.md` + 4 playbooks) | Direct / PATH | Compatible dispatcher (`--host claude-code`) | Pure-copy to `~/.claude/skills/lab-compass` (respects `CLAUDE_CONFIG_DIR`) |
| **OpenAI Codex** | `node bin/compass.mjs install --host codex` | Full + `agents/openai.yaml` | Direct / PATH | CLI preflight | Pure-copy to `~/.codex/skills/lab-compass` (respects `CODEX_HOME`) |
| **Standalone CLI / CI** | `node bin/compass.mjs <cmd>` | Any markdown reader | Full 14 commands | GitHub Actions / local CI | Cross-platform Linux, macOS, Windows |

---

## CLI Reference

```bash
# Lock the research mainline
node bin/compass.mjs init --root . --project MyStudy \
  --problem "Calibration degrades under label-prior shift" \
  --problem-source "Dev error slice audit (ECE 0.14 vs 0.04)" \
  --core "Parameter-free logit-prior adjustment" \
  --baselines "Official-TempScaling,ZeroParam-Prior" \
  --phase0 "ECE < 0.06 on dev-shift" \
  --fallback "Revert to zero-param baseline if ECE >= 0.06" \
  --sealed-eval "data/sealed_eval/holdout.json"

# Register a 4-slot falsifiable hypothesis
node bin/compass.mjs hypothesis add --root . --id H1 --mode targeted-fix \
  --observation "Errors concentrate in minority classes under shift" \
  --lesion-metric "minority_ece" --lesion-baseline 0.24 --lesion-direction down \
  --mechanism "Uncompensated prior shift skews softmax margins" \
  --competing "Backbone capacity underfitting,BatchNorm stat drift" \
  --prediction "Prior shift cuts minority_ece below 0.10 without updating backbone weights" \
  --counterfactual "Run post-hoc temperature scaling on existing logits first"

# Run full $0 preflight, drop-in diff audit, and benchmark table check
node bin/compass.mjs check --root . --tex tables/macros.tex --metrics results/metrics.json
node bin/compass.mjs audit-diff --root . --base main --scope loss
node bin/compass.mjs bench-check --table results/main_table.csv

# Close the bidirectional causal loop after observing a gain
node bin/compass.mjs verify-gain --root . --hypothesis H1 \
  --metric macro_f1 --metric-before 72.0 --metric-after 75.2 \
  --external-baseline 73.1 --lesion-after 0.08

# Log failures, revise hypotheses, generate a grounded 1-paragraph pivot note, or hand off
node bin/compass.mjs record dead-end --root . --hypothesis H1 --summary "Entropy loss" --why "Lesion unchanged"
node bin/compass.mjs hypothesis revise --root . --id H1 --why "Entropy did not reduce minority_ece"
node bin/compass.mjs pivot-note --root . --hypothesis H1
node bin/compass.mjs brief --root . --write
```

---

## Safety & Engineering Guarantees

- **Zero Delete APIs in Production Code**: All persistent writes use atomic temp-file-and-rename or append-only `.jsonl` ledgers. Verified automatically by `npm run scan`.
- **Zero Shell Execution**: Child processes (`python`, `git`) execute strictly via `spawnSync(..., { shell: false, windowsHide: true })` with argument validation.
- **Zero Symlink / Path-Bypass Exposure**: Rejects UNC/device paths, NTFS alternate data streams, Windows drive-relative paths, trailing dots/spaces, and symlinked targets; resolves native realpaths safely.
- **Zero Host Config Mutation**: Installers copy pure files without touching host `config.json` or `settings.json` and without adding `permissionOverrides`.
- **CI Release Hygiene**: Every commit passes `npm run scan` (0 CJK, 0 delete APIs, 0 personal path leaks, 0 broken links) and cross-platform Node 22/24 tests across Ubuntu, macOS, and Windows.

---

## License

[MIT](LICENSE) © 2026 KennyMcSimpson
