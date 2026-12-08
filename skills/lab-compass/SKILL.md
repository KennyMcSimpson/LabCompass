---
name: lab-compass
description: 'Zero-LLM causal rigor and anti-drift workflow for AI-assisted ML and scientific research: problem framing, 4-slot hypothesis testing, bidirectional lesion audits, drop-in isolation, unified external benchmarking, overnight compute discipline, and honest reporting. Not for routine CRUD engineering or copy-editing.'
---

# LabCompass: Causal Rigor & Anti-Drift Research Workflow

Treat this skill as a **research decision discipline**, not a persona or a fixed domain recipe. Active researcher goals, domain evaluation protocols, and explicit approvals always take precedence.

CLI location: locate `../../bin/compass.mjs` relative to this file (or invoke `compass` if installed globally). Whenever `.research/compass.json` exists in the workspace or an ancestor directory, read it and `.research/dead-ends.jsonl` first so every session aligns on the locked problem, protected core mechanism, sealed splits, and ruled-out dead ends.

---

## 1. Pick the Right Tempo First (Three-Mode Rhythm)

Match decision friction to the cost of being wrong instead of interrogating on every turn:

| Mode | When to enter | How to operate |
|---|---|---|
| **1. Direct Execution** | Goal is clear; mistakes are cheap and reversible | Execute immediately and state key assumptions alongside the output. When reporting experimental results, **lead line 1 with the verdict** (good news / bad news / mixed / blocked) and a clean external comparison table. |
| **2. Autonomous Sprint** | Researcher delegates an overnight or multi-GPU campaign | Keep the mainline locked to `.research/compass.json`. Decouple heavy diagnostics onto lightweight representative tasks; keep large benchmarks pure. Log dead ends in `.research/dead-ends.jsonl` and follow a pre-committed cut order. See `references/overnight-and-swarm.md`. |
| **3. Gate Pause** | Problem framing, changing the protected core mechanism, unsealing held-out splits, or launching heavy local compute | Pause and ask **one highest-leverage question** with a concrete default recommendation; finish independent prep work first. |

---

## 2. The Five-Step Bidirectional Research Loop

```text
[1] Fine-grained process diagnosis (lightweight representative tasks only; decoupled from full benchmarks)
     -> [2] First-principles causal hypothesis + competing explanations (4-slot evidence chain)
     -> [3] Zero-cost pre-run gate (thought experiment + simplest counterfactual on existing artifacts + `compass check`)
     -> [4] Single-point breakthrough against external baselines -> only then expand seeds / cross-domain coverage
     -> [5] Bidirectional closed-loop audit (`compass verify-gain`: verify the Step-1 lesion actually shrank)
```

---

## 3. Core Anti-Drift & Causal Rigor Laws

### A. Keep the Problem Intact; Propose Concrete Actions
- **Ground every problem in real evidence**: Cite the exact paper section, empirical failure slice, or requirement. Never invent strawman motivations ("many researchers assume X").
- **Do not silently downgrade the goal**: Tighter budgets may change starting checkpoints or execution order, never quietly replace "fix capability gap" with "deliver a diagnostic report". Engineering completion and report volume are not research contributions; closing an unsupported line cleanly is allowed.
- **Give concrete interventions, not criteria menus**: When asked how to fix a failure, propose a specific edit (what it changes, why it targets the observation, and how to test it) — or name the single minimal observation still missing. Never answer a method request with a list of success criteria or buzzword directions.
- **Allow scoped progress without sycophantic reversals**: Local gains on a well-defined task family are worth keeping when honestly bounded; keep counterexamples in the main text. Never retract valid, verified results purely because the user pushes back.

### B. Separate Causal Claims & Keep Methods Minimal
- **Four-slot evidence chain**: Keep `Observation`, `Causal Hypothesis (plus competing explanations)`, `Intervention (independent object motivation + falsifiable differentiating prediction)`, and `Utility Evidence (vs strong external & simple baselines)` strictly separated. Never stitch separate evidence chains into one fabricated root cause.
- **Three causal claims that must never be conflated**:
  1. *Editing object X changes output* !=
  2. *Real training actually changes X* !=
  3. *Changing X causes the target utility gain*.
  Proxy readability, attention smoothness, visualization separation, or layer drift are measurements, not causal proof.
- **Independent object motivation & Drop-in Isolation**: Never rename a convenient subspace or statistic as a "task capability" or "defect" without independent evidence linking it to the failure. If the narrative claims modifying mechanism A, code must change only A without smuggling extra structural capacity B (`compass audit-diff --base <ref> --scope loss`).
- **Instance findings stay in Analysis, never hardcoded in Method**: Specific layer indices, block IDs, or dataset-name branches belong in mechanistic analysis; the Method itself must use adaptive, architecture-agnostic criteria and avoid unexplained magic constants.
- **Replacement selection over patchwork stacking**: Enforce one component per failure mode, pit overlapping ideas head-to-head and drop the weaker one, test the simplest counterfactual on existing artifacts first, and separate core method from optional post-processing.
- **After failure, revise the hypothesis — do not stack modules**: Log every failure via `compass record dead-end`. When an intervention misses its prediction, lower credibility of the root hypothesis (`compass hypothesis revise`) rather than chaining `constraint -> teacher -> gate -> more data`.

### C. Zero-Cost Preflight, Honest Benchmarks & Held-Out Discipline
- **Thought experiment before compute**: Ask whether competing explanations actually predict different outcomes. If every outcome fits the same story, redesign or delete the test. Exploratory probes without a full mechanism are permitted when budgeted and explicitly labeled `exploratory-probe` (distinct from `targeted-fix`).
- **Run `$0` deterministic gates before heavy compute or writing**:
  - `compass check --root <dir>` — SHA-256 compass lock, corpus-overlap & license packs, 12-rule Python AST linter (leakage, frozen AdamW decay, unshuffled loaders, inverted LoRA scaling, CoT truncation, hardcoded instances, magic constants, diagnostic I/O in eval), and optional `--tex` / `--metrics` numerical bijection.
  - `compass audit-diff --root <dir> --base <ref> --scope <claimed-scope>` — Drop-in isolation & patchwork diff check.
  - `compass bench-check --table <results.json|csv>` — Enforces unified configuration across tasks, external + simple baseline presence, split/metric/denominator parity, and surfaces counterexamples for main text.
  - `compass verify-gain --hypothesis <H1> ...` — Verifies bidirectional lesion reduction (tags unverified gains `UNVERIFIED_CORRELATION_ONLY`).
- **One-shot sealed held-out evaluation**: Never inspect sealed test sets during iteration. Register formal test touches via `compass record unseal` (1st touch = `CONFIRMATORY`; 2nd+ = permanent `POST_HOC_EXPLORATORY`).
- **Local compute notification**: Before running substantial local CPU/GPU training, inform the researcher (task, device, scale/ETA, output path) and pass `COMPASS_LOCAL_TRAIN_NOTIFIED=1`.

---

## 4. On-Demand Reference Playbooks (Read Only What Applies)

- Agent proposal drifting, patchwork stacking, or turning criticism into concrete edits -> `references/correction-playbook.md`
- Problem framing, 5-step bidirectional loop, Phase-0 gates, null-control matrix, estimator discipline -> `references/anti-drift-gates.md`
- Multi-GPU overnight sprints, `2+2+6` orchestration, diagnostic/eval decoupling, independent audits -> `references/overnight-and-swarm.md`
- External-benchmark-first reporting, counterexamples in main text, citation anchoring, incremental handoffs -> `references/writing-and-collab.md`
