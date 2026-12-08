# Playbook 1: Problem Framing, Bidirectional Gates & Null Controls

Use this guide when scoping a new study, stress-testing a paper story, designing Phase-0 falsification gates, or auditing causal claims.

## 1. Four-Step Pre-Project Framing Check
1. **Grounded problem provenance**: Name the exact paper section, measured error slice, or stakeholder pain point. Reject strawman openings ("many works assume X").
2. **Close-neighbor & lightweight SOTA radar**: Inspect the 5-8 closest works (main text + appendix + code) from the last 18 months. Verify you are not misattributing claims or reinventing a strong lightweight baseline.
3. **Domain bridge in one sentence**: State *"Because [domain/problem property X], standard paradigm [P] inevitably triggers [failure mode Y]."* If the framing works verbatim on any unrelated domain, strip the abstraction until the domain-specific failure is explicit.
4. **Lock `.research/compass.json`**: Run `compass init` and register the initial 4-slot hypothesis (`compass hypothesis add --mode exploratory-probe|targeted-fix ...`).

## 2. Thought-Experiment Pre-Filter & Simplest Counterfactual First
- **Competing-explanation test**: Before spending compute, ask whether each major competing explanation yields a different outcome under the planned experiment. If all explanations survive regardless of outcome, redesign or drop the test.
- **Simplest counterfactual on existing artifacts**: Test cheap, zero-new-module baselines (post-hoc calibration, temperature/prior adjustment, standard optimizer sweep, prompt/interface fix) on already-saved checkpoints or predictions first. Only the residual gap that resists simple fixes warrants a new mechanism.
- **Exploratory vs targeted claims**: Exploratory small-budget probes do not require a complete mechanism upfront, provided they carry independent motivation, a falsifiable prediction, a hard budget, and an explicit `exploratory-probe` tag (never presented as `targeted-fix` proof).

## 3. Phase-0 Falsification Gate & Cut Order
- **Hard budget cap**: 10-60 minutes (or minimal compute slice) to resolve the core question.
- **Pre-committed dual threshold**: Specify both the pass bar (exact metric, cluster/subject-level paired bootstrap or multi-seed effect size) and the automatic fallback/stop rule before running.
- **Single-point breakthrough before matrix expansion**: Beat the authoritative external baseline cleanly on one representative slice before launching multi-seed or cross-dataset grids.
- **Bidirectional closed-loop audit**: Immediately after a positive gain, return to Step 1 and run `compass verify-gain` to verify whether the original diagnostic lesion actually shrank. Gains without lesion reduction stay `UNVERIFIED_CORRELATION_ONLY`.

## 4. Null-Control ("Lie-Detector") Matrix

| Claimed Result | Mandatory Null / Matched Controls | Common Confounder Caught |
|---|---|---|
| Representation captures deep domain semantics | Zero-parameter domain/spectral features + lexical/n-gram baseline + phase/label-shuffled surrogate + random-init twin | Low-order statistics, surface lexical leakage, acquisition artifacts |
| Multimodal / vision model reasons over visual content | Zero-text / zero-number pure-visual control + deterministic rule baseline + full reasoning-token budget (`max_tokens >= 2048`) | OCR shortcutting, prompt-cue hijacking, truncation artifacts |
| Continual learning / new optimizer prevents forgetting | Actual weight displacement from init + full LR Pareto sweep + random-init & frozen-backbone controls | Effective-LR mirage, nearly frozen weights |
| Feedback / multi-step refinement shows self-correction | Equal-supervision first pass + matched-compute / matched-parameter single-pass baseline | Extra compute or parameters misattributed to feedback |
| OOD / cross-dataset generalization | `compass check` corpus-overlap & license registry + entity/subject-level zero-overlap split check | Pretraining contamination, same-institution entity overlap |

## 5. Estimator License & Provenance Audit
Before placing any number into a main table, verify four facts:
1. **Answer provenance**: Distinguish native model outputs, tool-augmented pipelines, and deterministic rule solvers; never mix tiers inside one headline column.
2. **Chance & no-model reference**: Show chance accuracy and the strongest zero-parameter/simple baseline beside your method.
3. **Evaluation integrity**: Confirm the split was evaluated once under a locked config (`CONFIRMATORY`); mark any re-touched split `POST_HOC_EXPLORATORY`.
4. **Denominator integrity**: Verify `n_evaluated == n_total` across all compared methods (use `compass bench-check`).
