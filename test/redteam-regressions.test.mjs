import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzePythonDiffText, runAuditDiff } from '../core/audit-diff.mjs';
import { auditBenchmarkTable, formatSignedDelta, runBenchCheck } from '../core/bench-check.mjs';
import {
  generatePivotNote,
  getHypothesisStates,
  initCompass,
  loadCompass,
  recordDeadEnd,
  registerHypothesis,
  reviseHypothesis,
  verifyGainBidirectional,
} from '../core/compass.mjs';
import { auditTexAgainstMetrics, runPreflightCheck } from '../core/preflight.mjs';
import {
  detectLargeWeightGitAdd,
  detectUnannouncedLocalTraining,
  evaluateHookDecision,
  normalizePayload,
  splitShellClauses,
} from '../hooks/dispatch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(PLUGIN_ROOT, 'bin', 'compass.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('[P0-1] hooks.json adheres strictly to Antigravity native contract', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooks['lab-compass'], 'Top-level key must match plugin name "lab-compass"');
  assert.equal(hooks.hooks, undefined, 'Must not use Claude Code top-level "hooks" key');

  const pre = hooks['lab-compass'].PreToolUse;
  assert.ok(Array.isArray(pre) && pre.length >= 1);
  for (const requiredTool of [
    'run_command',
    'read_file',
    'view_file',
    'grep_search',
    'find_by_name',
    'list_dir',
    'write_file',
    'edit_file',
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
  ]) {
    assert.ok(pre[0].matcher.includes(requiredTool), `PreToolUse matcher missing ${requiredTool}`);
  }
  assert.equal(pre[0].hooks[0].command.includes('$PLUGIN_ROOT'), false);
  assert.ok(pre[0].hooks[0].command.includes('./hooks/dispatch.mjs'));

  const stop = hooks['lab-compass'].Stop;
  assert.ok(Array.isArray(stop) && stop.length === 1);
  assert.equal(stop[0].type, 'command', 'Antigravity Stop must be a flat command entry');
  assert.equal(stop[0].command.includes('$PLUGIN_ROOT'), false);
});

