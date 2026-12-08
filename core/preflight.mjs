// Zero-LLM Research Preflight Engine (`compass check`):
//   1. Compass SHA-256 lock & completeness check
//   2. Sealed-eval status & POST_HOC_EXPLORATORY watermark check
//   3. Active hypothesis zombie-stacking & unverified-lesion checks
//   4. Pluggable pretraining-corpus overlap & license guard (public pack + .research/packs/*.json + --pack)
//   5. 12-rule Python AST research & causal-minimalism linter (fail-closed on errors, warns on truncation)
//   6. Optional JSON <-> LaTeX macro numerical bijection audit (with camelCase collision detection)

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  getHypothesisStates,
  getSealedEvalStatus,
  loadCompass,
  saveLastCheckResult,
} from './compass.mjs';
import {
  assertSafeLocalPath,
  getPluginRoot,
  isSymlink,
  nowIso,
  parseStrictFiniteNumber,
  readJsonSafeSync,
  safeStat,
} from './fs-utils.mjs';

function mergePackInto(target, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return;
  if (extra.backbones && typeof extra.backbones === 'object' && !Array.isArray(extra.backbones)) {
    Object.assign(target.backbones, extra.backbones);
  }
  if (extra.datasetAliases && typeof extra.datasetAliases === 'object' && !Array.isArray(extra.datasetAliases)) {
    for (const [canon, aliasList] of Object.entries(extra.datasetAliases)) {
      const existing = Array.isArray(target.datasetAliases[canon]) ? target.datasetAliases[canon] : [];
      const incoming = Array.isArray(aliasList) ? aliasList : [];
      target.datasetAliases[canon] = Array.from(new Set([...existing, ...incoming]));
    }
  }
}

function loadJsonPackDir(dirPath, target) {
  const st = safeStat(dirPath);
  if (!st || !st.isDirectory() || isSymlink(dirPath)) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return;
  }
  for (const name of entries) {
    const full = path.join(dirPath, name);
    const parsed = readJsonSafeSync(full, null);
    mergePackInto(target, parsed);
  }
}

