// .research/ compass, append-only dead-end ledger, 4-slot hypothesis ledger,
// bidirectional closed-loop gain audit, and grounded natural-prose pivot generator.
// Guarantees: zero delete APIs, SHA-256 lock verification, irreversible sealed-eval watermark,
// revision-counter-based zombie stacking detection (immune to same-ms timestamps or clock skew).

import path from 'node:path';
import {
  appendJsonlLineSync,
  assertSafeLocalPath,
  atomicWriteJsonSync,
  ensureDirSync,
  isFilesystemRoot,
  isProtectedHostWriteTarget,
  isSameOrSubpath,
  isSymlink,
  normalizeComparePath,
  nowIso,
  parseStrictFiniteNumber,
  readJsonlSafeSync,
  readJsonSafeSync,
  realpathNearestNative,
  safeStat,
  sha256Text,
} from './fs-utils.mjs';

export const RESEARCH_DIR = '.research';
export const COMPASS_FILE = 'compass.json';
export const LEDGER_FILE = 'dead-ends.jsonl';
export const HYPOTHESES_FILE = 'hypotheses.jsonl';
export const GAINS_FILE = 'gains.jsonl';
export const LAST_CHECK_FILE = '.last-check.json';

export function getResearchPaths(projectRoot) {
  const absRoot = assertSafeLocalPath(projectRoot, 'projectRoot');
  const dir = path.join(absRoot, RESEARCH_DIR);
  return {
    root: absRoot,
    dir,
    compassPath: path.join(dir, COMPASS_FILE),
    ledgerPath: path.join(dir, LEDGER_FILE),
    hypothesesPath: path.join(dir, HYPOTHESES_FILE),
    gainsPath: path.join(dir, GAINS_FILE),
    lastCheckPath: path.join(dir, LAST_CHECK_FILE),
  };
}

export function computeCompassLockHash(compass) {
  const canonical = {
    schemaVersion: compass.schemaVersion ?? 1,
    project: String(compass.project ?? ''),
    problem: String(compass.problem ?? ''),
    problemSource: String(compass.problemSource ?? ''),
    coreMechanism: String(compass.coreMechanism ?? ''),
    targetBaselines: Array.isArray(compass.targetBaselines) ? compass.targetBaselines.map(String) : [],
    phase0Gate: String(compass.phase0Gate ?? ''),
    fallbackRule: String(compass.fallbackRule ?? ''),
    forbiddenDetours: Array.isArray(compass.forbiddenDetours) ? compass.forbiddenDetours.map(String) : [],
    backbones: Array.isArray(compass.backbones) ? compass.backbones.map(String) : [],
    datasets: Array.isArray(compass.datasets) ? compass.datasets.map(String) : [],
    sealedEval: Array.isArray(compass.sealedEval) ? compass.sealedEval.map(String) : [],
  };
  return sha256Text(JSON.stringify(canonical));
}