test('[P0-2] PreToolUse shell bypasses & parent-directory launches are all blocked', () => {
  // Drive-root Windows quotes must NOT swallow following commands
  assert.equal(splitShellClauses('cd "D:\\"; python train.py --epochs 50').length, 2);
  assert.ok(detectUnannouncedLocalTraining('cd "D:\\"; python train.py --epochs 50'));
  assert.ok(detectUnannouncedLocalTraining('cd "\\"; python train.py --epochs 50'));
  assert.equal(detectLargeWeightGitAdd('cd "D:\\"; git add checkpoints/best.pt'), 'checkpoints/best.pt');

  // Standalone `&`, subshells, wrappers, python -m train
  assert.ok(detectUnannouncedLocalTraining('echo ok & python train.py --epochs 50'));
  assert.equal(detectLargeWeightGitAdd('echo ok & git add checkpoints/best.pt'), 'checkpoints/best.pt');
  assert.ok(detectUnannouncedLocalTraining('(python train.py --epochs 50)'));
  assert.equal(detectLargeWeightGitAdd('(git add checkpoints/best.pt)'), 'checkpoints/best.pt');
  assert.ok(detectUnannouncedLocalTraining('nohup python train.py --epochs 50 > out.log 2>&1 &'));
  assert.ok(detectUnannouncedLocalTraining('time python train.py --epochs 50'));
  assert.ok(detectUnannouncedLocalTraining('conda run -n ml python train.py --epochs 50'));
  assert.ok(detectUnannouncedLocalTraining('python -m src.train --epochs 10'));

  // Multi-clause partial notification bypass blocked; multi-var export allowed
  assert.ok(
    detectUnannouncedLocalTraining('COMPASS_LOCAL_TRAIN_NOTIFIED=1 python train.py --epochs 50; python train.py --epochs 50'),
  );
  assert.equal(
    detectUnannouncedLocalTraining('export COMPASS_LOCAL_TRAIN_NOTIFIED=1 COMPASS_ALLOW_STACKING=1 && python train.py --epochs 50'),
    null,
  );

  // git -c and wildcard checkpoint staging blocked
  assert.equal(detectLargeWeightGitAdd('git -c core.autocrlf=false add best.safetensors'), 'best.safetensors');
  assert.equal(detectLargeWeightGitAdd('git add checkpoints/best.pt*'), 'checkpoints/best.pt*');

  // Parent directory cd/git -C + wildcards + cp -r + $(...) command substitution
  const workspace = makeTempDir('lc-parent-');
  const study = path.join(workspace, 'study1');
  fs.mkdirSync(path.join(study, 'data', 'sealed_eval'), { recursive: true });
  fs.writeFileSync(path.join(study, 'data', 'sealed_eval', 'holdout.json'), '{}', 'utf8');
  initCompass(study, {
    project: 'Study1',
    problem: 'P',
    problemSource: 'S',
    coreMechanism: 'C',
    phase0Gate: 'G',
    fallbackRule: 'F',
    sealedEval: ['data/sealed_eval/holdout.json'],
  });
  registerHypothesis(study, {
    id: 'H1',
    observation: 'O',
    lesionMetric: 'l',
    mechanism: 'M',
    competing: ['C1'],
    prediction: 'Lesion drops below 0.10 cleanly',
  });
  recordDeadEnd(study, { hypothesisId: 'H1', summary: 'Fail 1', whyFailed: 'X' });
  recordDeadEnd(study, { hypothesisId: 'H1', summary: 'Fail 2', whyFailed: 'Y' });

  const evalCmd = (cmd, cwd = study) =>
    evaluateHookDecision(
      'antigravity',
      normalizePayload({ toolCall: { name: 'run_command', args: { CommandLine: cmd } }, cwd }, 'pre-tool'),
    );

  // Subshell substitution & fake script impersonation rejected
  assert.equal(evalCmd(`node "${CLI_PATH}" status --root $(cat data/sealed_eval/holdout.json)`).action, 'deny');
  assert.equal(evalCmd('node ./compass.mjs record unseal --target data/sealed_eval/holdout.json').action, 'deny');

  // Wildcard & recursive copy of sealed eval blocked
  assert.equal(evalCmd('cat data/sealed_eval/*.json').action, 'deny');
  assert.equal(evalCmd('cp -r data/sealed_eval /tmp/out').action, 'deny');

  // Launched from parent workspace directory -> still caught by all 3 .research guards
  assert.equal(evalCmd('cd study1 && cat data/sealed_eval/holdout.json', workspace).action, 'deny');
  assert.equal(evalCmd('git -C study1 add best.pt', workspace).action, 'deny');
  assert.equal(
    evalCmd('cd study1 && COMPASS_LOCAL_TRAIN_NOTIFIED=1 python train.py --epochs 50', workspace).action,
    'deny',
  );
  // Multi-var export allows stacking when explicitly authorized
  assert.equal(
    evalCmd('export COMPASS_LOCAL_TRAIN_NOTIFIED=1 COMPASS_ALLOW_STACKING=1 && python train.py --epochs 50', study).action,
    'allow',
  );
});

test('[P0-3] concurrent compass demo runs succeed 4/4 without race or stale-file contamination', async () => {
  const runOne = () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI_PATH, 'demo', '--json'], { shell: false });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += d.toString();
      });
      child.stderr.on('data', (d) => {
        err += d.toString();
      });
      child.on('close', (code) => resolve({ code, out, err }));
    });

  const results = await Promise.all([runOne(), runOne(), runOne(), runOne()]);
  for (const r of results) {
    assert.equal(r.code, 0, `Concurrent demo failed: ${r.err}`);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.details.preflightP0, 4);
    assert.equal(parsed.details.verifiedVerdict, 'BIDIRECTIONAL_VERIFIED');
  }
});

