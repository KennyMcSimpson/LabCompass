// Zero-API-key live sandbox demo (`compass demo`) showcasing all 4 deterministic pillars in <250ms.
// Uses an isolated per-invocation mkdtempSync directory inside os.tmpdir() (concurrency-safe,
// symlink-safe, zero stale-file pollution, zero delete APIs).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { analyzePythonDiffText } from './audit-diff.mjs';
import { auditBenchmarkTable } from './bench-check.mjs';
import {
  initCompass,
  recordDeadEnd,
  recordEvalUnseal,
  registerHypothesis,
  verifyGainBidirectional,
} from './compass.mjs';
import {
  atomicWriteFileSync,
  getPluginRoot,
  isSymlink,
  readJsonSafeSync,
} from './fs-utils.mjs';
import { runPreflightCheck } from './preflight.mjs';

export function runLiveDemo(options = {}) {
  const t0 = performance.now();
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'labcompass-demo-'));
  if (isSymlink(sandboxRoot)) {
    throw new Error(`Refusing symlink demo sandbox: ${sandboxRoot}`);
  }

  // [1/4] Compass lock + 12-rule AST + Drop-in isolation diff
  const s1 = performance.now();
  initCompass(sandboxRoot, {
    project: 'DemoCausalCalibration',
    problem: 'Cross-domain calibration degrades under label-frequency shift',
    problemSource: 'Validation slice error audit (ECE 0.142 vs 0.041 in-domain)',
    coreMechanism: 'Parameter-free logit-prior adjustment derived from unlabeled target marginals',
    targetBaselines: ['Official-TempScaling', 'Zero-Param-PriorShift'],
    phase0Gate: 'ECE < 0.060 on dev-shift without extra parameters',
    fallbackRule: 'Revert to zero-param prior shift if ECE >= 0.060',
    backbones: ['dinov2'],
    datasets: ['imagenet-1k', 'cityscapes'],
    sealedEval: ['data/sealed_eval/holdout.json'],
    force: true,
  });

  const samplePy = [
    'import torch',
    'import torch.nn as nn',
    'from torch.optim import AdamW',
    '',
    'class DemoMethod(nn.Module):',
    '    def forward(self, x, dataset_name, layer_idx, score):',
    '        if dataset_name == "cityscapes":',
    '            x = x * 0.37',
    '        if layer_idx == 11:',
    '            x = x * 1.42',
    '        return x',
    '',
    'def fit_and_eval(scaler, X_test, model, eval_loader):',
    '    scaler.fit(X_test)',
    '    opt = AdamW(model.parameters(), lr=1e-3, weight_decay=0.01)',
    '    model.head.weight.grad.zero_()',
    '    with torch.no_grad():',
    '        for batch in eval_loader:',
    '            torch.save(batch, "dump.pt")',
    '    return opt',
    '',
  ].join('\n');
  atomicWriteFileSync(path.join(sandboxRoot, 'demo_experiment.py'), samplePy);

  const preflight = runPreflightCheck(sandboxRoot, {
    env: options.env || process.env,
    writeLastCheck: false,
  });

  const syntheticDiff = [
    'diff --git a/loss.py b/loss.py',
    '--- a/loss.py',
    '+++ b/loss.py',
    '@@ -10,0 +11,3 @@ def compute_loss(logits, targets):',
    '+    self.secret_adapter = nn.Linear(768, 768)',
    '+    return ce_loss(logits, targets)',
  ].join('\n');
  const dropInFindings = analyzePythonDiffText(syntheticDiff, 'loss');
  const d1 = performance.now() - s1;

  // [2/4] Unified External Benchmark Integrity Audit
  const s2 = performance.now();
  const flawedBench = auditBenchmarkTable(
    [
      {
        method: 'Official-TempScaling',
        role: 'external',
        configHash: 'official',
        task: 'Shift-A',
        split: 'val',
        metric: 'acc',
        value: 81.2,
        higherIsBetter: true,
        nTotal: 1000,
        nEvaluated: 1000,
      },
      {
        method: 'Ours',
        role: 'ours',
        configHash: 'cfg-alpha',
        task: 'Shift-A',
        split: 'val',
        metric: 'acc',
        value: 83.6,
        higherIsBetter: true,
        nTotal: 1000,
        nEvaluated: 910,
      },
      {
        method: 'Official-TempScaling',
        role: 'external',
        configHash: 'official',
        task: 'Shift-B',
        split: 'val',
        metric: 'acc',
        value: 76.5,
        higherIsBetter: true,
        nTotal: 500,
        nEvaluated: 500,
      },
      {
        method: 'Ours',
        role: 'ours',
        configHash: 'cfg-beta-tuned',
        task: 'Shift-B',
        split: 'val',
        metric: 'acc',
        value: 75.8,
        higherIsBetter: true,
        nTotal: 500,
        nEvaluated: 500,
      },
    ],
    'demo-benchmark.json',
  );
  const d2 = performance.now() - s2;

  // [3/4] Bidirectional Lesion Audit & Zombie-Stacking Breaker
  const s3 = performance.now();
  registerHypothesis(sandboxRoot, {
    id: 'H1',
    mode: 'targeted-fix',
    observation: 'High-confidence miscalibration concentrates in minority target classes',
    lesionMetric: 'minority_class_ece',
    lesionBaseline: 0.24,
    lesionDirection: 'down',
    mechanism: 'Uncompensated label-prior shift skews softmax margins',
    competing: ['Capacity underfitting on target textures', 'Unshuffled batch norm drift'],
    prediction: 'Prior logit shift cuts minority_class_ece below 0.10 while leaving backbone norms fixed',
    simplestCounterfactual: 'Evaluate post-hoc temperature scaling on existing logits',
    stopRule: 'Close H1 if minority_class_ece stays above 0.15',
  });

  const correlationOnly = verifyGainBidirectional(sandboxRoot, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 72.0,
    metricAfter: 74.4,
    metricDirection: 'up',
    externalBaseline: 73.1,
    lesionBefore: 0.24,
    lesionAfter: 0.25,
  });

  const verifiedLoop = verifyGainBidirectional(sandboxRoot, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 72.0,
    metricAfter: 75.2,
    metricDirection: 'up',
    externalBaseline: 73.1,
    lesionBefore: 0.24,
    lesionAfter: 0.08,
  });

  recordDeadEnd(sandboxRoot, {
    hypothesisId: 'H1',
    summary: 'Added auxiliary entropy constraint',
    whyFailed: 'Minority ECE stayed 0.23',
  });
  const secondFailure = recordDeadEnd(sandboxRoot, {
    hypothesisId: 'H1',
    summary: 'Stacked EMA teacher on top of constraint',
    whyFailed: 'Still failed to move minority ECE',
  });
  const d3 = performance.now() - s3;

  // [4/4] Irreversible Sealed-Eval Watermark
  const s4 = performance.now();
  const firstUnseal = recordEvalUnseal(sandboxRoot, {
    target: 'data/sealed_eval/holdout.json',
    reason: 'Locked single-shot confirmatory evaluation',
  });
  const secondUnseal = recordEvalUnseal(sandboxRoot, {
    target: 'data/sealed_eval/holdout.json',
    reason: 'Re-evaluated after adjusting threshold',
  });
  const d4 = performance.now() - s4;

  const totalMs = performance.now() - t0;
  const pkg = readJsonSafeSync(path.join(getPluginRoot(), 'package.json'), { version: '0.1.0' });

  const astCodes = [...new Set(preflight.findings.map((f) => f.code))];
  const dropInCodes = [...new Set(dropInFindings.map((f) => f.code))];
  const benchCodes = [...new Set(flawedBench.findings.map((f) => f.code))];

  const lines = [
    `LabCompass v${pkg.version} — Live Zero-LLM Causal Rigor Demo (${totalMs.toFixed(1)}ms, 0 API keys)`,
    '====================================================================================',
    '',
    `[1/4] Pre-Run 12-Rule AST + Drop-In Isolation Audit (${d1.toFixed(1)}ms)`,
    `  Preflight  : ${preflight.summary.p0} P0, ${preflight.summary.warn} WARN (${astCodes.join(', ')})`,
    `  Drop-In    : scope=loss diff flagged ${dropInFindings.length} violation (${dropInCodes.join(', ')})`,
    '',
    `[2/4] Unified External Benchmark Table Audit (${d2.toFixed(1)}ms)`,
    `  Detected   : ${flawedBench.summary.p0} P0, ${flawedBench.summary.warn} WARN (${benchCodes.join(', ')})`,
    `  Counterex. : ${flawedBench.counterexamples.length} negative slice surfaced for main text (Shift-B: -0.7)`,
    '',
    `[3/4] Bidirectional Lesion Audit & Zombie-Stacking Breaker (${d3.toFixed(1)}ms)`,
    `  Gain #1    : macro_f1 +2.4, lesion 0.24 -> 0.25 => ${correlationOnly.entry.verdict}`,
    `  Gain #2    : macro_f1 +3.2, lesion 0.24 -> 0.08 => ${verifiedLoop.entry.verdict}`,
    `  Stacking   : 2 unrevised dead-ends on H1 => zombieStackingAlert=${secondFailure.zombieStackingAlert}`,
    '',
    `[4/4] Irreversible Sealed-Eval Watermark (${d4.toFixed(1)}ms)`,
    `  Touch #1   : ${firstUnseal.entry.status} (single-shot confirmatory)`,
    `  Touch #2   : ${secondUnseal.entry.status} (permanent watermark)`,
  ];

  return {
    ok: true,
    totalMs,
    text: lines.join('\n'),
    details: {
      preflightP0: preflight.summary.p0,
      preflightWarn: preflight.summary.warn,
      dropInCount: dropInFindings.length,
      benchP0: flawedBench.summary.p0,
      correlationVerdict: correlationOnly.entry.verdict,
      verifiedVerdict: verifiedLoop.entry.verdict,
      zombieStackingAlert: secondFailure.zombieStackingAlert,
      firstUnseal: firstUnseal.entry.status,
      secondUnseal: secondUnseal.entry.status,
    },
  };
}
