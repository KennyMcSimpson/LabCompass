# Playbook 2: Overnight Multi-GPU Sprints, Decoupled Diagnostics & Audits

Use this guide when executing long unattended compute runs, coordinating parallel agents, or verifying milestone claims.

## 1. Decouple Diagnostics From Clean Benchmarks
- Run heavy instrumentation (layer-wise activations, attention dumps, per-sample trajectories, ablation sweeps) **exclusively on small representative slices**.
- Keep full benchmark evaluations **pure and zero-overhead** (`compass check` flags heavy `torch.save` / `register_forward_hook` / `output_attentions=True` inside standard evaluation loops).
- Reuse saved trajectories, checkpoints, and verified official numbers whenever conditions strictly match; never re-run expensive baselines unnecessarily.

## 2. Parallelism & Resource Discipline
- **Respect compute boundaries**: Always honor local vs remote GPU rules, disk/VRAM headroom, shared-machine politeness, and API/quota budgets. Local heavy training requires prior researcher notification + `COMPASS_LOCAL_TRAIN_NOTIFIED=1`.
- **Eliminate idle waiting safely**: While an approved long-running job is healthy, run independent low-cost work in parallel (literature verification, data sanity checks, `compass bench-check`, synthetic equivalence tests). Never kill a healthy job just to "reflect", and never treat idle GPUs as implicit permission to launch an unapproved experiment matrix.
- **Pre-committed cut order**: When time or compute tightens, drop peripheral sensitivity sweeps first, optional ablations second, and protect the flagship external comparison table and core causal isolation ablations.

## 3. High-Throughput Multi-Agent Orchestration (`2 + 2 + 6` Pattern)
For large research campaigns split across subagents:
- **2 planners / hypothesis owners**: Hold `.research/compass.json`, verify causal alignment, and enforce cut order.
- **2 independent red-team verifiers**: Read raw logs, JSON metrics, and git diffs independently without author framing; hunt for the single point most likely to falsify the headline claim (no sycophantic agreement).
- **Up to 6 isolated execution workers**: Own non-overlapping files/experiments and report raw exit codes, file hashes, and artifact paths.

## 4. Pre-Run Fast Sanity Gates
Before committing heavy GPU hours, pass four fast deterministic checks:
1. Measure actual tensor/feature distributions on real data (do not guess ranges).
2. Run a tiny synthetic or saved-artifact check confirming expected sign/monotonicity.
3. Assert equivalence and zero-change invariants for frozen parameters (`grad` and `weight` delta == 0).
4. Run `compass check` + `compass audit-diff` (0 P0 findings).

## 5. Clean Cross-Host Handoffs
- Run `compass brief --write` before closing a session or handing off across tools (Antigravity, Claude Code, Codex, standalone CLI).
- Package only incremental deltas, verified receipts, ruled-out dead ends, and remaining risks; never duplicate frozen artifacts.
