# Playbook 3: External-Benchmark Reporting, Citations & Honest Boundaries

Use this guide when summarizing results for stakeholders, drafting paper sections, preparing rebuttals, or auditing literature claims.

## 1. Lead With Verdict & External Benchmark Table
- **Line 1 verdict**: State directly what was done, what was observed, what it means for the hypothesis, and what decision follows.
- **Table 1 is always a compact external comparison**: Compare authoritative external baselines, a strong simple baseline, and your single unified method configuration using official task metrics (`compass bench-check --table <file>`).
- **Zero internal-code bloat**: Use plain, descriptive method names rather than opaque run IDs (`X14`, `v3_final2`); place run hashes, logs, and script paths in traceable attachments.
- **Strict status separation**: Never blur `planned`, `launched`, `compute finished`, `archived`, and `research goal achieved`.

## 2. Counterexamples & Scope Boundaries Belong in Main Text
- **Keep negative slices visible**: When your method trails an external or simple baseline on a task or slice, put that counterexample directly inside the main-text explanation to define the method's true operating envelope. Never bury counterexamples in an appendix.
- **Report gains, costs, and scope separately**: A real gain on one task family is valuable without claiming universal dominance; equally, a local improvement does not prove the global bottleneck is solved.
- **No defensive hedging, no overclaiming**: Be 100% honest in tables and boundaries while stating verified claims plainly and confidently.

## 3. Verbatim Citation & Numerical Traceability
- **Anchor every citation to exact source locations**: Record section, paragraph, table, or figure number when summarizing prior work. Never extrapolate claims that the cited paper did not actually make.
- **Faithful reproduction**: Before reproducing a reference method, inspect the paper, supplement, and official code. Separate numerical stability fixes from scientific coverage changes; a shortened toy run must never be presented as a full reproduction.
- **Zero manual number transcription**: Bind paper numbers to source JSON via LaTeX macros and verify zero drift with:
  ```bash
  compass check --root . --tex tables/macros.tex --metrics results/metrics.json
  ```

## 4. Minimal Incremental Collaboration Handoffs
- When sharing updates with collaborators or downstream review tools, provide:
  1. Compact external comparison table + counterexamples;
  2. Exact files changed and why;
  3. Commands executed with observed exit codes and verification counts;
  4. Open risks, invalidated paths (`.research/dead-ends.jsonl`), and the next single decision needed.
