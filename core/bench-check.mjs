// Zero-LLM External Benchmark & Unified-Config Integrity Auditor.
// Enforces:
//   1. Unified configuration across subtasks (no per-task variant cherry-picking)
//   2. Presence of `ours` and per-task authoritative external baselines
//   3. No duplicate `ours` or duplicate (task, method, config) rows hiding bad runs
//   4. Strong simple / counterfactual baseline presence
//   5. Compatible split, metric, and direction alignment across methods per task
//   6. Strict denominator integrity (positive ints, n_evaluated <= n_total, parity across methods)
//   7. Mandatory main-text counterexamples list + escaped Markdown opening table

import fs from 'node:fs';
import path from 'node:path';
import {
  assertSafeLocalPath,
  isSymlink,
  parseStrictFiniteNumber,
  safeStat,
} from './fs-utils.mjs';

const LOWER_IS_BETTER_RE =
  /(?:^|[^a-z0-9])(?:loss|mse|rmse|mae|mape|wer|cer|perplexity|ppl|error|err|ece|brier|nll|fid|fpr95|eer|lpips|latency|time|cost)(?:$|[^a-z0-9])/i;

/**
 * Minimal RFC-4180 CSV parser (zero dependencies, supports quoted fields and escaped quotes).
 */
export function parseCsvRecords(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== '')) rows.push(row);

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((vals) => {
    const obj = {};
    for (let j = 0; j < headers.length; j += 1) {
      obj[headers[j]] = vals[j] !== undefined ? vals[j] : '';
    }
    return obj;
  });
}

function parseStrictBool(v, label) {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  throw new Error(`Invalid boolean value for ${label}: "${v}"`);
}

function parseOptBoolFlag(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (!s) return false;
  return s === 'true' || s === '1' || s === 'yes';
}

function parseOptStrictCount(v, label) {
  if (v === null || v === undefined) return { present: false, valid: true, value: null, raw: v };
  if (typeof v === 'string' && v.trim() === '') return { present: false, valid: true, value: null, raw: v };
  if (typeof v === 'boolean') {
    return { present: true, valid: false, value: null, raw: v, reason: `${label} must be a positive integer, got boolean` };
  }
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    return {
      present: true,
      valid: false,
      value: null,
      raw: v,
      reason: `${label} must be a positive integer (>= 1), got "${v}"`,
    };
  }
  return { present: true, valid: true, value: n, raw: v };
}

function normalizeRow(raw, idx) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid benchmark row #${idx + 1}: expected an object`);
  }
  const method = String(raw.method ?? raw.model ?? raw.name ?? '').trim();
  const task = String(raw.task ?? raw.dataset ?? raw.benchmark ?? '').trim();
  const split = String(raw.split ?? 'test').trim();
  const metric = String(raw.metric ?? raw.metric_name ?? raw.metricName ?? '').trim();
  const configHash = String(raw.config_hash ?? raw.configHash ?? raw.config ?? raw.variant ?? 'default').trim();
  const rawVal = raw.value !== undefined ? raw.value : raw.score;

  if (!method || !task || !metric) {
    throw new Error(`Invalid benchmark row #${idx + 1}: requires method, task/dataset, and metric.`);
  }
  const value = parseStrictFiniteNumber(rawVal, `row #${idx + 1} value`);

  let role = String(raw.role ?? '').trim().toLowerCase();
  if (!role) {
    if (parseOptBoolFlag(raw.is_ours ?? raw.isOurs)) role = 'ours';
    else if (
      parseOptBoolFlag(raw.is_external_baseline ?? raw.isExternalBaseline ?? raw.is_external ?? raw.isExternal)
    ) {
      role = 'external';
    } else if (
      parseOptBoolFlag(raw.is_simple_baseline ?? raw.isSimpleBaseline ?? raw.is_simple ?? raw.isSimple)
    ) {
      role = 'simple';
    } else {
      role = 'internal';
    }
  }
  if (!['ours', 'external', 'simple', 'internal'].includes(role)) {
    throw new Error(`Invalid role "${role}" on row #${idx + 1} (expected ours|external|simple|internal)`);
  }

  const rawHigher = raw.higher_is_better !== undefined ? raw.higher_is_better : raw.higherIsBetter;
  let higherIsBetter;
  if (rawHigher !== undefined && rawHigher !== null && String(rawHigher).trim() !== '') {
    higherIsBetter = parseStrictBool(rawHigher, `row #${idx + 1} higher_is_better`);
  } else {
    higherIsBetter = !LOWER_IS_BETTER_RE.test(metric);
  }

  const nTotalInfo = parseOptStrictCount(
    raw.n_total !== undefined ? raw.n_total : raw.nTotal,
    `row #${idx + 1} n_total`,
  );
  const nEvalInfo = parseOptStrictCount(
    raw.n_evaluated !== undefined ? raw.n_evaluated : raw.nEvaluated,
    `row #${idx + 1} n_evaluated`,
  );

  return {
    rowIndex: idx + 1,
    method,
    role,
    configHash,
    task,
    split,
    metric,
    value,
    higherIsBetter,
    nTotal: nTotalInfo.value,
    nEvaluated: nEvalInfo.value,
    nTotalInfo,
    nEvalInfo,
  };
}