function normalizeList(input) {
  if (Array.isArray(input)) {
    return input.map((s) => String(s ?? '').trim()).filter(Boolean);
  }
  if (typeof input === 'string' && input.trim()) {
    return input
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function assertWritableResearchPaths(paths) {
  if (isFilesystemRoot(paths.root)) {
    throw new Error(`Refusing to write .research into filesystem root: ${paths.root}`);
  }
  const err = isProtectedHostWriteTarget(paths.root);
  if (err) throw new Error(err);
  if (isSymlink(paths.dir)) {
    throw new Error(`Refusing to write into symlink or junction directory: ${paths.dir}`);
  }
  for (const p of [paths.compassPath, paths.ledgerPath, paths.hypothesesPath, paths.gainsPath]) {
    if (isSymlink(p)) {
      throw new Error(`Refusing to write to symlink file: ${p}`);
    }
  }
}

export function initCompass(projectRoot, options = {}) {
  const paths = getResearchPaths(projectRoot);
  assertWritableResearchPaths(paths);
  const existing = safeStat(paths.compassPath);
  if (existing && !options.force) {
    throw new Error(`Compass already exists (${paths.compassPath}); pass --force to update and relock.`);
  }

  const now = nowIso();
  const compass = {
    schemaVersion: 1,
    project: String(options.project || path.basename(paths.root)).trim(),
    createdAt: existing ? readJsonSafeSync(paths.compassPath, {})?.createdAt || now : now,
    updatedAt: now,
    problem: String(
      options.problem || '(TBD: concrete problem with grounded source; no strawman motivations)',
    ).trim(),
    problemSource: String(
      options.problemSource || '(TBD: paper section, data observation, or stakeholder requirement)',
    ).trim(),
    coreMechanism: String(
      options.coreMechanism || '(TBD: protected core mechanism; do not silently swap for generic recipes)',
    ).trim(),
    targetBaselines: normalizeList(options.targetBaselines),
    phase0Gate: String(
      options.phase0Gate || '(TBD: minimal pre-registered falsification test and threshold)',
    ).trim(),
    fallbackRule: String(
      options.fallbackRule || '(TBD: pre-committed fallback or stop rule if gate fails)',
    ).trim(),
    forbiddenDetours: normalizeList(
      options.forbiddenDetours && options.forbiddenDetours.length > 0
        ? options.forbiddenDetours
        : [
            'Do not silently replace the protected core mechanism with a generic recipe',
            'Do not split compute across unrelated speculative branches',
            'Do not silently downgrade a capability-fix goal into a diagnostic report',
          ],
    ),
    backbones: normalizeList(options.backbones),
    datasets: normalizeList(options.datasets),
    sealedEval: normalizeList(options.sealedEval),
    lockSha256: '',
  };
  compass.lockSha256 = computeCompassLockHash(compass);

  ensureDirSync(paths.dir);
  atomicWriteJsonSync(paths.compassPath, compass);

  if (!safeStat(paths.ledgerPath)) {
    appendJsonlLineSync(paths.ledgerPath, {
      kind: 'init',
      recordedAt: now,
      project: compass.project,
      lockSha256: compass.lockSha256,
      summary: 'Initialized research compass',
    });
  } else {
    appendJsonlLineSync(paths.ledgerPath, {
      kind: 'relock',
      recordedAt: now,
      project: compass.project,
      lockSha256: compass.lockSha256,
      summary: 'Updated and relocked research compass with --force',
    });
  }

  return { ok: true, paths, compass };
}

export function loadCompass(projectRoot) {
  const paths = getResearchPaths(projectRoot);
  if (isSymlink(paths.dir) || isSymlink(paths.compassPath)) return null;
  const compass = readJsonSafeSync(paths.compassPath, null);
  if (!compass || typeof compass !== 'object' || Array.isArray(compass)) return null;
  const computedHash = computeCompassLockHash(compass);
  const lockMatches = Boolean(compass.lockSha256 && compass.lockSha256 === computedHash);
  const ledger = readJsonlSafeSync(paths.ledgerPath);
  const hypothesesLog = readJsonlSafeSync(paths.hypothesesPath);
  const gainsLog = readJsonlSafeSync(paths.gainsPath);
  return { paths, compass, computedHash, lockMatches, ledger, hypothesesLog, gainsLog };
}

export function relockCompass(projectRoot) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error(`Compass not found: ${path.join(projectRoot, RESEARCH_DIR, COMPASS_FILE)}`);
  }
  assertWritableResearchPaths(loaded.paths);
  const updated = {
    ...loaded.compass,
    updatedAt: nowIso(),
  };
  updated.lockSha256 = computeCompassLockHash(updated);
  atomicWriteJsonSync(loaded.paths.compassPath, updated);
  appendJsonlLineSync(loaded.paths.ledgerPath, {
    kind: 'relock',
    recordedAt: updated.updatedAt,
    project: updated.project,
    lockSha256: updated.lockSha256,
    summary: 'Confirmed compass edits and refreshed SHA-256 lock',
  });
  return { ok: true, compass: updated, paths: loaded.paths };
}

