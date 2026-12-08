import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initCompass, recordDeadEnd, recordEvalUnseal, registerHypothesis, reviseHypothesis } from '../core/compass.mjs';
import {
  installAntigravityPlugin,
  installClaudeCodeSkill,
  installCodexSkill,
} from '../core/installer.mjs';
import {
  detectLargeWeightGitAdd,
  detectUnannouncedLocalTraining,
  evaluateHookDecision,
  formatResponse,
  normalizePayload,
  splitShellClauses,
} from '../hooks/dispatch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_CLI = path.resolve(__dirname, '..', 'bin', 'compass.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('PreToolUse hook guards local training, Windows trailing quotes, sealed eval, checkpoints, and zombie stacking', () => {
  // Windows quoted path with trailing backslash must not swallow next command
  const clauses = splitShellClauses('cd "C:\\foo\\bar\\"; python train.py --epochs 10');
  assert.equal(clauses.length, 2);
  assert.ok(detectUnannouncedLocalTraining('cd "C:\\foo\\bar\\"; python train.py --epochs 10'));
  assert.equal(detectUnannouncedLocalTraining('COMPASS_LOCAL_TRAIN_NOTIFIED=1 python train.py --epochs 10'), null);
  assert.equal(detectUnannouncedLocalTraining('python plot_results.py'), null);
  assert.equal(detectUnannouncedLocalTraining('ssh gpu-box "python train.py --epochs 50"'), null);
  assert.equal(detectUnannouncedLocalTraining('python train.py --help'), null);
  assert.equal(detectLargeWeightGitAdd('git add README.md && ls best.pt'), null);
  assert.equal(detectLargeWeightGitAdd('git -C repo add checkpoints/best.safetensors'), 'checkpoints/best.safetensors');

  // Set up .research project with sealedEval + hypothesis + 2 dead ends
  const dir = makeTempDir('lc-hook-');
  fs.mkdirSync(path.join(dir, 'data', 'sealed_eval'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'sealed_eval', 'holdout.json'), '{}', 'utf8');

  initCompass(dir, {
    project: 'HookTest',
    problem: 'Test hook enforcement',
    problemSource: 'Unit test',
    coreMechanism: 'Core A',
    phase0Gate: 'Pass',
    fallbackRule: 'Stop',
    sealedEval: ['data/sealed_eval/holdout.json'],
  });

  // Sealed eval blocked via Antigravity native payload (toolCall.args + workspacePaths)
  const sealedRead = normalizePayload(
    {
      toolCall: { name: 'read_file', args: { Path: 'data/sealed_eval/holdout.json' } },
      workspacePaths: [dir],
    },
    'pre-tool',
  );
  assert.equal(evaluateHookDecision('antigravity', sealedRead).action, 'deny');

  // Sealed eval blocked via cd + python -c bypass
  const sealedShell = normalizePayload(
    {
      toolCall: { name: 'run_command', args: { CommandLine: 'cd data/sealed_eval && cat holdout.json' } },
      workspacePaths: [dir],
    },
    'pre-tool',
  );
  assert.equal(evaluateHookDecision('antigravity', sealedShell).action, 'deny');

  // Single genuine compass CLI unseal invocation is allowed so user can run `compass record unseal`
  const compassCmd = normalizePayload(
    {
      toolCall: {
        name: 'run_command',
        args: { CommandLine: `node "${REAL_CLI}" record unseal --target data/sealed_eval/holdout.json` },
      },
      workspacePaths: [dir],
    },
    'pre-tool',
  );
  assert.equal(evaluateHookDecision('antigravity', compassCmd).action, 'allow');

  // After unsealing, reading holdout is allowed
  recordEvalUnseal(dir, { target: 'data/sealed_eval/holdout.json', reason: 'Final single-shot eval' });
  assert.equal(evaluateHookDecision('antigravity', sealedRead).action, 'allow');

  // Zombie-stacking breaker blocks notified training after 2 consecutive unrevised failures
  registerHypothesis(dir, {
    id: 'H1',
    observation: 'High shift error',
    lesionMetric: 'shift_ece',
    mechanism: 'Prior skew',
    competing: ['Capacity limit'],
    prediction: 'Prior fix reduces shift_ece below 0.08',
  });
  recordDeadEnd(dir, { hypothesisId: 'H1', summary: 'Try 1', whyFailed: 'No change' });
  recordDeadEnd(dir, { hypothesisId: 'H1', summary: 'Try 2', whyFailed: 'No change' });

  const trainNotified = normalizePayload(
    {
      toolCall: { name: 'run_command', args: { CommandLine: 'COMPASS_LOCAL_TRAIN_NOTIFIED=1 python train.py --epochs 5' } },
      workspacePaths: [dir],
    },
    'pre-tool',
  );
  const zombieDecision = evaluateHookDecision('antigravity', trainNotified);
  assert.equal(zombieDecision.action, 'deny');
  assert.match(zombieDecision.reason, /Anti-Stacking Breaker/);

  // Explicit override allows it
  const overrideTrain = normalizePayload(
    {
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'COMPASS_LOCAL_TRAIN_NOTIFIED=1 COMPASS_ALLOW_STACKING=1 python train.py --epochs 5' },
      },
      workspacePaths: [dir],
    },
    'pre-tool',
  );
  assert.equal(evaluateHookDecision('antigravity', overrideTrain).action, 'allow');

  // Revising hypothesis clears the stacking block
  reviseHypothesis(dir, { id: 'H1', whyRevised: 'Switched root cause after 2 failures' });
  assert.equal(evaluateHookDecision('antigravity', trainNotified).action, 'allow');
});

