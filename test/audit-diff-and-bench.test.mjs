import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzePythonDiffText, runAuditDiff } from '../core/audit-diff.mjs';
import { auditBenchmarkTable, parseCsvRecords, runBenchCheck } from '../core/bench-check.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('audit-diff catches Drop-in Isolation capacity creep on real git diff & rejects unsafe refs', () => {
  const repo = makeTempDir('lc-diff-');
  const git = (args) => {
    const res = spawnSync('git', ['-C', repo, ...args], { shell: false, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout;
  };

  git(['init']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);

  fs.writeFileSync(
    path.join(repo, 'loss.py'),
    'def compute_loss(logits, targets):\n    return (logits - targets).pow(2).mean()\n',
    'utf8',
  );
  git(['add', 'loss.py']);
  git(['commit', '-m', 'chore: baseline loss']);

  // Smuggle an nn.Linear layer into a supposed loss-only change
  fs.writeFileSync(
    path.join(repo, 'loss.py'),
    [
      'import torch.nn as nn',
      'def compute_loss(logits, targets):',
      '    proj = nn.Linear(64, 64)',
      '    return (proj(logits) - targets).pow(2).mean()',
      '',
    ].join('\n'),
    'utf8',
  );

  const strictReport = runAuditDiff(repo, { baseRef: 'HEAD', scope: 'loss', skipAst: true });
  assert.equal(strictReport.ok, false);
  assert.ok(strictReport.findings.some((f) => f.code === 'P0_DROPIN_CAPACITY_CREEP'));

  // scope=any permits architectural changes
  const anyReport = runAuditDiff(repo, { baseRef: 'HEAD', scope: 'any', skipAst: true });
  assert.equal(anyReport.ok, true);

  // Unsafe git ref injection must be rejected
  assert.throws(() => runAuditDiff(repo, { baseRef: '--exec=calc', scope: 'loss', skipAst: true }));

  // Patchwork diff creep (>= 3 distinct auxiliary losses)
  const patchworkDiff = [
    '+++ b/trainer.py',
    '@@ -1,0 +2,4 @@',
    '+aux_loss = compute_aux()',
    '+teacher_loss = compute_teacher()',
    '+gate_loss = compute_gate()',
  ].join('\n');
  const patchFindings = analyzePythonDiffText(patchworkDiff, 'any');
  assert.ok(patchFindings.some((f) => f.code === 'WARN_PATCHWORK_DIFF_CREEP'));

  // Inline allow comment exempts intentional capacity diff
  const allowedDiff = [
    '+++ b/loss.py',
    '@@ -1,0 +2,1 @@',
    '+proj = nn.Linear(64, 64)  # compass-allow: P0_DROPIN_CAPACITY_CREEP',
  ].join('\n');
  assert.equal(analyzePythonDiffText(allowedDiff, 'loss').length, 0);
});

