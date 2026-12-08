import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  generatePivotNote,
  getHypothesisStates,
  initCompass,
  loadCompass,
  recordDeadEnd,
  recordEvalUnseal,
  recordReceipt,
  registerHypothesis,
  relockCompass,
  reviseHypothesis,
  verifyGainBidirectional,
} from '../core/compass.mjs';
import { generateBrief } from '../core/brief.mjs';
import { runLiveDemo } from '../core/demo.mjs';
import { runDoctor } from '../core/doctor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'compass.mjs');

function makeTempProject(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('compass init, drift detection, relock, and irreversible sealed-eval watermark', () => {
  const dir = makeTempProject('lc-compass-');
  const res = initCompass(dir, {
    project: 'AlphaStudy',
    problem: 'Minority class recall drops under label shift',
    problemSource: 'Validation slice error audit',
    coreMechanism: 'Prior-adjusted logit margin without extra parameters',
    targetBaselines: ['TempScaling', 'ZeroParamPrior'],
    phase0Gate: 'Minority ECE < 0.08 on dev',
    fallbackRule: 'Revert to ZeroParamPrior',
    sealedEval: ['data/sealed_eval/test.json'],
  });
  assert.equal(res.ok, true);
  assert.equal(loadCompass(dir).lockMatches, true);

  // Tamper compass without relock -> drift detected
  const raw = JSON.parse(fs.readFileSync(res.paths.compassPath, 'utf8'));
  raw.coreMechanism = 'Swapped to generic fine-tuning';
  fs.writeFileSync(res.paths.compassPath, JSON.stringify(raw, null, 2), 'utf8');
  assert.equal(loadCompass(dir).lockMatches, false);

  relockCompass(dir);
  assert.equal(loadCompass(dir).lockMatches, true);

  // Irreversible sealed-eval unseal watermark
  const u1 = recordEvalUnseal(dir, { target: 'data/sealed_eval/test.json', reason: 'Final confirmatory run' });
  assert.equal(u1.entry.status, 'CONFIRMATORY');
  assert.equal(u1.inCompassSealedEval, true);
  const u2 = recordEvalUnseal(dir, { target: 'data/sealed_eval/test.json', reason: 'Second peek' });
  assert.equal(u2.entry.status, 'POST_HOC_EXPLORATORY');
});

test('4-slot hypothesis lifecycle, bidirectional lesion audit, zombie-stacking breaker, and pivot note', () => {
  const dir = makeTempProject('lc-hyp-');
  initCompass(dir, {
    project: 'BetaCausal',
    problem: 'Calibration degrades on shifted domains',
    problemSource: 'Table 2 error analysis',
    coreMechanism: 'Unlabeled prior calibration',
    phase0Gate: 'ECE < 0.07',
    fallbackRule: 'Close line if ECE >= 0.10',
  });

  // Missing competing explanation must throw
  assert.throws(() =>
    registerHypothesis(dir, {
      observation: 'ECE spikes on shifted split',
      lesionMetric: 'minority_ece',
      mechanism: 'Prior mismatch',
      competing: '',
      prediction: 'ECE drops below 0.08',
    }),
  );

  // Vague prediction flags vacuousTestWarning
  const h1 = registerHypothesis(dir, {
    id: 'H1',
    mode: 'targeted-fix',
    observation: 'Minority classes are systematically under-predicted',
    lesionMetric: 'minority_ece',
    lesionBaseline: 0.25,
    lesionDirection: 'down',
    mechanism: 'Label-prior shift skews softmax intercept',
    competing: ['Capacity underfitting', 'BatchNorm drift'],
    prediction: 'better',
    simplestCounterfactual: 'Post-hoc temperature scaling on existing logits',
    stopRule: 'Stop if minority_ece stays > 0.15',
  });
  assert.equal(h1.vacuousTestWarning, true);

  // Bidirectional gain audit: metric up, lesion NOT measured -> UNVERIFIED_CORRELATION_ONLY
  const g1 = verifyGainBidirectional(dir, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 70.0,
    metricAfter: 72.5,
    externalBaseline: 71.0,
  });
  assert.equal(g1.ok, false);
  assert.equal(g1.entry.verdict, 'UNVERIFIED_CORRELATION_ONLY');

  // Bidirectional gain audit: metric up, lesion moved WRONG direction -> UNVERIFIED_CORRELATION_ONLY
  const g2 = verifyGainBidirectional(dir, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 70.0,
    metricAfter: 72.5,
    externalBaseline: 71.0,
    lesionAfter: 0.28,
  });
  assert.equal(g2.ok, false);
  assert.equal(g2.entry.verdict, 'UNVERIFIED_CORRELATION_ONLY');

  // Lesion fixed, but still trails external baseline -> LESION_FIXED_BUT_UNDERPERFORMS_BASELINE
  const g3 = verifyGainBidirectional(dir, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 70.0,
    metricAfter: 70.8,
    externalBaseline: 71.5,
    lesionAfter: 0.09,
  });
  assert.equal(g3.ok, false);
  assert.equal(g3.entry.verdict, 'LESION_FIXED_BUT_UNDERPERFORMS_BASELINE');

  // Both main metric beats external AND Step-1 lesion shrank -> BIDIRECTIONAL_VERIFIED
  const g4 = verifyGainBidirectional(dir, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 70.0,
    metricAfter: 74.2,
    externalBaseline: 71.5,
    simpleBaseline: 70.9,
    lesionAfter: 0.07,
  });
  assert.equal(g4.ok, true);
  assert.equal(g4.entry.verdict, 'BIDIRECTIONAL_VERIFIED');

  // Metric regression -> NO_GAIN_OR_REGRESSION
  const g5 = verifyGainBidirectional(dir, {
    hypothesisId: 'H1',
    metricName: 'macro_f1',
    metricBefore: 70.0,
    metricAfter: 68.5,
    lesionAfter: 0.07,
  });
  assert.equal(g5.ok, false);
  assert.equal(g5.entry.verdict, 'NO_GAIN_OR_REGRESSION');

  // Zombie-stacking circuit breaker: 2 consecutive unrevised failures -> alert
  const d1 = recordDeadEnd(dir, {
    hypothesisId: 'H1',
    summary: 'Entropy penalty failed',
    whyFailed: 'Lesion stayed at 0.24',
  });
  assert.equal(d1.zombieStackingAlert, false);

  const d2 = recordDeadEnd(dir, {
    hypothesisId: 'H1',
    summary: 'Stacked teacher failed',
    whyFailed: 'Lesion stayed at 0.25',
  });
  assert.equal(d2.zombieStackingAlert, true);
  assert.equal(d2.consecutiveFailures, 2);

  // Grounded pivot note cites actual observation and latest failure
  const pivot = generatePivotNote(dir, {
    hypothesisId: 'H1',
    nextAction: 'evaluating logit prior adjustment without auxiliary losses',
  });
  assert.match(pivot.paragraph, /minority_ece/);
  assert.match(pivot.paragraph, /Stacked teacher failed/);

  // Revising hypothesis resets consecutive unrevised failure counter
  reviseHypothesis(dir, {
    id: 'H1',
    action: 'revise-mechanism',
    whyRevised: 'Auxiliary losses did not reduce minority_ece',
    newMechanism: 'Direct class-prior intercept shift',
    newPrediction: 'Intercept shift cuts minority_ece below 0.10 on dev-shift',
  });
  const statesAfter = getHypothesisStates(loadCompass(dir));
  assert.equal(statesAfter[0].consecutiveFailuresSinceRevision, 0);
  assert.equal(statesAfter[0].zombieStackingAlert, false);

  // Brief & receipt generation
  recordReceipt(dir, { summary: 'Prior shift verified', verdict: 'positive', metrics: 'macro_f1=74.2' });
  const brief = generateBrief(dir, { mode: 'handoff', writeFile: true });
  assert.match(brief.text, /BIDIRECTIONAL_VERIFIED|NO_GAIN_OR_REGRESSION/);
  assert.ok(fs.existsSync(brief.writtenPath));
});

test('CLI demo, doctor, and strict unknown-flag rejection', () => {
  const demo = runLiveDemo();
  assert.equal(demo.ok, true);
  assert.equal(demo.details.correlationVerdict, 'UNVERIFIED_CORRELATION_ONLY');
  assert.equal(demo.details.verifiedVerdict, 'BIDIRECTIONAL_VERIFIED');
  assert.equal(demo.details.zombieStackingAlert, true);
  assert.equal(demo.details.firstUnseal, 'CONFIRMATORY');
  assert.equal(demo.details.secondUnseal, 'POST_HOC_EXPLORATORY');

  const doc = runDoctor();
  assert.equal(doc.ok, true);
  assert.equal(doc.runtime.pythonAstReady, true);

  const badFlag = spawnSync(process.execPath, [CLI_PATH, 'status', '--bogus-flag', '1'], {
    shell: false,
    encoding: 'utf8',
  });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown flag/);
});