export function normalizeTargetRel(projectRoot, targetInput) {
  const rootReal = realpathNearestNative(path.resolve(projectRoot));
  const raw = String(targetInput || '').trim();
  if (!raw) throw new Error('Target path must not be empty');
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(rootReal, raw);
  const candReal = realpathNearestNative(candidate);
  if (isSameOrSubpath(rootReal, candReal)) {
    return path.relative(rootReal, candReal).replace(/\\/g, '/').toLowerCase();
  }
  return normalizeComparePath(candReal).replace(/\\/g, '/');
}

/**
 * Reconstruct live state for each registered hypothesis.
 * Uses integer `hypothesisRevision` on dead-ends (immune to same-ms timestamps or clock skew).
 */
export function getHypothesisStates(loaded) {
  const byId = new Map();
  for (const ev of loaded.hypothesesLog || []) {
    if (!ev || typeof ev !== 'object') continue;
    const id = String(ev.id || '').trim();
    if (!id) continue;
    if (ev.kind === 'hypothesis_add') {
      byId.set(id, {
        id,
        status: 'active',
        mode: ev.mode || 'targeted-fix',
        createdAt: ev.recordedAt,
        updatedAt: ev.recordedAt,
        lastRevisedAt: ev.recordedAt,
        revisionCount: 0,
        observation: ev.observation || '',
        lesionMetric: ev.lesionMetric || '',
        lesionBaseline: ev.lesionBaseline ?? null,
        lesionDirection: ev.lesionDirection || 'down',
        mechanism: ev.mechanism || '',
        competingExplanations: Array.isArray(ev.competingExplanations) ? ev.competingExplanations : [],
        differentiatingPrediction: ev.differentiatingPrediction || '',
        simplestCounterfactual: ev.simplestCounterfactual || '',
        stopRule: ev.stopRule || '',
        vacuousTestWarning: Boolean(ev.vacuousTestWarning),
        deadEndsTotal: 0,
        consecutiveFailuresSinceRevision: 0,
        zombieStackingAlert: false,
        latestGainAudit: null,
        revisions: [],
      });
    } else if (ev.kind === 'hypothesis_revise') {
      const cur = byId.get(id);
      if (!cur) continue;
      cur.revisionCount += 1;
      cur.updatedAt = ev.recordedAt;
      cur.lastRevisedAt = ev.recordedAt;
      cur.status = ev.action === 'close' ? 'closed' : ev.action === 'reopen' ? 'active' : 'revised';
      if (ev.newMechanism) cur.mechanism = ev.newMechanism;
      if (ev.newPrediction) cur.differentiatingPrediction = ev.newPrediction;
      if (ev.newMode) cur.mode = ev.newMode;
      cur.revisions.push({
        recordedAt: ev.recordedAt,
        action: ev.action || 'lower-confidence',
        whyRevised: ev.whyRevised || '',
        newMechanism: ev.newMechanism || '',
      });
    }
  }

  for (const de of loaded.ledger || []) {
    if (de.kind !== 'dead_end') continue;
    const hid = String(de.hypothesisId || '').trim();
    if (!hid || !byId.has(hid)) continue;
    const cur = byId.get(hid);
    cur.deadEndsTotal += 1;
    if (typeof de.hypothesisRevision === 'number' && Number.isInteger(de.hypothesisRevision)) {
      if (de.hypothesisRevision === cur.revisionCount) {
        cur.consecutiveFailuresSinceRevision += 1;
      }
    } else if (!cur.lastRevisedAt || String(de.recordedAt || '') > String(cur.lastRevisedAt)) {
      cur.consecutiveFailuresSinceRevision += 1;
    }
  }

  for (const g of loaded.gainsLog || []) {
    if (g.kind !== 'gain_audit') continue;
    const hid = String(g.hypothesisId || '').trim();
    if (hid && byId.has(hid)) {
      byId.get(hid).latestGainAudit = g;
    }
  }

  return Array.from(byId.values()).map((h) => ({
    ...h,
    zombieStackingAlert: h.status !== 'closed' && h.consecutiveFailuresSinceRevision >= 2,
  }));
}