test('AST minimalism Rules 9-12: positive triggers and strict negative controls', () => {
  const dir = makeTempDir('lc-ast-min-');

  // Positive triggers in method/eval code
  fs.writeFileSync(
    path.join(dir, 'method.py'),
    [
      'import torch',
      'import torch.nn as nn',
      '',
      'class MyMethod(nn.Module):',
      '    def forward(self, x, dataset_name, layer_idx, score):',
      '        if dataset_name == "cifar10":',
      '            x = x * 0.37',
      '        if layer_idx == 11:',
      '            x = x + 1',
      '        if score > 0.73:',
      '            x = x * 2',
      '        return x',
      '',
      'def compute_loss(l1, l2, l3, l4):',
      '    total_loss = l1 + l2 + l3 + l4',
      '    return total_loss',
      '',
      'def evaluate_benchmark(model, loader):',
      '    with torch.no_grad():',
      '        for batch in loader:',
      '            out = model(batch, output_attentions=True)',
      '            torch.save(out, "acts.pt")',
      '',
    ].join('\n'),
    'utf8',
  );

  // Clean negative controls (should produce ZERO findings!)
  fs.writeFileSync(
    path.join(dir, 'data_loader.py'),
    [
      'def load_dataset(dataset_name):',
      '    if dataset_name == "cifar10":',
      '        return [1, 2, 3]',
      '    return []',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(dir, 'clean_method.py'),
    [
      'import torch',
      'import torch.nn as nn',
      '',
      'class CleanMethod(nn.Module):',
      '    def forward(self, x, layer_idx, eps=1e-8):',
      '        if layer_idx == 0:',
      '            x = x * 0.5',
      '        if eps < 1e-6:',
      '            x = x + 1e-8',
      '        return x',
      '',
      'def compute_loss(l_main, l_reg):',
      '    total_loss = l_main + 0.1 * l_reg',
      '    return total_loss',
      '',
      'def diagnose_layers(model, small_loader):',
      '    with torch.no_grad():',
      '        for batch in small_loader:',
      '            torch.save(model(batch), "diag.pt")',
      '',
    ].join('\n'),
    'utf8',
  );

  const report = runAuditDiff(dir, { scope: 'any' });
  assert.equal(report.astChecked, true);

  const methodCodes = new Set(report.findings.filter((f) => f.file === 'method.py').map((f) => f.code));
  assert.ok(methodCodes.has('WARN_HARDCODED_INSTANCE'));
  assert.ok(methodCodes.has('WARN_MAGIC_CONSTANT'));
  assert.ok(methodCodes.has('WARN_PATCHWORK_LOSS'));
  assert.ok(methodCodes.has('WARN_DIAGNOSTIC_IN_EVAL'));

  // Zero false positives on data_loader.py and clean_method.py
  assert.equal(report.findings.filter((f) => f.file === 'data_loader.py').length, 0);
  assert.equal(report.findings.filter((f) => f.file === 'clean_method.py').length, 0);
});

test('bench-check catches cherry-picked variants, missing external baselines, split/denominator issues, and surfaces counterexamples', () => {
  const dir = makeTempDir('lc-bench-');

  // Flawed CSV with quoted fields, cherry-picked variant, denominator drop, split mismatch
  const badCsv = [
    'method,role,config_hash,task,split,metric,value,n_total,n_evaluated',
    '"Ours, v1",ours,cfg_A,Task1,test,acc,84.0,100,92',
    'InternalV0,internal,cfg_0,Task1,test,acc,80.0,100,100',
    '"Ours, v2",ours,cfg_B,Task2,val,acc,79.0,100,100',
    'InternalV0,internal,cfg_0,Task2,test,acc,78.0,100,100',
  ].join('\n');
  const badCsvPath = path.join(dir, 'flawed.csv');
  fs.writeFileSync(badCsvPath, badCsv, 'utf8');

  const parsed = parseCsvRecords(badCsv);
  assert.equal(parsed[0].method, 'Ours, v1');

  const badReport = runBenchCheck(badCsvPath);
  assert.equal(badReport.ok, false);
  const badCodes = new Set(badReport.findings.map((f) => f.code));
  assert.ok(badCodes.has('P0_MISSING_EXTERNAL_BASELINE'));
  assert.ok(badCodes.has('WARN_MISSING_SIMPLE_BASELINE'));
  assert.ok(badCodes.has('P0_CHERRY_PICKED_VARIANT'));
  assert.ok(badCodes.has('P0_INCOMPATIBLE_COMPARISON'));
  assert.ok(badCodes.has('P0_DENOMINATOR_DROP'));

  // Clean unified JSON with lower-is-better metric (ECE) and 1 counterexample slice
  const cleanJsonPath = path.join(dir, 'clean.json');
  fs.writeFileSync(
    cleanJsonPath,
    JSON.stringify([
      { method: 'OfficialTS', role: 'external', config_hash: 'official', task: 'Shift-A', split: 'test', metric: 'ece', value: 0.095, n_total: 500, n_evaluated: 500 },
      { method: 'PriorOnly', role: 'simple', config_hash: 'simple', task: 'Shift-A', split: 'test', metric: 'ece', value: 0.110, n_total: 500, n_evaluated: 500 },
      { method: 'Ours', role: 'ours', config_hash: 'unified_v1', task: 'Shift-A', split: 'test', metric: 'ece', value: 0.052, n_total: 500, n_evaluated: 500 },
      { method: 'OfficialTS', role: 'external', config_hash: 'official', task: 'Shift-B', split: 'test', metric: 'ece', value: 0.060, n_total: 500, n_evaluated: 500 },
      { method: 'PriorOnly', role: 'simple', config_hash: 'simple', task: 'Shift-B', split: 'test', metric: 'ece', value: 0.088, n_total: 500, n_evaluated: 500 },
      { method: 'Ours', role: 'ours', config_hash: 'unified_v1', task: 'Shift-B', split: 'test', metric: 'ece', value: 0.072, n_total: 500, n_evaluated: 500 },
    ]),
    'utf8',
  );

  const cleanReport = runBenchCheck(cleanJsonPath);
  assert.equal(cleanReport.ok, true);
  assert.equal(cleanReport.summary.p0, 0);
  assert.equal(cleanReport.counterexamples.length, 1);
  assert.equal(cleanReport.counterexamples[0].task, 'Shift-B');
  assert.match(cleanReport.markdownTable, /Counterexamples \(Keep in Main Text\)/);
  assert.match(cleanReport.markdownTable, /Shift-A/);
});

test('auditBenchmarkTable rejects empty tables cleanly', () => {
  const r = auditBenchmarkTable([]);
  assert.equal(r.ok, false);
  assert.equal(r.findings[0].code, 'P0_EMPTY_BENCHMARK');
});