export function loadBenchmarkRows(tablePath) {
  const abs = assertSafeLocalPath(tablePath, '--table');
  if (isSymlink(abs)) {
    throw new Error(`Refusing symlink benchmark file: ${abs}`);
  }
  const st = safeStat(abs);
  if (!st || !st.isFile()) {
    throw new Error(`Benchmark file not found: ${abs}`);
  }
  const raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
  const ext = path.extname(abs).toLowerCase();
  let items;
  if (ext === '.csv') {
    items = parseCsvRecords(raw);
  } else {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) items = parsed;
    else if (parsed && Array.isArray(parsed.rows)) items = parsed.rows;
    else if (parsed && Array.isArray(parsed.results)) items = parsed.results;
    else throw new Error('JSON benchmark table must be an array or an object with .rows/.results array');
  }
  return { absPath: abs, rows: items.map((r, i) => normalizeRow(r, i)) };
}

function isBetter(a, b, higherIsBetter) {
  return higherIsBetter ? a > b : a < b;
}

function formatNum(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(4).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '.0');
}

export function formatSignedDelta(oursVal, baseVal) {
  const d = oursVal - baseVal;
  const sign = d >= 0 ? '+' : '';
  const body = Math.abs(d)
    .toFixed(4)
    .replace(/(\.\d*?[1-9])0+$/, '$1')
    .replace(/\.0+$/, '.00');
  return `${sign}${d < 0 ? '-' : ''}${body}`;
}

function escapeMdCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');
}

