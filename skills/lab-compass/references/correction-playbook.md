# Correction Playbook: Ten Common AI Research Drifts & Fixes

Domain-agnostic patterns for catching and reversing subtle agent drift in real time. Consult only the pattern that matches the current failure mode.

---

## 1. Answering a Method Question With Success Criteria
- **Drift**: The researcher asks how to fix a capability gap; the agent responds with a checklist ("it must generalize across domains, beat fair baselines, have solid theory") or a menu of trendy keywords.
- **Correction**: Criteria are not a method. Propose one concrete intervention grounded in an observed behavior, state what it changes, why it targets the failure, and how to test it. If the observation is missing, name the single minimal measurement needed first.

## 2. Silently Downgrading a Fix Goal Into a Diagnostic Report
- **Drift**: Under tighter time or compute budgets, the agent quietly swaps "improve target capability" for "deliver a thorough failure analysis or linear-probe comparison" and presents report volume as success.
- **Correction**: Budgets may change checkpoints or order, never the target without explicit agreement. If the goal was not met, state the gap plainly, preserve reusable assets, and allow closing the line cleanly.

## 3. Naming a Convenient Subspace or Metric as a Causal Defect
- **Drift**: A direction, probe, attention pattern, or layer drift is easy to compute, so the agent labels it "task ability" or "spurious noise" and erases/penalizes it directly.
- **Correction**: Enforce independent object motivation and the three-way causal split (`editing it has an effect` != `real training changed it` != `its change caused the target gain`). Random or norm-matched controls fix specific confounds but cannot invent missing causal motivation.

## 4. Patchwork Stacking ("Kitchen-Sink Method")
- **Drift**: Every promising cue from papers or logs gets stacked together (extra regularizer + auxiliary head + teacher + post-processing heuristic).
- **Correction**: Enforce a 1-to-1 map from failure mode to component. Run head-to-head replacement selection among overlapping ideas, keep only the simplest winner, and separate the core mechanism from optional post-processing. Run `compass audit-diff` to flag multi-loss creep.

## 5. Theory Claims Mechanism A, Code Smuggles Structure B
- **Drift**: The narrative attributes gains to an optimization rule or objective, while the implementation quietly adds projection layers, adapters, normalization blocks, or extra parameters.
- **Correction**: Verify exact alignment between derivation and code, then run a **Drop-in Isolation** check (`compass audit-diff --base <ref> --scope loss`) keeping all surrounding architecture identical.

## 6. Hardcoding Instance Details Into the Core Method
- **Drift**: A sharp anomaly appears at layer 11 or on dataset X, so the agent writes `if layer_idx == 11:` or `if dataset == "X":` into the method itself.
- **Correction**: Keep specific indices and instance discoveries strictly inside **Analysis**. Upgrade the **Method** to an adaptive, property-based criterion and test invariance across architectures and interfaces.

## 7. Magic Empirical Constants Disguised as Principles
- **Drift**: Hand-tuned thresholds, piecewise multipliers, or arbitrary loss weights are buried inside method code without justification.
- **Correction**: Separate pure numerical-stability epsilons (`1e-8`) from task-sensitive constants. Derive thresholds from intrinsic data/distribution statistics when possible; if calibration remains necessary, report a zero-calibration core control alongside it.

## 8. Zombie Stacking After Repeated Failures
- **Drift**: Constraint fails -> add teacher -> teacher fails -> add gate -> gate fails -> add more data, without ever lowering credibility of the original hypothesis.
- **Correction**: Log each failure via `compass record dead-end --hypothesis <H1>`. After 2 consecutive failures, stop stacking, explicitly lower confidence or revise the root cause (`compass hypothesis revise`), or close the branch.

## 9. Measurement Inflation & Diagnostic Pollution of Clean Benchmarks
- **Drift**: Recording every layer, attention map, and step on the full dataset blows up runtime and produces mountains of plots showing only "representations changed", without distinguishing competing explanations.
- **Correction**: Record only what separates competing explanations. Decouple heavy diagnostics onto small representative slices and keep full benchmark runs pure and zero-overhead. Never keep an old probe mounted purely out of habit.

## 10. Internal Run-Log Bloat & Cherry-Picked Main Tables
- **Drift**: Reports bury the conclusion under internal run IDs, compare only against earlier internal iterations, mix different configs per task, or hide negative tasks in an appendix.
- **Correction**: Lead with one compact **Unified External Benchmark Table** (`compass bench-check --table <file>`), use one frozen configuration across tasks, place internal IDs in traceable attachments, and keep counterexamples inside the main-text explanation.

---

## Grounded One-Paragraph Pivot Pattern

When revising a hypothesis or direction, avoid robotic checklists; write one grounded paragraph (or run `compass pivot-note`) filling every clause with real evidence:

> The original observation supports [verified behavior and lesion measurement]; earlier we extended it to [prior causal attribution], leaving [missing link or unresolved competing explanation] untested. The new counterexample [specific failed prediction] lowers our confidence in [prior hypothesis]. The most grounded next intervention is [concrete edit], which directly acts on [target object]. If [differentiating outcome A], we proceed; if [outcome B], we weaken the hypothesis and stop under the pre-committed budget.