export function registerHypothesis(
  projectRoot,
  {
    id,
    mode = 'targeted-fix',
    observation,
    lesionMetric,
    lesionBaseline = null,
    lesionDirection = 'down',
    mechanism,
    competing,
    prediction,
    simplestCounterfactual = '',
    stopRule = '',
  },
) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  assertWritableResearchPaths(loaded.paths);

  const normMode = String(mode || 'targeted-fix').trim().toLowerCase();
  if (normMode !== 'exploratory-probe' && normMode !== 'targeted-fix') {
    throw new Error(`--mode must be "exploratory-probe" or "targeted-fix", got: ${mode}`);
  }
  const normDir = String(lesionDirection || 'down').trim().toLowerCase();
  if (normDir !== 'down' && normDir !== 'up') {
    throw new Error(`--lesion-direction must be "down" or "up", got: ${lesionDirection}`);
  }
  if (!String(observation || '').trim()) {
    throw new Error('registerHypothesis requires --observation');
  }
  if (!String(mechanism || '').trim()) {
    throw new Error('registerHypothesis requires --mechanism');
  }
  if (!String(lesionMetric || '').trim()) {
    throw new Error('registerHypothesis requires --lesion-metric (Step-1 diagnostic symptom)');
  }

  const competingList = normalizeList(competing);
  if (competingList.length === 0) {
    throw new Error(
      'registerHypothesis requires at least one competing explanation via --competing (thought-experiment discipline).',
    );
  }

  const existingIds = new Set(getHypothesisStates(loaded).map((h) => h.id));
  let finalId = String(id || '').trim();
  if (!finalId) {
    let idx = existingIds.size + 1;
    while (existingIds.has(`H${idx}`)) idx += 1;
    finalId = `H${idx}`;
  } else if (existingIds.has(finalId)) {
    throw new Error(`Hypothesis id already exists: ${finalId}. Use \`compass hypothesis revise --id ${finalId}\`.`);
  }

  let parsedBaseline = null;
  if (lesionBaseline !== null && lesionBaseline !== undefined && String(lesionBaseline).trim() !== '') {
    parsedBaseline = parseStrictFiniteNumber(lesionBaseline, '--lesion-baseline');
  }

  const predStr = String(prediction || '').trim();
  const vacuousTestWarning =
    predStr.length < 12 ||
    /^(?:it works|improves|better|higher accuracy|tbd|none|n\/a)$/i.test(predStr);

  const entry = {
    kind: 'hypothesis_add',
    id: finalId,
    recordedAt: nowIso(),
    mode: normMode,
    observation: String(observation).trim(),
    lesionMetric: String(lesionMetric).trim(),
    lesionBaseline: parsedBaseline,
    lesionDirection: normDir,
    mechanism: String(mechanism).trim(),
    competingExplanations: competingList,
    differentiatingPrediction: predStr,
    simplestCounterfactual: String(simplestCounterfactual || '').trim(),
    stopRule: String(stopRule || '').trim(),
    vacuousTestWarning,
  };

  appendJsonlLineSync(loaded.paths.hypothesesPath, entry);
  return { ok: true, entry, vacuousTestWarning };
}