test('[P0-4 & P0-6 & P1-3] strict number parsing, same-ms hypothesis revision reset, and pivot-note isolation', () => {
  const dir = makeTempDir('lc-strict-');
  initCompass(dir, {
    project: 'StrictTest',
    problem: 'P',
    problemSource: 'S',
    coreMechanism: 'C',
    phase0Gate: 'G',
    fallbackRule: 'F',
  });
  registerHypothesis(dir, {
    id: 'H1',
    observation: 'Obs 1',
    lesionMetric: 'lesion1',
    lesionBaseline: 0.3,
    mechanism: 'Mech 1',
    competing: ['Alt 1'],
    prediction: 'Lesion1 drops below 0.1',
  });
  registerHypothesis(dir, {
    id: 'H2',
    observation: 'Obs 2',
    lesionMetric: 'lesion2',
    lesionBaseline: 0.5,
    mechanism: 'Mech 2',
    competing: ['Alt 2'],
    prediction: 'Lesion2 drops below 0.2',
  });

  // Empty strings / booleans must throw, never coerce to 0
  assert.throws(() =>
    verifyGainBidirectional(dir, {
      hypothesisId: 'H1',
      metricName: 'acc',
      metricBefore: '',
      metricAfter: 85,
      lesionAfter: 0.1,
    }),
  );
  assert.throws(() =>
    verifyGainBidirectional(dir, {
      hypothesisId: 'H1',
      metricName: 'acc',
      metricBefore: false,
      metricAfter: 85,
      lesionAfter: 0.1,
    }),
  );

  // CLI rejects empty flag values & extra positional args
  const emptyTol = spawnSync(process.execPath, [CLI_PATH, 'check', '--root', dir, '--skip-ast', '--tolerance', ''], {
    shell: false,
    encoding: 'utf8',
  });
  assert.equal(emptyTol.status, 2);

  const extraPos = spawnSync(process.execPath, [CLI_PATH, 'check', './unexpected-dir', '--skip-ast'], {
    shell: false,
    encoding: 'utf8',
  });
  assert.equal(extraPos.status, 2);
  assert.match(extraPos.stderr, /Unexpected positional argument/);

  // Same-millisecond dead-ends + revision must reset consecutive failure count via integer hypothesisRevision
  recordDeadEnd(dir, { hypothesisId: 'H1', summary: 'F1', whyFailed: 'No move' });
  recordDeadEnd(dir, { hypothesisId: 'H1', summary: 'F2', whyFailed: 'No move' });
  assert.equal(getHypothesisStates(loadCompass(dir)).find((h) => h.id === 'H1').zombieStackingAlert, true);

  reviseHypothesis(dir, { id: 'H1', action: 'lower-confidence', whyRevised: 'Testing same-ms reset' });
  const h1After = getHypothesisStates(loadCompass(dir)).find((h) => h.id === 'H1');
  assert.equal(h1After.consecutiveFailuresSinceRevision, 0);
  assert.equal(h1After.zombieStackingAlert, false);

  // Closed hypothesis cannot be silently revived by lower-confidence
  reviseHypothesis(dir, { id: 'H1', action: 'close', whyRevised: 'Closing H1' });
  assert.throws(() => reviseHypothesis(dir, { id: 'H1', action: 'lower-confidence', whyRevised: 'Sneaky revive' }));

  // Pivot note must not bleed H1's unverified gain into H2, and must throw on unknown id
  verifyGainBidirectional(dir, {
    hypothesisId: 'H1',
    metricName: 'acc',
    metricBefore: 70,
    metricAfter: 75,
    lesionAfter: 0.35,
  });
  const h2Pivot = generatePivotNote(dir, { hypothesisId: 'H2' });
  assert.equal(h2Pivot.paragraph.includes('UNVERIFIED_CORRELATION_ONLY'), false);
  assert.throws(() => generatePivotNote(dir, { hypothesisId: 'H999' }));
});