export function loadRegistry(projectRoot, customPackPath = '') {
  const pluginRoot = getPluginRoot();
  const base = readJsonSafeSync(path.join(pluginRoot, 'data', 'public-packs.json'), {
    backbones: {},
    datasetAliases: {},
  });
  const merged = {
    backbones: { ...(base.backbones || {}) },
    datasetAliases: {},
  };
  mergePackInto(merged, { datasetAliases: base.datasetAliases || {} });

  loadJsonPackDir(path.join(pluginRoot, '.local-data', 'packs'), merged);
  loadJsonPackDir(path.join(projectRoot, '.research', 'packs'), merged);
  mergePackInto(merged, readJsonSafeSync(path.join(projectRoot, '.research', 'overlaps-extra.json'), null));

  if (customPackPath) {
    const absPack = assertSafeLocalPath(customPackPath, '--pack');
    if (isSymlink(absPack)) {
      throw new Error(`Refusing symlink pack file: ${absPack}`);
    }
    const parsed = readJsonSafeSync(absPack, null);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON pack file: ${absPack}`);
    }
    mergePackInto(merged, parsed);
  }

  return merged;
}

function normalizeToken(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, '');
}

function canonicalizeDataset(rawName, datasetAliases) {
  const norm = normalizeToken(rawName);
  for (const [canon, list] of Object.entries(datasetAliases || {})) {
    if (normalizeToken(canon) === norm) return canon;
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      if (normalizeToken(a) === norm) return canon;
    }
  }
  return norm;
}

function resolveBackboneEntry(rawBackbone, backbones) {
  const norm = normalizeToken(rawBackbone);
  for (const [id, entry] of Object.entries(backbones || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (normalizeToken(id) === norm) return { id, entry };
    if (!Array.isArray(entry.aliases)) continue;
    for (const a of entry.aliases) {
      if (normalizeToken(a) === norm) return { id, entry };
    }
  }
  return null;
}

/**
 * Resolve a usable Python 3 interpreter across Linux, macOS, and Windows
 * (avoiding Windows Store stub shims).
 */
export function resolvePythonExecutable(env = process.env) {
  const explicit = env.COMPASS_PYTHON;
  const candidates = [];
  if (explicit !== undefined && String(explicit).trim()) {
    candidates.push(String(explicit).trim());
  } else {
    if (process.platform === 'win32') {
      candidates.push('C:\\ProgramData\\anaconda3\\python.exe');
      candidates.push('C:\\Python313\\python.exe');
      candidates.push('C:\\Python312\\python.exe');
    }
    candidates.push('python3', 'python');
  }

  for (const cand of candidates) {
    if (path.isAbsolute(cand)) {
      const st = safeStat(cand);
      if (!st || !st.isFile()) continue;
    }
    const probe = spawnSync(cand, ['-c', 'import ast, json; print("OK")'], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (probe.status === 0 && String(probe.stdout || '').trim() === 'OK') {
      return cand;
    }
  }
  return null;
}

export function stripTexComment(line) {
  let backslashes = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '%' && backslashes % 2 === 0) {
      return line.slice(0, i);
    }
    backslashes = 0;
  }
  return line;
}

function toCamelSegments(parts) {
  return parts
    .map((p, idx) => (idx === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1)))
    .join('');
}

export function auditTexAgainstMetrics({ texPath, metricsPath, tolerance = 1e-4 }) {
  const findings = [];
  const tol = parseStrictFiniteNumber(tolerance, '--tolerance');
  if (tol < 0) {
    throw new Error(`--tolerance must be non-negative, got: ${tolerance}`);
  }
  if (!texPath) return { checked: false, findings, matchedMacros: 0 };

  const absTex = assertSafeLocalPath(texPath, '--tex');
  if (isSymlink(absTex)) {
    findings.push({
      severity: 'P0',
      code: 'P0_TEX_SYMLINK',
      file: absTex,
      line: 1,
      message: 'Refusing symlink .tex file.',
    });
    return { checked: false, findings, matchedMacros: 0 };
  }
  const texSt = safeStat(absTex);
  if (!texSt || !texSt.isFile()) {
    findings.push({
      severity: 'P0',
      code: 'P0_TEX_MISSING',
      file: absTex,
      line: 1,
      message: `Specified .tex file not found: ${absTex}`,
    });
    return { checked: false, findings, matchedMacros: 0 };
  }

  const texRaw = fs.readFileSync(absTex, 'utf8').replace(/^\uFEFF/, '');
  const strippedLines = texRaw.split(/\r?\n/).map(stripTexComment);
  const strippedText = strippedLines.join('\n');

  const placeholderRe = /\b(?:resultpending|TODO|TBD|FIXME|XXX_PLACEHOLDER)\b/i;
  strippedLines.forEach((line, idx) => {
    const m = line.match(placeholderRe);
    if (m) {
      findings.push({
        severity: 'P0',
        code: 'P0_TEX_PLACEHOLDER',
        file: absTex,
        line: idx + 1,
        message: `Unresolved placeholder \`${m[0]}\` left in LaTeX source.`,
      });
    }
  });

  if (!metricsPath) {
    return { checked: true, findings, matchedMacros: 0 };
  }

  const absMetrics = assertSafeLocalPath(metricsPath, '--metrics');
  const metricsObj = readJsonSafeSync(absMetrics, null);
  if (!metricsObj || typeof metricsObj !== 'object' || Array.isArray(metricsObj)) {
    findings.push({
      severity: 'P0',
      code: 'P0_METRICS_INVALID',
      file: absMetrics,
      line: 1,
      message: 'Unable to parse --metrics JSON file (must be a JSON object).',
    });
    return { checked: false, findings, matchedMacros: 0 };
  }

  const exactEntries = new Map();
  const leafEntries = new Map();

  const pushUnique = (map, key, rec) => {
    if (!map.has(key)) map.set(key, []);
    const arr = map.get(key);
    if (!arr.some((x) => x.path === rec.path)) arr.push(rec);
  };

  const addNumeric = (pathParts, val, isPercent) => {
    const dotted = pathParts.join('.');
    const camel = toCamelSegments(pathParts);
    const leaf = pathParts[pathParts.length - 1];
    const rec = { path: dotted, value: val, isPercent };
    pushUnique(exactEntries, dotted, rec);
    pushUnique(exactEntries, camel, rec);
    pushUnique(leafEntries, leaf, rec);
  };

  const walk = (obj, parts = []) => {
    for (const [k, v] of Object.entries(obj)) {
      const nextParts = [...parts, k];
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, nextParts);
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        addNumeric(nextParts, v, false);
      } else if (typeof v === 'string') {
        const trimmed = v.trim();
        const mNum = trimmed.match(/^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(%)?$/);
        if (mNum) {
          const num = Number(mNum[1]);
          if (Number.isFinite(num)) addNumeric(nextParts, num, Boolean(mNum[2]));
        }
      }
    }
  };
  walk(metricsObj);

  const macroRe =
    /\\(?:re)?(?:new|provide)command\*?\s*(?:\{\\([A-Za-z][A-Za-z0-9_]*)\}|\\([A-Za-z][A-Za-z0-9_]*))\s*\{([^{}]+)\}/g;
  let matchedMacros = 0;
  let m;
  while ((m = macroRe.exec(strippedText)) !== null) {
    const macroName = m[1] || m[2];
    const rawVal = m[3].trim();
    const numMatch = rawVal.match(/^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:\s*(\\%|%))?$/);
    if (!numMatch) continue;
    const texNum = Number(numMatch[1]);
    const texIsPercent = Boolean(numMatch[2]);
    const lineNo = strippedText.slice(0, m.index).split('\n').length;

    const candidates = exactEntries.get(macroName) || leafEntries.get(macroName) || [];
    let resolved = null;
    if (candidates.length === 1) {
      resolved = candidates[0];
    } else if (candidates.length > 1) {
      const distinctVals = new Set(candidates.map((x) => `${x.value}|${x.isPercent}`));
      if (distinctVals.size === 1) {
        resolved = candidates[0];
      } else {
        findings.push({
          severity: 'WARN',
          code: 'WARN_METRICS_AMBIGUOUS_KEY',
          file: absTex,
          line: lineNo,
          message: `Ambiguous metrics key \`${macroName}\` matches distinct JSON values (${candidates.map((x) => `${x.path}=${x.value}`).join(', ')}); disambiguate the JSON key or macro name.`,
        });
        continue;
      }
    }

    if (!resolved) {
      findings.push({
        severity: 'WARN',
        code: 'WARN_MACRO_UNMAPPED',
        file: absTex,
        line: lineNo,
        message: `LaTeX numeric macro \`\\${macroName}\` (=${rawVal}) has no matching key in \`${path.basename(absMetrics)}\`.`,
      });
      continue;
    }

    matchedMacros += 1;
    const diff = Math.abs(texNum - resolved.value);
    if (diff > tol) {
      findings.push({
        severity: 'P0',
        code: 'P0_MACRO_DRIFT',
        file: absTex,
        line: lineNo,
        message: `Numerical drift: LaTeX macro \`\\${macroName}\` states ${texNum}, while JSON \`${resolved.path}\` records ${resolved.value} (delta ${diff.toFixed(6)} > tolerance ${tol}).`,
      });
    } else if (resolved.isPercent && !texIsPercent) {
      findings.push({
        severity: 'WARN',
        code: 'WARN_MACRO_UNIT_MISMATCH',
        file: absTex,
        line: lineNo,
        message: `Unit mismatch: JSON \`${resolved.path}\` includes \`%\`, while LaTeX macro \`\\${macroName}\` (=${rawVal}) omits \`\\%\`.`,
      });
    }
  }

  return { checked: true, findings, matchedMacros };
}