export function reviseHypothesis(
  projectRoot,
  { id, action = 'lower-confidence', whyRevised, newMechanism = '', newPrediction = '', newMode = '' },
) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  assertWritableResearchPaths(loaded.paths);
  const hid = String(id || '').trim();
  if (!hid) throw new Error('reviseHypothesis requires --id');
  const states = getHypothesisStates(loaded);
  const target = states.find((h) => h.id === hid);
  if (!target) {
    throw new Error(`Unknown hypothesis id: ${hid}`);
  }
  const allowedActions = new Set(['lower-confidence', 'revise-mechanism', 'close', 'reopen']);
  const normAction = String(action || 'lower-confidence').trim().toLowerCase();
  if (!allowedActions.has(normAction)) {
    throw new Error(`--action must be lower-confidence | revise-mechanism | close | reopen, got: ${action}`);
  }
  if (target.status === 'closed' && normAction !== 'reopen') {
    throw new Error(
      `Hypothesis ${hid} is already closed; pass --action reopen explicitly or register a new hypothesis.`,
    );
  }
  if (!String(whyRevised || '').trim()) {
    throw new Error('reviseHypothesis requires --why describing which prediction failed or changed');
  }
  const normNewMode = String(newMode || '').trim().toLowerCase();
  if (normNewMode && normNewMode !== 'exploratory-probe' && normNewMode !== 'targeted-fix') {
    throw new Error(`--mode must be exploratory-probe | targeted-fix, got: ${newMode}`);
  }

  const entry = {
    kind: 'hypothesis_revise',
    id: hid,
    recordedAt: nowIso(),
    action: normAction,
    whyRevised: String(whyRevised).trim(),
    newMechanism: String(newMechanism || '').trim(),
    newPrediction: String(newPrediction || '').trim(),
    newMode: normNewMode,
  };
  appendJsonlLineSync(loaded.paths.hypothesesPath, entry);
  return { ok: true, entry };
}

export function recordDeadEnd(
  projectRoot,
  { summary, whyFailed = '', evidencePath = '', category = 'hypothesis', hypothesisId = '', failedPrediction = '' },
) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  assertWritableResearchPaths(loaded.paths);
  if (!String(summary || '').trim()) {
    throw new Error('recordDeadEnd requires --summary');
  }
  const hid = String(hypothesisId || '').trim();
  let targetRevision = null;
  if (hid) {
    const target = getHypothesisStates(loaded).find((h) => h.id === hid);
    if (!target) {
      throw new Error(`Unknown --hypothesis id: ${hid}`);
    }
    targetRevision = target.revisionCount;
  }
  const entry = {
    kind: 'dead_end',
    recordedAt: nowIso(),
    category: String(category || 'hypothesis').trim(),
    hypothesisId: hid,
    ...(targetRevision !== null ? { hypothesisRevision: targetRevision } : {}),
    summary: String(summary).trim(),
    whyFailed: String(whyFailed || '').trim(),
    failedPrediction: String(failedPrediction || '').trim(),
    evidencePath: String(evidencePath || '').trim(),
  };
  appendJsonlLineSync(loaded.paths.ledgerPath, entry);

  let zombieStackingAlert = false;
  let consecutiveFailures = 0;
  if (hid) {
    const refreshed = loadCompass(projectRoot);
    const st = getHypothesisStates(refreshed).find((h) => h.id === hid);
    if (st) {
      zombieStackingAlert = st.zombieStackingAlert;
      consecutiveFailures = st.consecutiveFailuresSinceRevision;
    }
  }
  return { ok: true, entry, zombieStackingAlert, consecutiveFailures };
}

export function recordReceipt(projectRoot, { summary, verdict = 'mixed', evidencePath = '', metrics = '' }) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  assertWritableResearchPaths(loaded.paths);
  if (!String(summary || '').trim()) {
    throw new Error('recordReceipt requires --summary');
  }
  const allowedVerdicts = new Set(['positive', 'negative', 'mixed', 'blocked']);
  const normVerdict = String(verdict || 'mixed').trim().toLowerCase();
  if (!allowedVerdicts.has(normVerdict)) {
    throw new Error(`--verdict must be positive | negative | mixed | blocked, got: ${verdict}`);
  }
  const entry = {
    kind: 'receipt',
    recordedAt: nowIso(),
    verdict: normVerdict,
    summary: String(summary).trim(),
    evidencePath: String(evidencePath || '').trim(),
    metrics: String(metrics || '').trim(),
  };
  appendJsonlLineSync(loaded.paths.ledgerPath, entry);
  return { ok: true, entry };
}