test('Stop hook defaults to zero-token advisory banner, deduplicates per conversation, and skips subagents', () => {
  const dir = makeTempDir('lc-stop-');
  initCompass(dir, {
    project: 'StopTest',
    problem: 'Test stop advisory',
    problemSource: 'Unit test',
    coreMechanism: 'Core A',
    phase0Gate: 'Pass',
    fallbackRule: 'Stop',
  });
  fs.writeFileSync(
    path.join(dir, '.research', '.last-check.json'),
    JSON.stringify({
      checkedAt: new Date().toISOString(),
      ok: false,
      p0Count: 1,
      warnCount: 0,
      p0Codes: ['P0_FIT_ON_EVAL_DATA: leaked scaler'],
    }),
    'utf8',
  );

  // Subagent is always skipped
  const subPayload = normalizePayload(
    { cwd: dir, conversationId: 'sub-1', parentConversationId: 'parent-1', nestingDepth: 1 },
    'stop',
  );
  assert.equal(evaluateHookDecision('antigravity', subPayload).action, 'allow');

  // Main conversation gets 0-token advisory user_markdown once
  const mainPayload = normalizePayload({ cwd: dir, conversationId: 'conv-1' }, 'stop');
  const first = evaluateHookDecision('antigravity', mainPayload, {});
  assert.equal(first.action, 'advise');
  const formatted = formatResponse('antigravity', 'stop', first);
  assert.equal(formatted.systemMessage, '');
  assert.match(formatted.metadata.user_markdown, /unresolved P0/);

  // Second stop in same conversation for same checkedAt is deduplicated
  const second = evaluateHookDecision('antigravity', mainPayload, {});
  assert.equal(second.action, 'allow');

  // Opt-in block mode emits continue on Antigravity / block on Claude Code
  const mainPayload2 = normalizePayload({ cwd: dir, conversationId: 'conv-2' }, 'stop');
  const blocked = evaluateHookDecision('antigravity', mainPayload2, { COMPASS_STOP_MODE: 'block' });
  assert.equal(blocked.action, 'continue');
  assert.equal(formatResponse('antigravity', 'stop', blocked).decision, 'continue');
  assert.equal(formatResponse('claude-code', 'stop', blocked).decision, 'block');
});

test('pure-copy installers work for Antigravity, Claude Code, and Codex with strict path safety', () => {
  const scratch = makeTempDir('lc-install-');
  const agTarget = path.join(scratch, 'ag-lab-compass');
  const ccTarget = path.join(scratch, 'cc-lab-compass');
  const codexTarget = path.join(scratch, 'codex-lab-compass');

  const agRes = installAntigravityPlugin({ targetDir: agTarget });
  assert.equal(agRes.ok, true);
  assert.equal(agRes.symlinksCreated, 0);
  assert.equal(agRes.touchedHostConfigJson, false);
  assert.ok(fs.existsSync(path.join(agTarget, 'plugin.json')));
  assert.ok(fs.existsSync(path.join(agTarget, 'skills', 'lab-compass', 'agents', 'openai.yaml')));

  const ccRes = installClaudeCodeSkill({ targetDir: ccTarget });
  assert.equal(ccRes.ok, true);
  assert.ok(fs.existsSync(path.join(ccTarget, 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(ccTarget, 'references', 'correction-playbook.md')));

  const codexRes = installCodexSkill({ targetDir: codexTarget });
  assert.equal(codexRes.ok, true);
  assert.ok(fs.existsSync(path.join(codexTarget, 'agents', 'openai.yaml')));

  // Path safety rejections
  assert.throws(() => installAntigravityPlugin({ targetDir: os.homedir() }));
  assert.throws(() => installAntigravityPlugin({ targetDir: '\\\\127.0.0.1\\c$\\tmp\\evil' }));
  assert.throws(() => installAntigravityPlugin({ targetDir: path.join(scratch, 'bad. ') }));
});