export function runPreflightCheck(projectRoot, options = {}) {
  const checkedAt = nowIso();
  const findings = [];
  const absRoot = assertSafeLocalPath(projectRoot, 'projectRoot');
  const loaded = loadCompass(absRoot);
  const registry = loadRegistry(absRoot, options.packPath || '');

  const activeLicenseRules = [];
  let evalStatuses = [];
  let hypothesisStates = [];
  let incomplete = false;

  if (!loaded) {
    findings.push({
      severity: 'WARN',
      code: 'WARN_NO_COMPASS',
      file: '.research/compass.json',
      line: 0,
      message: 'No `.research/compass.json` found. Run `compass init` to lock problem provenance, protected core mechanism, and guardrails.',
    });
  } else {
    const c = loaded.compass;
    if (!loaded.lockMatches) {
      findings.push({
        severity: 'P0',
        code: 'P0_COMPASS_DRIFT',
        file: '.research/compass.json',
        line: 0,
        message: '`.research/compass.json` was modified without refreshing its SHA-256 lock. Run `compass relock` if intentional, or revert unauthorized drift.',
      });
    }

    for (const [key, label] of [
      ['problem', 'grounded problem'],
      ['coreMechanism', 'protected core mechanism'],
      ['phase0Gate', 'Phase-0 falsification gate'],
    ]) {
      const val = String(c[key] || '').trim();
      if (!val || val.startsWith('(TBD')) {
        findings.push({
          severity: 'WARN',
          code: 'WARN_COMPASS_INCOMPLETE',
          file: '.research/compass.json',
          line: 0,
          message: `Compass field \`${key}\` (${label}) is still unset.`,
        });
      }
    }

    evalStatuses = getSealedEvalStatus(loaded);
    for (const es of evalStatuses) {
      if (es.status === 'POST_HOC_EXPLORATORY') {
        findings.push({
          severity: 'WARN',
          code: 'WARN_EVAL_POST_HOC',
          file: '.research/dead-ends.jsonl',
          line: 0,
          message: `Held-out split \`${es.target}\` was unsealed ${es.unsealCount} times and is permanently marked [POST_HOC_EXPLORATORY]. Do not report as single-shot confirmatory evaluation.`,
        });
      }
    }

    hypothesisStates = getHypothesisStates(loaded);
    for (const h of hypothesisStates) {
      if (h.zombieStackingAlert) {
        findings.push({
          severity: 'WARN',
          code: 'WARN_ZOMBIE_STACKING',
          file: '.research/hypotheses.jsonl',
          line: 0,
          message: `Hypothesis ${h.id} has ${h.consecutiveFailuresSinceRevision} consecutive dead-ends without a hypothesis revision. Lower confidence, revise root cause, or close this line instead of stacking another module.`,
        });
      }
      if (h.latestGainAudit && h.latestGainAudit.verdict === 'UNVERIFIED_CORRELATION_ONLY') {
        findings.push({
          severity: 'WARN',
          code: 'WARN_LESION_UNVERIFIED',
          file: '.research/gains.jsonl',
          line: 0,
          message: `Hypothesis ${h.id} latest gain is UNVERIFIED_CORRELATION_ONLY: verify whether Step-1 lesion "${h.lesionMetric}" actually decreased before claiming causal validation.`,
        });
      }
    }

    const canonDatasets = (c.datasets || []).map((d) => ({
      raw: d,
      canon: canonicalizeDataset(d, registry.datasetAliases),
    }));

    for (const rawBb of c.backbones || []) {
      const resolved = resolveBackboneEntry(rawBb, registry.backbones);
      if (!resolved) continue;
      const { id, entry } = resolved;
      const pretrainSet = new Set(
        (entry.pretrainDatasets || []).map((d) => canonicalizeDataset(d, registry.datasetAliases)),
      );

      for (const ds of canonDatasets) {
        if (pretrainSet.has(ds.canon)) {
          findings.push({
            severity: 'P0',
            code: 'P0_PRETRAIN_OVERLAP',
            file: '.research/compass.json',
            line: 0,
            message: `Pretraining overlap alert: backbone \`${rawBb}\` (${entry.displayName}) overlaps with evaluation dataset \`${ds.raw}\`. Source: ${entry.overlapSource}`,
          });
        }
      }

      if (entry.license && Array.isArray(entry.license.forbiddenPatterns)) {
        activeLicenseRules.push({
          backbone: rawBb,
          licenseName: entry.license.name || id,
          reason: entry.license.reason || 'Matched backbone license restriction',
          forbiddenPatterns: entry.license.forbiddenPatterns,
        });
      }
    }
  }

  // 12-rule Python AST static scan
  let astSummary = { ran: false, scannedFiles: 0, truncated: false, skippedReason: '' };
  if (options.skipAst !== true) {
    const pyExe = resolvePythonExecutable(options.env || process.env);
    if (!pyExe) {
      incomplete = true;
      astSummary.skippedReason = 'No usable Python 3 interpreter found';
      findings.push({
        severity: 'P0',
        code: 'P0_AST_INCOMPLETE',
        file: '',
        line: 0,
        message: 'No usable Python 3 interpreter found; AST preflight did not complete (refusing PASS; set COMPASS_PYTHON or pass --skip-ast).',
      });
    } else {
      const linterPath = path.join(getPluginRoot(), 'scripts', 'ast_research_lint.py');
      const stillSealed = evalStatuses.filter((e) => e.unsealCount === 0).map((e) => e.target);
      const stdinConfig = JSON.stringify({
        sealedEval: stillSealed,
        licenseRules: activeLicenseRules,
      });
      const proc = spawnSync(pyExe, [linterPath, absRoot, '--stdin-config', '--mode', options.astMode || 'all'], {
        shell: false,
        windowsHide: true,
        input: stdinConfig,
        encoding: 'utf8',
        timeout: 20000,
        env: {
          ...(options.env || process.env),
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          PYTHONDONTWRITEBYTECODE: '1',
        },
      });
      if (proc.status !== 0) {
        incomplete = true;
        astSummary.skippedReason = `AST scanner exited ${proc.status}: ${String(proc.stderr || proc.error?.message || '').trim().slice(0, 200)}`;
        findings.push({
          severity: 'P0',
          code: 'P0_AST_INCOMPLETE',
          file: '',
          line: 0,
          message: `AST preflight did not complete (refusing PASS): ${astSummary.skippedReason}`,
        });
      } else {
        try {
          const parsed = JSON.parse(String(proc.stdout || '{}'));
          if (parsed.ok !== true) throw new Error(parsed.error || 'AST scanner returned ok=false');
          astSummary = {
            ran: true,
            scannedFiles: parsed.scannedFiles || 0,
            truncated: Boolean(parsed.truncated),
            skippedReason: '',
          };
          for (const f of parsed.findings || []) findings.push(f);
          if (parsed.truncated) {
            findings.push({
              severity: 'WARN',
              code: 'WARN_AST_TRUNCATED',
              file: '',
              line: 0,
              message: `AST scan reached the file cap (${astSummary.scannedFiles} .py files scanned); remaining Python files were not checked.`,
            });
          }
          if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
            incomplete = true;
            findings.push({
              severity: 'P0',
              code: 'P0_AST_INCOMPLETE',
              file: '',
              line: 0,
              message: `AST scanner failed to read ${parsed.errors.length} Python file(s): ${parsed.errors.slice(0, 3).join('; ')}`,
            });
          }
        } catch (err) {
          incomplete = true;
          findings.push({
            severity: 'P0',
            code: 'P0_AST_INCOMPLETE',
            file: '',
            line: 0,
            message: `Failed to parse AST scanner output (refusing PASS): ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
  }

  let texSummary = { checked: false, matchedMacros: 0 };
  if (options.texPath) {
    const texRes = auditTexAgainstMetrics({
      texPath: options.texPath,
      metricsPath: options.metricsPath,
      tolerance: options.tolerance ?? 1e-4,
    });
    texSummary = { checked: texRes.checked, matchedMacros: texRes.matchedMacros };
    findings.push(...texRes.findings);
  }

  const p0 = findings.filter((f) => f.severity === 'P0').length;
  const warn = findings.filter((f) => f.severity === 'WARN').length;
  const ok = p0 === 0 && !incomplete;

  const report = {
    ok,
    incomplete,
    checkedAt,
    projectRoot: absRoot,
    hasCompass: Boolean(loaded),
    evalStatuses,
    hypothesesCount: hypothesisStates.length,
    zombieAlerts: hypothesisStates.filter((h) => h.zombieStackingAlert).map((h) => h.id),
    ast: astSummary,
    tex: texSummary,
    summary: { p0, warn, total: findings.length },
    findings,
  };

  if (loaded && options.writeLastCheck !== false) {
    saveLastCheckResult(absRoot, report);
  }

  return report;
}