/**
 * Bidirectional Closed-Loop Audit:
 * Verify that an observed main-metric improvement is accompanied by measurable
 * reduction of the Step-1 diagnostic lesion (prevents confounding / accidental gains).
 */
export function verifyGainBidirectional(
  projectRoot,
  {
    hypothesisId = '',
    metricName,
    metricBefore,
    metricAfter,
    metricDirection = 'up',
    externalBaseline = null,
    simpleBaseline = null,
    lesionMetric = '',
    lesionBefore = null,
    lesionAfter = null,
    lesionDirection = '',
    evidencePath = '',
    notes = '',
  },
) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  assertWritableResearchPaths(loaded.paths);

  const mName = String(metricName || '').trim();
  if (!mName) throw new Error('verify-gain requires --metric');
  const mBefore = parseStrictFiniteNumber(metricBefore, '--metric-before');
  const mAfter = parseStrictFiniteNumber(metricAfter, '--metric-after');

  const mDir = String(metricDirection || 'up').trim().toLowerCase();
  if (mDir !== 'up' && mDir !== 'down') {
    throw new Error(`--metric-direction must be up | down, got: ${metricDirection}`);
  }

  let linked = null;
  const hid = String(hypothesisId || '').trim();
  if (hid) {
    linked = getHypothesisStates(loaded).find((h) => h.id === hid);
    if (!linked) throw new Error(`Unknown --hypothesis id: ${hid}`);
  }

  const lMetric = String(lesionMetric || linked?.lesionMetric || '').trim();
  const lDir = String(lesionDirection || linked?.lesionDirection || 'down').trim().toLowerCase();
  if (lDir !== 'down' && lDir !== 'up') {
    throw new Error(`--lesion-direction must be down | up, got: ${lesionDirection}`);
  }

  const parseOptNum = (val, label) => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    return parseStrictFiniteNumber(val, label);
  };

  const extVal = parseOptNum(externalBaseline, '--external-baseline');
  const simpVal = parseOptNum(simpleBaseline, '--simple-baseline');
  const rawLesionBefore =
    lesionBefore !== null && lesionBefore !== undefined && !(typeof lesionBefore === 'string' && lesionBefore.trim() === '')
      ? lesionBefore
      : linked?.lesionBaseline;
  const lBefore = parseOptNum(rawLesionBefore, '--lesion-before');
  const lAfter = parseOptNum(lesionAfter, '--lesion-after');

  const metricDelta = mAfter - mBefore;
  const metricImproved = mDir === 'up' ? metricDelta > 0 : metricDelta < 0;
  const beatsExternal = extVal === null ? null : mDir === 'up' ? mAfter > extVal : mAfter < extVal;
  const beatsSimple = simpVal === null ? null : mDir === 'up' ? mAfter > simpVal : mAfter < simpVal;

  const lesionMeasured = Boolean(lMetric && lBefore !== null && lAfter !== null);
  const lesionDelta = lesionMeasured ? lAfter - lBefore : null;
  const lesionImproved = lesionMeasured ? (lDir === 'down' ? lesionDelta < 0 : lesionDelta > 0) : false;

  let verdict;
  let explanation;
  if (!metricImproved) {
    verdict = 'NO_GAIN_OR_REGRESSION';
    explanation = `Main metric "${mName}" did not improve (${mBefore} -> ${mAfter}, expected ${mDir}).`;
  } else if (!lesionMeasured) {
    verdict = 'UNVERIFIED_CORRELATION_ONLY';
    explanation = `Main metric "${mName}" improved (${mBefore} -> ${mAfter}), but Step-1 lesion "${lMetric || '(unspecified)'}" was NOT re-measured. Do not claim causal mechanism validation yet.`;
  } else if (!lesionImproved) {
    verdict = 'UNVERIFIED_CORRELATION_ONLY';
    explanation = `Main metric "${mName}" improved (${mBefore} -> ${mAfter}), but Step-1 lesion "${lMetric}" did NOT move in the predicted direction (${lBefore} -> ${lAfter}, expected ${lDir}). Suspect confounding, capacity creep, or accidental gain.`;
  } else if (beatsExternal === false || beatsSimple === false) {
    verdict = 'LESION_FIXED_BUT_UNDERPERFORMS_BASELINE';
    explanation = `Step-1 lesion "${lMetric}" improved (${lBefore} -> ${lAfter}), confirming mechanism contact, but main metric (${mAfter}) still trails external (${extVal ?? 'n/a'}) or simple (${simpVal ?? 'n/a'}) baseline.`;
  } else {
    verdict = 'BIDIRECTIONAL_VERIFIED';
    explanation = `Bidirectional loop closed: main metric "${mName}" improved (${mBefore} -> ${mAfter}) AND Step-1 lesion "${lMetric}" moved as predicted (${lBefore} -> ${lAfter}).`;
  }

  const entry = {
    kind: 'gain_audit',
    recordedAt: nowIso(),
    hypothesisId: hid,
    metricName: mName,
    metricBefore: mBefore,
    metricAfter: mAfter,
    metricDelta,
    metricDirection: mDir,
    externalBaseline: extVal,
    simpleBaseline: simpVal,
    beatsExternal,
    beatsSimple,
    lesionMetric: lMetric,
    lesionBefore: lBefore,
    lesionAfter: lAfter,
    lesionDelta,
    lesionDirection: lDir,
    lesionMeasured,
    lesionImproved,
    verdict,
    explanation,
    evidencePath: String(evidencePath || '').trim(),
    notes: String(notes || '').trim(),
  };

  appendJsonlLineSync(loaded.paths.gainsPath, entry);
  return { ok: verdict === 'BIDIRECTIONAL_VERIFIED', entry };
}