test('[P0-5 & P2] bench-check rejects empty CSV values, duplicate ours, per-task gaps, bad denominators, camelCase & Markdown pipes', () => {
  const dir = makeTempDir('lc-bench-rt-');

  // Empty value in CSV must throw (never Number("") === 0)
  const emptyCsv = path.join(dir, 'empty_val.csv');
  fs.writeFileSync(
    emptyCsv,
    'method,role,config_hash,task,split,metric,value,n_total,n_evaluated\nOurs,ours,u1,T1,test,ece,,100,100\n',
    'utf8',
  );
  assert.throws(() => runBenchCheck(emptyCsv));

  // Duplicate ours rows on same task must be P0
  const dupReport = auditBenchmarkTable([
    { method: 'Ext', role: 'external', configHash: 'ext', task: 'T1', split: 'test', metric: 'acc', value: 85, nTotal: 100, nEvaluated: 100 },
    { method: 'Ours', role: 'ours', configHash: 'u1', task: 'T1', split: 'test', metric: 'acc', value: 88, nTotal: 100, nEvaluated: 100 },
    { method: 'Ours', role: 'ours', configHash: 'u1', task: 'T1', split: 'test', metric: 'acc', value: 60, nTotal: 100, nEvaluated: 100 },
  ]);
  assert.equal(dupReport.ok, false);
  assert.ok(dupReport.findings.some((f) => f.code === 'P0_DUPLICATE_BENCHMARK_ROW'));

  // Missing external baseline on task T2 + bad n_total=0 + partial omitted n_evaluated + camelCase JSON + "ECE (%)"
  const camelJson = path.join(dir, 'camel.json');
  fs.writeFileSync(
    camelJson,
    JSON.stringify([
      { method: 'Ext|A', role: 'external', configHash: 'ext', task: 'T1', split: 'test', metric: 'ECE (%)', value: 0.08, nTotal: 100, nEvaluated: 100 },
      { method: 'Ours', role: 'ours', configHash: 'c1', task: 'T1', split: 'test', metric: 'ECE (%)', value: 0.12, nTotal: 0, nEvaluated: 0 },
      { method: 'Ours', role: 'ours', configHash: 'c2', task: 'T2', split: 'test', metric: 'Top-1 Error (%)', value: 12.0 },
    ]),
    'utf8',
  );
  const camelRep = runBenchCheck(camelJson);
  assert.equal(camelRep.ok, false);
  const codes = new Set(camelRep.findings.map((f) => f.code));
  assert.ok(codes.has('P0_CHERRY_PICKED_VARIANT'));
  assert.ok(codes.has('P0_DENOMINATOR_DROP'));
  assert.ok(codes.has('P0_MISSING_EXTERNAL_BASELINE'));
  assert.equal(camelRep.counterexamples.length, 1, 'ECE (%) must be recognized as lower-is-better');
  assert.ok(camelRep.markdownTable.includes('Ext\\|A'), 'Pipe in method name must be escaped');

  // formatSignedDelta strips trailing zeros cleanly
  assert.equal(formatSignedDelta(83.5, 80.0), '+3.5');
  assert.equal(formatSignedDelta(80.0, 80.0), '+0.00');
  assert.equal(formatSignedDelta(79.3, 80.0), '-0.7');
});

