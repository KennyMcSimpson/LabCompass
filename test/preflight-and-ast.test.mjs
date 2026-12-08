import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initCompass } from '../core/compass.mjs';
import { auditTexAgainstMetrics, runPreflightCheck, stripTexComment } from '../core/preflight.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('preflight detects corpus overlap, custom pack license rule, and all 8 ML P0/WARN AST rules', () => {
  const dir = makeTempDir('lc-preflight-');
  initCompass(dir, {
    project: 'PreFlightTest',
    problem: 'Verify pre-run AST and corpus-overlap detection',
    problemSource: 'Unit test',
    coreMechanism: 'Clean mechanism',
    phase0Gate: '0 P0',
    fallbackRule: 'Fix before GPU run',
    backbones: ['dinov2', 'custom-bio-fm'],
    datasets: ['cityscapes'],
    sealedEval: ['data/sealed_eval/holdout.json'],
  });

  // Custom user pack (.research/packs/custom.json)
  const packDir = path.join(dir, '.research', 'packs');
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(
    path.join(packDir, 'custom.json'),
    JSON.stringify({
      backbones: {
        'custom-bio-fm': {
          displayName: 'CustomBioFM',
          aliases: ['custom-bio-fm'],
          pretrainDatasets: [],
          overlapSource: 'None',
          license: {
            name: 'No-ReID License',
            forbiddenPatterns: ['\\bsubject_reid\\b'],
            reason: 'Subject re-identification is prohibited by model license.',
          },
        },
      },
    }),
    'utf8',
  );

  // Trigger all 8 AST rules
  fs.writeFileSync(
    path.join(dir, 'buggy_train.py'),
    [
      'import numpy as np',
      'import torch',
      'from torch.optim import AdamW as MyAdamW',
      'from torch.utils.data import DataLoader',
      'from sklearn.model_selection import train_test_split',
      '',
      'def run_reid():',
      '    return subject_reid(1)',
      '',
      'class Trainer:',
      '    def setup(self, model):',
      '        self.opt = MyAdamW(model.parameters(), lr=1e-3, weight_decay=0.01)',
      '    def freeze_old(self, model):',
      '        model.old_head.weight.grad.zero_()',
      '',
      'def run_all(train_ds, X_train, X_test, patient_ids, scaler, model, eval_loader):',
      '    p = "data/sealed_eval/holdout.json"',
      '    loader = DataLoader(train_ds, batch_size=32)',
      '    scaler.fit(np.concatenate([X_train, X_test]))',
      '    train_test_split(X_train, patient_ids)',
      '    scale = float(lora_r) / float(lora_alpha)',
      '    enable_thinking = True',
      '    out = model.generate(max_tokens=256)',
      '    with torch.no_grad():',
      '        for b in eval_loader:',
      '            val = model(b).sum().item()',
      '    return p, loader, scale, enable_thinking, out, val',
      '',
    ].join('\n'),
    'utf8',
  );

  // Clean negative controls (should produce 0 findings!)
  fs.writeFileSync(
    path.join(dir, 'clean_train.py'),
    [
      '"""Docstring mentioning subject_reid is safe."""',
      'import torch',
      'from torch.utils.data import DataLoader, DistributedSampler',
      '',
      'def run_clean(train_values, latest_X, benefit_ds, scaler, model):',
      '    # subject_reid comment is ignored',
      '    loader = DataLoader(train_values, sampler=DistributedSampler(train_values))',
      '    scaler.fit(latest_X)',
      '    reason = "classification"',
      '    out = model.generate(max_tokens=256)',
      '    scale = lora_alpha / lora_r',
      '    return loader, reason, out, scale',
      '',
    ].join('\n'),
    'utf8',
  );

  const report = runPreflightCheck(dir, { writeLastCheck: false });
  assert.equal(report.ok, false);
  const codes = new Set(report.findings.map((f) => f.code));
  for (const expected of [
    'P0_PRETRAIN_OVERLAP',
    'P0_LICENSE_VIOLATION',
    'P0_SEALED_EVAL_REF',
    'P0_ADAMW_FROZEN_DECAY',
    'P0_PROBE_NO_SHUFFLE',
    'P0_FIT_ON_EVAL_DATA',
    'WARN_RANDOM_SPLIT_PATIENT',
    'P0_TRUNCATED_COT_BUDGET',
    'P0_LORA_SCALE_INVERT',
    'WARN_EVAL_SYNC_ITEM',
  ]) {
    assert.ok(codes.has(expected), `Expected finding ${expected}, got: ${Array.from(codes).join(', ')}`);
  }

  // Zero false positives on clean_train.py
  assert.equal(report.findings.filter((f) => f.file === 'clean_train.py').length, 0);

  // Missing Python must fail-closed with incomplete=true and P0_AST_INCOMPLETE
  const badPy = runPreflightCheck(dir, {
    env: { ...process.env, COMPASS_PYTHON: path.join(dir, 'nonexistent-python.exe') },
    writeLastCheck: false,
  });
  assert.equal(badPy.ok, false);
  assert.equal(badPy.incomplete, true);
  assert.ok(badPy.findings.some((f) => f.code === 'P0_AST_INCOMPLETE'));
});

test('LaTeX macro <-> JSON bijection handles comments, escaped percent, signs, scientific notation, and drift', () => {
  assert.equal(stripTexComment('foo \\% bar % comment'), 'foo \\% bar ');
  assert.equal(stripTexComment('line \\\\ % real comment'), 'line \\\\ ');

  const dir = makeTempDir('lc-tex-');
  const metricsPath = path.join(dir, 'metrics.json');
  const texPath = path.join(dir, 'macros.tex');

  fs.writeFileSync(
    metricsPath,
    JSON.stringify({
      main: { acc: 84.25, delta: 2.5, lr: 0.0012 },
      ablation: { acc: 79.1 },
      rate: '12.5%',
    }),
    'utf8',
  );

  fs.writeFileSync(
    texPath,
    [
      '% \\newcommand{\\MainAcc}{99.99} ignored comment',
      '\\newcommand{\\mainAcc}{84.25\\%}',
      '\\newcommand{\\delta}{+2.5}',
      '\\newcommand\\lr{1.2e-3}',
      '\\newcommand{\\rate}{12.5}',
      '\\newcommand{\\acc}{84.25}',
      '\\newcommand{\\ablationAcc}{78.00}',
      'Still TBD in body',
    ].join('\n'),
    'utf8',
  );

  const res = auditTexAgainstMetrics({ texPath, metricsPath, tolerance: 1e-4 });
  const codes = res.findings.map((f) => f.code);
  assert.ok(codes.includes('P0_TEX_PLACEHOLDER'));
  assert.ok(codes.includes('P0_MACRO_DRIFT'));
  assert.ok(codes.includes('WARN_METRICS_AMBIGUOUS_KEY'));
  assert.ok(codes.includes('WARN_MACRO_UNIT_MISMATCH'));
  assert.equal(res.matchedMacros, 5);
});