export function recordEvalUnseal(projectRoot, { target, reason = '' }) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  assertWritableResearchPaths(loaded.paths);
  const normTarget = normalizeTargetRel(loaded.paths.root, target);
  const declaredNorms = new Set(
    (loaded.compass.sealedEval || []).map((raw) => {
      try {
        return normalizeTargetRel(loaded.paths.root, raw);
      } catch {
        return '';
      }
    }),
  );
  const inCompassSealedEval = declaredNorms.has(normTarget);
  const priorCount = loaded.ledger.filter(
    (e) => e.kind === 'eval_unseal' && String(e.normalizedTarget || '') === normTarget,
  ).length;
  const attemptNumber = priorCount + 1;
  const status = attemptNumber === 1 ? 'CONFIRMATORY' : 'POST_HOC_EXPLORATORY';

  const entry = {
    kind: 'eval_unseal',
    recordedAt: nowIso(),
    target: String(target).trim(),
    normalizedTarget: normTarget,
    inCompassSealedEval,
    attemptNumber,
    status,
    compassLockSha256: loaded.computedHash,
    reason: String(reason || '').trim(),
  };
  appendJsonlLineSync(loaded.paths.ledgerPath, entry);
  return { ok: true, entry, inCompassSealedEval };
}

export function getSealedEvalStatus(loaded) {
  const unseals = loaded.ledger.filter((e) => e.kind === 'eval_unseal');
  const byTarget = new Map();
  for (const rawTarget of loaded.compass.sealedEval || []) {
    try {
      const norm = normalizeTargetRel(loaded.paths.root, rawTarget);
      byTarget.set(norm, { target: rawTarget, normalizedTarget: norm, unsealCount: 0, status: 'SEALED' });
    } catch {
      // Ignore malformed entry
    }
  }
  for (const u of unseals) {
    const key = String(u.normalizedTarget || '');
    if (!key) continue;
    const prev = byTarget.get(key) || {
      target: u.target || key,
      normalizedTarget: key,
      unsealCount: 0,
      status: 'SEALED',
    };
    prev.unsealCount += 1;
    prev.status = prev.unsealCount === 1 ? 'CONFIRMATORY' : 'POST_HOC_EXPLORATORY';
    prev.lastUnsealedAt = u.recordedAt;
    byTarget.set(key, prev);
  }
  return Array.from(byTarget.values());
}