test('[P0-7 & P1-1] audit-diff untracked files, diff.noprefix, cross-rule allow, AST false-positive/negative fixes & truncation', () => {
  const repo = makeTempDir('lc-diff-rt-');
  const git = (args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { shell: false, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'diff.noprefix', 'true']);

  fs.writeFileSync(path.join(repo, 'loss.py'), 'def loss(x, y):\n    return (x - y).mean()\n', 'utf8');
  git(['add', 'loss.py']);
  git(['commit', '-m', 'chore: init']);

  // Modify tracked file under diff.noprefix=true AND create untracked file with smuggled layer
  fs.writeFileSync(
    path.join(repo, 'loss.py'),
    'import torch.nn as nn\ndef loss(x, y):\n    p = nn.LazyLinear(64)\n    return (p(x) - y).mean()\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repo, 'smuggled_adapter.py'),
    'import torch.nn as nn\nlayer = nn.Bilinear(16, 16, 8)\n',
    'utf8',
  );

  const rep = runAuditDiff(repo, { baseRef: 'HEAD', scope: 'loss', skipAst: true });
  assert.equal(rep.ok, false);
  const filesHit = new Set(rep.findings.filter((f) => f.code === 'P0_DROPIN_CAPACITY_CREEP').map((f) => f.file));
  assert.ok(filesHit.has('loss.py'), 'Must detect diff even when git config diff.noprefix=true');
  assert.ok(filesHit.has('smuggled_adapter.py'), 'Must detect capacity smuggled in untracked .py files');

  // Cross-rule allow must NOT bypass capacity creep; string literal must NOT false-positive; single-line 3 aux losses caught
  const synthetic = [
    'diff --git a/m.py b/m.py',
    '+++ b/m.py',
    '@@ -1,2 +1,4 @@',
    ' x = 1',
    '+proj = nn.Linear(8, 8)  # compass-allow: WARN_PATCHWORK_DIFF_CREEP',
    '+msg = "Do not call nn.Linear(8, 8) here"',
    '+total = aux_loss + teacher_loss + gate_loss',
  ].join('\n');
  const fList = analyzePythonDiffText(synthetic, 'loss');
  const capHits = fList.filter((f) => f.code === 'P0_DROPIN_CAPACITY_CREEP');
  assert.equal(capHits.length, 1);
  assert.equal(capHits[0].line, 2, 'Context line must increment line number accurately');
  assert.ok(fList.some((f) => f.code === 'WARN_PATCHWORK_DIFF_CREEP'));

  // AST false-positive & false-negative regressions + underscore overlap + camelCase LaTeX collision
  const astDir = makeTempDir('lc-ast-rt-');
  initCompass(astDir, {
    project: 'AstRt',
    problem: 'P',
    problemSource: 'S',
    coreMechanism: 'C',
    phase0Gate: 'G',
    fallbackRule: 'F',
    backbones: ['dinov2'],
    datasets: ['imagenet_1k'],
    sealedEval: ['data/sealed_eval/holdout.json'],
  });

  // Safe file that previously false-positived (`X_train[valid_mask]` + `re.sub`)
  fs.writeFileSync(
    path.join(astDir, 'safe_fp.py'),
    [
      'import re',
      'from sklearn.model_selection import train_test_split',
      'def prep(scaler, X_train, valid_mask, y):',
      '    cleaned = re.sub(r"\\s+", " ", "hello  world")',
      '    scaler.fit(X_train[valid_mask])',
      '    return train_test_split(X_train, y), cleaned',
      '',
    ].join('\n'),
    'utf8',
  );

  // Adversarial file with all previously missed AST patterns
  fs.writeFileSync(
    path.join(astDir, 'fn_cases.py'),
    [
      'import os',
      'from pathlib import Path',
      'import numpy',
      'import torch',
      'import torch.nn as nn',
      '',
      'enable_thinking = True',
      'top_out = model.generate(max_tokens=128)',
      '',
      'class M(nn.Module):',
      '    def forward(self, x, dataset_name, layer_idx, score):',
      '        if "cifar10" == dataset_name:',
      '            x = x * -0.37',
      '        if 11 == layer_idx:',
      '            x = x + 1',
      '        if 0.73 < score:',
      '            x = x * 2',
      '        return x',
      '',
      'def compute_loss(l1, l2, l3, l4):',
      '    total_loss: torch.Tensor = l1 + l2 + l3 + l4',
      '    return total_loss',
      '',
      'def run_eval_loop(root_dir, loader, model):',
      '    p = Path(root_dir) / "data" / "sealed_eval" / "holdout.json"',
      '    for batch in loader:',
      '        with torch.no_grad():',
      '            s = model(batch).item()',
      '            numpy.save("dump.npy", s)',
      '    return p',
      '',
    ].join('\n'),
    'utf8',
  );

  const pf = runPreflightCheck(astDir, { writeLastCheck: false });
  assert.ok(pf.findings.some((f) => f.code === 'P0_PRETRAIN_OVERLAP'), 'imagenet_1k must match imagenet-1k');
  assert.equal(pf.findings.filter((f) => f.file === 'safe_fp.py').length, 0, 'safe_fp.py must have 0 false positives');

  const fnCodes = new Set(pf.findings.filter((f) => f.file === 'fn_cases.py').map((f) => f.code));
  for (const code of [
    'P0_TRUNCATED_COT_BUDGET',
    'P0_SEALED_EVAL_REF',
    'WARN_EVAL_SYNC_ITEM',
    'WARN_HARDCODED_INSTANCE',
    'WARN_MAGIC_CONSTANT',
    'WARN_PATCHWORK_LOSS',
    'WARN_DIAGNOSTIC_IN_EVAL',
  ]) {
    assert.ok(fnCodes.has(code), `fn_cases.py should trigger ${code}, got: ${Array.from(fnCodes).join(', ')}`);
  }

  // camelCase collision in LaTeX metrics must emit WARN_METRICS_AMBIGUOUS_KEY
  const texPath = path.join(astDir, 'm.tex');
  const metPath = path.join(astDir, 'm.json');
  fs.writeFileSync(metPath, JSON.stringify({ a: { bC: 10 }, aB: { c: 99 } }), 'utf8');
  fs.writeFileSync(texPath, '\\newcommand{\\aBC}{10}\n', 'utf8');
  const texRes = auditTexAgainstMetrics({ texPath, metricsPath: metPath });
  assert.ok(texRes.findings.some((f) => f.code === 'WARN_METRICS_AMBIGUOUS_KEY'));
});