export function auditBenchmarkTable(rawRows, sourceLabel = '<inline>') {
  const findings = [];
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    findings.push({
      severity: 'P0',
      code: 'P0_EMPTY_BENCHMARK',
      message: 'Benchmark table contains zero rows.',
    });
    return {
      ok: false,
      source: sourceLabel,
      summary: { p0: 1, warn: 0, tasks: 0, counterexamples: 0 },
      findings,
      counterexamples: [],
      markdownTable: '',
    };
  }

  const rows = rawRows.map((r, i) => (r && r.nTotalInfo && r.nEvalInfo ? r : normalizeRow(r, i)));

  const oursRows = rows.filter((r) => r.role === 'ours');
  const externalRows = rows.filter((r) => r.role === 'external');
  const simpleRows = rows.filter((r) => r.role === 'simple');

  if (oursRows.length === 0) {
    findings.push({
      severity: 'P0',
      code: 'P0_MISSING_OURS_ROW',
      message: 'Benchmark table has zero rows with role="ours".',
    });
  }

  if (externalRows.length === 0) {
    findings.push({
      severity: 'P0',
      code: 'P0_MISSING_EXTERNAL_BASELINE',
      message:
        'Main benchmark table has zero authoritative external baselines (role=external). Do not compare solely against internal iterations.',
    });
  }

  if (simpleRows.length === 0) {
    findings.push({
      severity: 'WARN',
      code: 'WARN_MISSING_SIMPLE_BASELINE',
      message:
        'Main benchmark table has no strong simple/counterfactual baseline (role=simple). Add a minimal control to verify net gain.',
    });
  }

  const oursConfigs = new Set(oursRows.map((r) => `${r.method}::${r.configHash}`));
  if (oursConfigs.size > 1) {
    findings.push({
      severity: 'P0',
      code: 'P0_CHERRY_PICKED_VARIANT',
      message: `Main table uses ${oursConfigs.size} distinct configurations for "ours" (${Array.from(oursConfigs).join(', ')}). Public main tables must use one unified configuration across tasks.`,
    });
  }

  const byTask = new Map();
  for (const r of rows) {
    if (!byTask.has(r.task)) byTask.set(r.task, []);
    byTask.get(r.task).push(r);
  }

  const tableRows = [];
  const counterexamples = [];

  for (const [task, list] of byTask.entries()) {
    const splits = new Set(list.map((r) => r.split.toLowerCase()));
    const metrics = new Set(list.map((r) => r.metric.toLowerCase()));
    const directions = new Set(list.map((r) => String(r.higherIsBetter)));

    if (splits.size > 1) {
      findings.push({
        severity: 'P0',
        code: 'P0_INCOMPATIBLE_COMPARISON',
        message: `Task "${task}" mixes incompatible splits (${Array.from(splits).join(' vs ')}).`,
      });
    }
    if (metrics.size > 1) {
      findings.push({
        severity: 'P0',
        code: 'P0_INCOMPATIBLE_COMPARISON',
        message: `Task "${task}" mixes incompatible metrics (${Array.from(metrics).join(' vs ')}).`,
      });
    }
    if (directions.size > 1) {
      findings.push({
        severity: 'P0',
        code: 'P0_INCOMPATIBLE_COMPARISON',
        message: `Task "${task}" has conflicting higher_is_better flags across rows.`,
      });
    }

    // Check duplicate rows & per-task external baseline coverage
    const taskOurs = list.filter((r) => r.role === 'ours');
    const exts = list.filter((r) => r.role === 'external');
    const simps = list.filter((r) => r.role === 'simple');

    if (taskOurs.length > 1) {
      findings.push({
        severity: 'P0',
        code: 'P0_DUPLICATE_BENCHMARK_ROW',
        message: `Task "${task}" contains ${taskOurs.length} "ours" rows; keep a single unified configuration per task.`,
      });
    }
    const seenMethodKeys = new Set();
    for (const r of list) {
      const mkey = `${r.role}::${r.method}::${r.configHash}`;
      if (seenMethodKeys.has(mkey)) {
        findings.push({
          severity: 'P0',
          code: 'P0_DUPLICATE_BENCHMARK_ROW',
          message: `Task "${task}" contains duplicate rows for "${r.method}" (${r.configHash}).`,
        });
      }
      seenMethodKeys.add(mkey);
    }

    if (taskOurs.length > 0 && exts.length === 0 && externalRows.length > 0) {
      findings.push({
        severity: 'P0',
        code: 'P0_MISSING_EXTERNAL_BASELINE',
        message: `Task "${task}" reports "ours" without any external baseline on that task.`,
      });
    }
    if (taskOurs.length === 0 && exts.length > 0 && oursRows.length > 0) {
      findings.push({
        severity: 'WARN',
        code: 'WARN_MISSING_OURS_ON_TASK',
        message: `Task "${task}" lists external baseline(s) but omits "ours"; verify you are not selectively hiding negative tasks.`,
      });
    }

    // Strict denominator integrity checks
    const evalCounts = new Set();
    let anyHasEvalCount = false;
    let anyMissingEvalCount = false;
    for (const r of list) {
      if (r.nTotalInfo && !r.nTotalInfo.valid) {
        findings.push({
          severity: 'P0',
          code: 'P0_DENOMINATOR_DROP',
          message: `Task "${task}" method "${r.method}": ${r.nTotalInfo.reason}.`,
        });
      }
      if (r.nEvalInfo && !r.nEvalInfo.valid) {
        findings.push({
          severity: 'P0',
          code: 'P0_DENOMINATOR_DROP',
          message: `Task "${task}" method "${r.method}": ${r.nEvalInfo.reason}.`,
        });
      }
      if (r.nTotal !== null && r.nEvaluated !== null) {
        if (r.nEvaluated < r.nTotal) {
          findings.push({
            severity: 'P0',
            code: 'P0_DENOMINATOR_DROP',
            message: `Task "${task}" method "${r.method}" evaluated ${r.nEvaluated}/${r.nTotal} samples (silently dropped failed or truncated cases).`,
          });
        } else if (r.nEvaluated > r.nTotal) {
          findings.push({
            severity: 'P0',
            code: 'P0_DENOMINATOR_DROP',
            message: `Task "${task}" method "${r.method}" has n_evaluated (${r.nEvaluated}) > n_total (${r.nTotal}).`,
          });
        }
      }
      if (r.nEvaluated !== null) {
        anyHasEvalCount = true;
        evalCounts.add(r.nEvaluated);
      } else {
        anyMissingEvalCount = true;
      }
    }
    if (evalCounts.size > 1) {
      findings.push({
        severity: 'P0',
        code: 'P0_DENOMINATOR_DROP',
        message: `Task "${task}" compares methods over unequal evaluated sample counts (${Array.from(evalCounts).join(' vs ')}).`,
      });
    } else if (anyHasEvalCount && anyMissingEvalCount) {
      findings.push({
        severity: 'P0',
        code: 'P0_DENOMINATOR_DROP',
        message: `Task "${task}" reports n_evaluated for some methods while omitting it for others.`,
      });
    }

    const ours = taskOurs[0] || null;
    const higher = (ours || exts[0] || list[0]).higherIsBetter;
    const metricName = (ours || exts[0] || list[0]).metric;

    let bestExt = null;
    for (const e of exts) {
      if (!bestExt || isBetter(e.value, bestExt.value, higher)) bestExt = e;
    }
    let bestSimp = null;
    for (const s of simps) {
      if (!bestSimp || isBetter(s.value, bestSimp.value, higher)) bestSimp = s;
    }

    let deltaExt = '-';
    if (ours && bestExt) {
      deltaExt = formatSignedDelta(ours.value, bestExt.value);
      const beatsOrTiesExt = isBetter(ours.value, bestExt.value, higher) || ours.value === bestExt.value;
      if (!beatsOrTiesExt) {
        counterexamples.push({
          task,
          metric: metricName,
          oursMethod: ours.method,
          oursValue: ours.value,
          baselineMethod: bestExt.method,
          baselineValue: bestExt.value,
          baselineRole: 'external',
          delta: deltaExt,
        });
      }
    }
    if (ours && bestSimp && !isBetter(ours.value, bestSimp.value, higher) && ours.value !== bestSimp.value) {
      counterexamples.push({
        task,
        metric: metricName,
        oursMethod: ours.method,
        oursValue: ours.value,
        baselineMethod: bestSimp.method,
        baselineValue: bestSimp.value,
        baselineRole: 'simple',
        delta: formatSignedDelta(ours.value, bestSimp.value),
      });
    }

    tableRows.push({
      task,
      metric: metricName,
      bestExternalLabel: bestExt ? `${bestExt.method}: ${formatNum(bestExt.value)}` : '-',
      simpleLabel: bestSimp ? `${bestSimp.method}: ${formatNum(bestSimp.value)}` : '-',
      oursLabel: ours ? `${ours.method}: ${formatNum(ours.value)}` : '-',
      deltaExt,
    });
  }

  if (counterexamples.length > 0) {
    findings.push({
      severity: 'WARN',
      code: 'WARN_COUNTEREXAMPLE_PRESENT',
      message: `Found ${counterexamples.length} negative/counterexample slice(s) where ours trails a baseline. Keep these in the main-text explanation rather than hiding them in an appendix.`,
    });
  }

  const mdLines = [
    '| Task | Metric | Best External Baseline | Simple Baseline | Ours (Unified) | Delta vs External |',
    '|---|---|---|---|---|---|',
    ...tableRows.map(
      (r) =>
        `| ${escapeMdCell(r.task)} | ${escapeMdCell(r.metric)} | ${escapeMdCell(r.bestExternalLabel)} | ${escapeMdCell(r.simpleLabel)} | ${escapeMdCell(r.oursLabel)} | ${escapeMdCell(r.deltaExt)} |`,
    ),
  ];

  if (counterexamples.length > 0) {
    mdLines.push('', '**Counterexamples (Keep in Main Text):**');
    for (const c of counterexamples) {
      mdLines.push(
        `- \`${escapeMdCell(c.task)}\` (${escapeMdCell(c.metric)}): ${escapeMdCell(c.oursMethod)} (${formatNum(c.oursValue)}) trails ${c.baselineRole} baseline ${escapeMdCell(c.baselineMethod)} (${formatNum(c.baselineValue)}, delta ${c.delta}).`,
      );
    }
  }

  const p0 = findings.filter((f) => f.severity === 'P0').length;
  const warn = findings.filter((f) => f.severity === 'WARN').length;

  return {
    ok: p0 === 0,
    source: sourceLabel,
    summary: { p0, warn, tasks: byTask.size, counterexamples: counterexamples.length },
    findings,
    counterexamples,
    markdownTable: mdLines.join('\n'),
  };
}

export function runBenchCheck(tablePath) {
  const { absPath, rows } = loadBenchmarkRows(tablePath);
  return auditBenchmarkTable(rows, absPath);
}