/**
 * Generate a grounded, natural-prose one-paragraph revision note strictly scoped
 * to the requested hypothesis (never bleeds gains or dead-ends from another hypothesis).
 */
export function generatePivotNote(projectRoot, { hypothesisId = '', nextAction = '', nextPrediction = '' } = {}) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }
  const states = getHypothesisStates(loaded);
  const reqId = String(hypothesisId || '').trim();
  let target = null;
  if (reqId) {
    target = states.find((h) => h.id === reqId);
    if (!target) {
      throw new Error(`Unknown hypothesis id: ${reqId}`);
    }
  } else if (states.length > 0) {
    target = states[states.length - 1];
  }

  const deadEnds = loaded.ledger.filter((e) => {
    if (e.kind !== 'dead_end') return false;
    if (!target) return true;
    return String(e.hypothesisId || '').trim() === target.id;
  });
  const latestDeadEnd = deadEnds.length > 0 ? deadEnds[deadEnds.length - 1] : null;
  const latestGain = target
    ? target.latestGainAudit
    : loaded.gainsLog.length > 0
      ? loaded.gainsLog[loaded.gainsLog.length - 1]
      : null;

  const parts = [];
  if (target) {
    parts.push(
      `For ${target.id} (${target.mode}), the original observation supports "${target.observation}" (Step-1 lesion: ${target.lesionMetric}).`,
    );
    parts.push(
      `Earlier we attributed this to "${target.mechanism}", leaving competing explanations unresolved (${target.competingExplanations.join('; ')}).`,
    );
  } else {
    parts.push(
      `Under project "${loaded.compass.project}", the locked problem is "${loaded.compass.problem}" with protected core "${loaded.compass.coreMechanism}".`,
    );
  }

  if (latestDeadEnd) {
    parts.push(
      `The latest failed attempt ("${latestDeadEnd.summary}"${latestDeadEnd.whyFailed ? `; failure cause: ${latestDeadEnd.whyFailed}` : ''}) lowers our confidence in the previous causal link rather than justifying extra stacked modules.`,
    );
  } else if (latestGain && latestGain.verdict === 'UNVERIFIED_CORRELATION_ONLY') {
    parts.push(
      `Although ${latestGain.metricName} moved (${latestGain.metricBefore} -> ${latestGain.metricAfter}), the bidirectional audit returned UNVERIFIED_CORRELATION_ONLY because ${latestGain.explanation}`,
    );
  }

  if (nextAction) {
    parts.push(`The most grounded next intervention is ${nextAction}.`);
  } else if (target && target.simplestCounterfactual) {
    parts.push(`Before adding new complexity, check the simplest counterfactual: ${target.simplestCounterfactual}.`);
  }

  if (nextPrediction) {
    parts.push(`Decision rule: ${nextPrediction}`);
  } else if (target && target.differentiatingPrediction) {
    parts.push(
      `Falsifiable check: ${target.differentiatingPrediction}${target.stopRule ? ` Stop rule: ${target.stopRule}.` : ''}`,
    );
  } else {
    parts.push(`Fallback rule: ${loaded.compass.fallbackRule}.`);
  }

  return {
    ok: true,
    hypothesisId: target?.id || null,
    paragraph: parts.join(' '),
  };
}

export function saveLastCheckResult(projectRoot, checkReport) {
  const paths = getResearchPaths(projectRoot);
  if (!safeStat(paths.dir) || isSymlink(paths.dir)) return;
  const compact = {
    checkedAt: checkReport.checkedAt,
    ok: checkReport.ok,
    p0Count: checkReport.summary.p0,
    warnCount: checkReport.summary.warn,
    p0Codes: checkReport.findings
      .filter((f) => f.severity === 'P0')
      .map((f) => `${f.code}: ${f.message}`)
      .slice(0, 10),
  };
  atomicWriteJsonSync(paths.lastCheckPath, compact);
}