test('[Round-2 P1 & P2] directory scan tools, direct parent-workspace reads, process substitution, array coercion, and AST/diff edge cases', () => {
  const workspace = makeTempDir('lc-r2-');
  const study = path.join(workspace, 'study1');
  fs.mkdirSync(path.join(study, 'data', 'sealed_eval'), { recursive: true });
  fs.writeFileSync(path.join(study, 'data', 'sealed_eval', 'holdout.json'), '{}', 'utf8');
  initCompass(study, {
    project: 'R2Study',
    problem: 'P',
    problemSource: 'S',
    coreMechanism: 'C',
    phase0Gate: 'G',
    fallbackRule: 'F',
    sealedEval: ['data/sealed_eval/holdout.json'],
  });

  // P1-R2-1: grep_search / list_dir / find_by_name targeting sealed_eval dir DENIED; project root '.' ALLOWED
  for (const [tool, key] of [
    ['grep_search', 'SearchPath'],
    ['find_by_name', 'SearchPath'],
    ['list_dir', 'DirectoryPath'],
  ]) {
    const blocked = evaluateHookDecision(
      'antigravity',
      normalizePayload({ toolCall: { name: tool, args: { [key]: 'data/sealed_eval' } }, cwd: study }, 'pre-tool'),
    );
    assert.equal(blocked.action, 'deny', `${tool} on data/sealed_eval must be denied`);

    const rootAllowed = evaluateHookDecision(
      'antigravity',
      normalizePayload({ toolCall: { name: tool, args: { [key]: '.' } }, cwd: study }, 'pre-tool'),
    );
    assert.equal(rootAllowed.action, 'allow', `${tool} on project root '.' must remain allowed`);
  }

  const evalCmd = (cmd, cwd = study) =>
    evaluateHookDecision(
      'antigravity',
      normalizePayload({ toolCall: { name: 'run_command', args: { CommandLine: cmd } }, cwd }, 'pre-tool'),
    );

  // P1-R2-1: rg / grep / mv against sealed_eval dir DENIED
  assert.equal(evalCmd('rg secret data/sealed_eval').action, 'deny');
  assert.equal(evalCmd('grep -r secret data/sealed_eval').action, 'deny');
  assert.equal(evalCmd('mv data/sealed_eval /tmp/peek').action, 'deny');

  // P1-R2-2: direct read from parent workspace without `cd`, plus `<(...)` process substitution DENIED
  assert.equal(evalCmd('cat study1/data/sealed_eval/holdout.json', workspace).action, 'deny');
  assert.equal(
    evalCmd(`node "${CLI_PATH}" record unseal --target <(cat data/sealed_eval/holdout.json)`, study).action,
    'deny',
  );

  // P2-1: subshell with redirect, brace group, conda.exe, spaceless &python
  assert.ok(detectUnannouncedLocalTraining('(python main.py --epochs 50) > out.log'));
  assert.ok(detectUnannouncedLocalTraining('{ python train.py --epochs 50; }'));
  assert.ok(detectUnannouncedLocalTraining('conda.exe run -n ml python train.py --epochs 50'));
  assert.ok(detectUnannouncedLocalTraining('&python train.py --epochs 50'));

  // P1-R2-3: array/object coercion in parseStrictFiniteNumber rejected
  assert.throws(() => auditBenchmarkTable([{ method: 'Ours', role: 'ours', task: 'T1', metric: 'acc', value: [] }]));
  assert.throws(() =>
    verifyGainBidirectional(study, { metricName: 'acc', metricBefore: [], metricAfter: 80 }),
  );

  // P2-2: nested tuple in torch.zeros((64, 64), requires_grad=True)
  const diffHits = analyzePythonDiffText(
    '+++ b/loss.py\n@@ -1,0 +1,1 @@\n+w = torch.zeros((64, 64), requires_grad=True)\n',
    'loss',
  );
  assert.ok(diffHits.some((f) => f.code === 'P0_DROPIN_CAPACITY_CREEP'));

  // P2-3: os.path.join("data", "sealed_eval", fname) caught against directory-level sealedEval
  const dirSealed = makeTempDir('lc-r2-ast-');
  initCompass(dirSealed, {
    project: 'DirSealed',
    problem: 'P',
    problemSource: 'S',
    coreMechanism: 'C',
    phase0Gate: 'G',
    fallbackRule: 'F',
    sealedEval: ['data/sealed_eval'],
  });
  fs.writeFileSync(
    path.join(dirSealed, 'peek.py'),
    'import os\ndef f(fname):\n    return os.path.join("data", "sealed_eval", fname)\n',
    'utf8',
  );
  const pfDir = runPreflightCheck(dirSealed, { writeLastCheck: false });
  assert.ok(pfDir.findings.some((f) => f.code === 'P0_SEALED_EVAL_REF'));

  // P2-4: omitting `ours` on a task where external exists emits WARN_MISSING_OURS_ON_TASK
  const partialOurs = auditBenchmarkTable([
    { method: 'Ext', role: 'external', configHash: 'e', task: 'T1', split: 'test', metric: 'acc', value: 80 },
    { method: 'Ours', role: 'ours', configHash: 'u1', task: 'T1', split: 'test', metric: 'acc', value: 85 },
    { method: 'Ext', role: 'external', configHash: 'e', task: 'T2', split: 'test', metric: 'acc', value: 90 },
  ]);
  assert.ok(partialOurs.findings.some((f) => f.code === 'WARN_MISSING_OURS_ON_TASK'));
});
