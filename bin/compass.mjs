#!/usr/bin/env node
// LabCompass zero-dependency CLI (`compass` / `lab-compass`).
// Subcommands:
//   init | relock | status | hypothesis (add|revise|list) | record (dead-end|receipt|unseal)
//   verify-gain | pivot-note | audit-diff | bench-check | check | brief | demo | doctor | install

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAuditDiff } from '../core/audit-diff.mjs';
import { runBenchCheck } from '../core/bench-check.mjs';
import { generateBrief } from '../core/brief.mjs';
import {
  generatePivotNote,
  getHypothesisStates,
  getSealedEvalStatus,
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
import { runLiveDemo } from '../core/demo.mjs';
import { runDoctor } from '../core/doctor.mjs';
import { getPluginRoot, parseStrictFiniteNumber, readJsonSafeSync } from '../core/fs-utils.mjs';
import {
  installAntigravityPlugin,
  installClaudeCodeSkill,
  installCodexSkill,
} from '../core/installer.mjs';
import { runPreflightCheck } from '../core/preflight.mjs';

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'version',
  'force',
  'skip-ast',
  'no-write-cache',
  'write',
  'dry-run',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        const k = tok.slice(2, eq);
        const v = tok.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(k)) {
          if (v === 'true' || v === '1') flags[k] = true;
          else if (v === 'false' || v === '0') flags[k] = false;
          else throw new Error(`Boolean flag --${k} does not accept value: ${v}`);
        } else {
          if (!v.trim()) throw new Error(`Flag --${k} must not be empty`);
          flags[k] = v;
        }
      } else {
        const k = tok.slice(2);
        if (BOOLEAN_FLAGS.has(k)) {
          flags[k] = true;
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('--')) {
            throw new Error(`Flag --${k} requires a value`);
          }
          if (!String(next).trim()) {
            throw new Error(`Flag --${k} must not be empty`);
          }
          flags[k] = next;
          i += 1;
        }
      }
    } else if (tok === '-h') {
      flags.help = true;
    } else if (tok === '-v') {
      flags.version = true;
    } else if (/^-[A-Za-z]/.test(tok)) {
      throw new Error(`Unknown short flag: ${tok} (run \`compass --help\` for usage)`);
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

function assertAllowedFlags(flags, allowedList) {
  const allowed = new Set([...allowedList, 'json', 'help']);
  for (const k of Object.keys(flags)) {
    if (!allowed.has(k)) {
      throw new Error(`Unknown flag: --${k} (run \`compass --help\` for usage)`);
    }
  }
}

function assertExactPositionals(positionals, expectedCount, hint = 'use --root <dir>') {
  if (positionals.length > expectedCount) {
    const extra = positionals.slice(expectedCount).join(' ');
    throw new Error(`Unexpected positional argument "${extra}" (${hint})`);
  }
}

function printHelp() {
  console.log(`LabCompass (compass) — Zero-LLM Causal Rigor & Anti-Drift Guardrails for AI Research

Usage:
  node "<pluginRoot>/bin/compass.mjs" <command> [options]

Commands:
  init            Initialize .research/compass.json & append-only dead-ends ledger
                  Flags: --root --project --problem --problem-source --core --baselines
                         --phase0 --fallback --forbid --backbones --datasets --sealed-eval [--force]

  relock          Confirm intentional edits to .research/compass.json and refresh SHA-256 lock
  status          Show compass lock, active hypotheses, zombie-stacking alerts, and sealed-eval status

  hypothesis      4-slot evidence-chain ledger (observation -> mechanism+competing -> prediction -> stop rule)
    add           --observation <text> --lesion-metric <name> --mechanism <text> --competing <csv>
                  [--id H1] [--mode exploratory-probe|targeted-fix] [--lesion-baseline <num>]
                  [--lesion-direction down|up] [--prediction <falsifiable>] [--counterfactual <simplest>] [--stop <rule>]
    revise        --id <H1> --why <failed prediction> [--action lower-confidence|revise-mechanism|close|reopen]
                  [--mechanism <new>] [--prediction <new>] [--mode exploratory-probe|targeted-fix]
    list          List all registered hypotheses and consecutive failure counts

  record          Append to .research/dead-ends.jsonl
    dead-end      --summary <what failed> [--why <root cause>] [--hypothesis <H1>] [--failed-prediction <text>] [--evidence <path>]
    receipt       --summary <result> --verdict <positive|negative|mixed|blocked> [--metrics <text>] [--evidence <path>]
    unseal        --target <sealed_eval_path> [--reason <why>] (1st=CONFIRMATORY, 2nd+=POST_HOC_EXPLORATORY)

  verify-gain     Bidirectional closed-loop audit (did the Step-1 lesion actually shrink?)
                  --metric <name> --metric-before <num> --metric-after <num> [--metric-direction up|down]
                  [--hypothesis <H1>] [--lesion-metric <name>] [--lesion-before <num>] [--lesion-after <num>]
                  [--lesion-direction down|up] [--external-baseline <num>] [--simple-baseline <num>]

  pivot-note      Generate a grounded 1-paragraph revision note directly from ledger facts
                  [--root <dir>] [--hypothesis <H1>] [--next-action <text>] [--next-prediction <text>]

  audit-diff      Drop-in isolation & anti-patchwork auditor (Git diff capacity creep + AST Rules 9-12)
                  [--root <dir>] [--base <git-ref>] [--scope loss|optimizer|criterion|training|postprocess|any] [--skip-ast]

  bench-check     External benchmark & unified-config integrity auditor (.json or .csv)
                  --table <results.json|results.csv> [--json]

  check           Full $0 pre-run research preflight (compass lock + corpus overlap + license + 12-rule AST + LaTeX bijection)
                  [--root <dir>] [--pack <custom-pack.json>] [--skip-ast] [--tex <file.tex>] [--metrics <metrics.json>] [--tolerance <num>]

  brief           Generate cross-host handoff card or concise summary
                  [--root <dir>] [--mode handoff|summary] [--write]

  demo            Run <250ms zero-API-key live showcase across all 4 deterministic pillars
  doctor          Read-only runtime & host capability check [--json]
  install         Pure-copy install to host (--host antigravity|claude-code|codex [--target <dir>] [--dry-run])
`);
}

function formatCheckHuman(report) {
  const badge = report.incomplete
    ? 'INCOMPLETE (refusing PASS)'
    : report.ok
      ? 'PASS (0 P0)'
      : `BLOCK (${report.summary.p0} P0)`;
  const astTxt = report.ast.ran
    ? `${report.ast.scannedFiles} .py scanned${report.ast.truncated ? ' [TRUNCATED]' : ''}`
    : `skipped/incomplete (${report.ast.skippedReason || 'explicit'})`;
  const lines = [
    `[LabCompass Check] ${badge} | ${report.summary.warn} WARN | Root: ${report.projectRoot}`,
    `- Compass: ${report.hasCompass ? 'loaded' : 'not initialized'} | AST: ${astTxt}`,
  ];
  if (report.tex.checked) {
    lines.push(`- LaTeX Bijection: matched ${report.tex.matchedMacros} numeric macro(s)`);
  }
  if (report.evalStatuses.length > 0) {
    lines.push(
      `- Sealed Eval: ${report.evalStatuses.map((e) => `${e.target}=${e.status}(${e.unsealCount})`).join(', ')}`,
    );
  }
  if (report.findings.length > 0) {
    lines.push('');
    for (const f of report.findings) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
      lines.push(`  [${f.severity}] ${f.code}${loc ? ` (${loc})` : ''}: ${f.message}`);
    }
  }
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];

  if (flags.version) {
    const pkg = readJsonSafeSync(path.join(getPluginRoot(), 'package.json'), { version: '0.1.0' });
    console.log(pkg.version);
    return 0;
  }

  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    return 0;
  }

  const root = typeof flags.root === 'string' ? flags.root : process.cwd();
  const asJson = flags.json === true;

  if (cmd === 'init') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, [
      'root', 'project', 'problem', 'problem-source', 'core', 'baselines',
      'phase0', 'fallback', 'forbid', 'backbones', 'datasets', 'sealed-eval', 'force',
    ]);
    const res = initCompass(root, {
      project: flags.project,
      problem: flags.problem,
      problemSource: flags['problem-source'],
      coreMechanism: flags.core,
      targetBaselines: flags.baselines,
      phase0Gate: flags.phase0,
      fallbackRule: flags.fallback,
      forbiddenDetours: flags.forbid,
      backbones: flags.backbones,
      datasets: flags.datasets,
      sealedEval: flags['sealed-eval'],
      force: flags.force === true,
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`Initialized LabCompass: ${res.paths.compassPath}`);
      console.log(`SHA-256 Lock: ${res.compass.lockSha256.slice(0, 16)}`);
      console.log(`Ledger Path : ${res.paths.ledgerPath}`);
    }
    return 0;
  }

  if (cmd === 'relock') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['root']);
    const res = relockCompass(root);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Refreshed compass lock: ${res.compass.lockSha256.slice(0, 16)} (${res.paths.compassPath})`);
    return 0;
  }

  if (cmd === 'status') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['root']);
    const loaded = loadCompass(root);
    if (!loaded) throw new Error('No .research/compass.json found. Run `compass init` first.');
    const hyps = getHypothesisStates(loaded);
    const evals = getSealedEvalStatus(loaded);
    const deadEnds = loaded.ledger.filter((e) => e.kind === 'dead_end');
    const statusObj = {
      ok: loaded.lockMatches,
      project: loaded.compass.project,
      lockMatches: loaded.lockMatches,
      lockSha256: loaded.compass.lockSha256,
      deadEndsCount: deadEnds.length,
      hypotheses: hyps,
      evalStatuses: evals,
    };
    if (asJson) console.log(JSON.stringify(statusObj, null, 2));
    else {
      console.log(`[LabCompass Status] ${statusObj.project} | Lock=${statusObj.lockMatches ? 'VALID' : 'DRIFT'} | DeadEnds=${deadEnds.length} | Hypotheses=${hyps.length}`);
      for (const h of hyps) {
        console.log(`  - ${h.id} [${h.status}/${h.mode}] lesion=${h.lesionMetric} unrevisedFailures=${h.consecutiveFailuresSinceRevision} zombieAlert=${h.zombieStackingAlert}`);
      }
      for (const es of evals) {
        console.log(`  - SealedEval ${es.target}: ${es.status} (${es.unsealCount} unseal(s))`);
      }
    }
    return loaded.lockMatches ? 0 : 1;
  }

  if (cmd === 'hypothesis') {
    assertExactPositionals(positionals, 2, 'use named flags');
    const sub = positionals[1];
    if (sub === 'add') {
      assertAllowedFlags(flags, [
        'root', 'id', 'mode', 'observation', 'lesion-metric', 'lesion-baseline',
        'lesion-direction', 'mechanism', 'competing', 'prediction', 'counterfactual', 'stop',
      ]);
      const res = registerHypothesis(root, {
        id: flags.id,
        mode: flags.mode,
        observation: flags.observation,
        lesionMetric: flags['lesion-metric'],
        lesionBaseline: flags['lesion-baseline'],
        lesionDirection: flags['lesion-direction'],
        mechanism: flags.mechanism,
        competing: flags.competing,
        prediction: flags.prediction,
        simplestCounterfactual: flags.counterfactual,
        stopRule: flags.stop,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`Registered hypothesis ${res.entry.id} [${res.entry.mode}] (lesion: ${res.entry.lesionMetric})`);
        if (res.vacuousTestWarning) {
          console.log('WARN: Differentiating prediction is missing or vague; ensure competing explanations predict different outcomes before spending compute.');
        }
      }
      return 0;
    }
    if (sub === 'revise') {
      assertAllowedFlags(flags, ['root', 'id', 'action', 'why', 'mechanism', 'prediction', 'mode']);
      const res = reviseHypothesis(root, {
        id: flags.id,
        action: flags.action,
        whyRevised: flags.why,
        newMechanism: flags.mechanism,
        newPrediction: flags.prediction,
        newMode: flags.mode,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else console.log(`Revised hypothesis ${res.entry.id} [${res.entry.action}]: ${res.entry.whyRevised}`);
      return 0;
    }
    if (sub === 'list') {
      assertAllowedFlags(flags, ['root']);
      const loaded = loadCompass(root);
      if (!loaded) throw new Error('No .research/compass.json found. Run `compass init` first.');
      const hyps = getHypothesisStates(loaded);
      if (asJson) console.log(JSON.stringify({ ok: true, hypotheses: hyps }, null, 2));
      else if (hyps.length === 0) console.log('No hypotheses registered yet.');
      else {
        for (const h of hyps) {
          console.log(`${h.id} [${h.status} | ${h.mode}] lesion=${h.lesionMetric} | deadEnds=${h.deadEndsTotal} (unrevised=${h.consecutiveFailuresSinceRevision}) | zombieAlert=${h.zombieStackingAlert}`);
        }
      }
      return 0;
    }
    throw new Error(`Unknown hypothesis subcommand: ${sub || '(empty)'} (use add | revise | list)`);
  }

  if (cmd === 'record') {
    assertExactPositionals(positionals, 2, 'use named flags');
    const sub = positionals[1];
    if (sub === 'dead-end') {
      assertAllowedFlags(flags, ['root', 'summary', 'why', 'evidence', 'category', 'hypothesis', 'failed-prediction']);
      const res = recordDeadEnd(root, {
        summary: flags.summary,
        whyFailed: flags.why,
        evidencePath: flags.evidence,
        category: flags.category,
        hypothesisId: flags.hypothesis,
        failedPrediction: flags['failed-prediction'],
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`Recorded dead end: ${res.entry.summary}`);
        if (res.zombieStackingAlert) {
          console.log(`ALERT [ZOMBIE_STACKING]: ${res.entry.hypothesisId} now has ${res.consecutiveFailures} consecutive unrevised failures. Revise or close the root hypothesis before adding another module.`);
        }
      }
      return 0;
    }
    if (sub === 'receipt') {
      assertAllowedFlags(flags, ['root', 'summary', 'verdict', 'evidence', 'metrics']);
      const res = recordReceipt(root, {
        summary: flags.summary,
        verdict: flags.verdict,
        evidencePath: flags.evidence,
        metrics: flags.metrics,
      });
      console.log(asJson ? JSON.stringify(res, null, 2) : `Recorded receipt [${res.entry.verdict}]: ${res.entry.summary}`);
      return 0;
    }
    if (sub === 'unseal') {
      assertAllowedFlags(flags, ['root', 'target', 'reason']);
      if (!flags.target) throw new Error('record unseal requires --target <path>');
      const res = recordEvalUnseal(root, { target: flags.target, reason: flags.reason });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`Recorded sealed-eval unseal #${res.entry.attemptNumber} [${res.entry.status}]: ${res.entry.target}`);
        if (!res.inCompassSealedEval) {
          console.log('WARN: Target path was not declared in compass.json sealedEval.');
        }
        if (res.entry.status === 'POST_HOC_EXPLORATORY') {
          console.log('WARN: Second+ unseal permanently marks this split POST_HOC_EXPLORATORY.');
        }
      }
      return 0;
    }
    throw new Error(`Unknown record subcommand: ${sub || '(empty)'} (use dead-end | receipt | unseal)`);
  }

  if (cmd === 'verify-gain') {
    assertExactPositionals(positionals, 1, 'use named flags');
    assertAllowedFlags(flags, [
      'root', 'hypothesis', 'metric', 'metric-before', 'metric-after', 'metric-direction',
      'external-baseline', 'simple-baseline', 'lesion-metric', 'lesion-before', 'lesion-after',
      'lesion-direction', 'evidence', 'notes',
    ]);
    const res = verifyGainBidirectional(root, {
      hypothesisId: flags.hypothesis,
      metricName: flags.metric,
      metricBefore: flags['metric-before'],
      metricAfter: flags['metric-after'],
      metricDirection: flags['metric-direction'],
      externalBaseline: flags['external-baseline'],
      simpleBaseline: flags['simple-baseline'],
      lesionMetric: flags['lesion-metric'],
      lesionBefore: flags['lesion-before'],
      lesionAfter: flags['lesion-after'],
      lesionDirection: flags['lesion-direction'],
      evidencePath: flags.evidence,
      notes: flags.notes,
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`[${res.entry.verdict}] ${res.entry.explanation}`);
    return res.ok ? 0 : 1;
  }

  if (cmd === 'pivot-note') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['root', 'hypothesis', 'next-action', 'next-prediction']);
    const res = generatePivotNote(root, {
      hypothesisId: flags.hypothesis,
      nextAction: flags['next-action'],
      nextPrediction: flags['next-prediction'],
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(res.paragraph);
    return 0;
  }

  if (cmd === 'audit-diff') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['root', 'base', 'scope', 'skip-ast']);
    const report = runAuditDiff(root, {
      baseRef: flags.base,
      scope: flags.scope || 'any',
      skipAst: flags['skip-ast'] === true,
    });
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else {
      const badge = report.incomplete ? 'INCOMPLETE' : report.ok ? 'PASS' : `BLOCK (${report.summary.p0} P0)`;
      console.log(`[LabCompass Audit-Diff] ${badge} | ${report.summary.warn} WARN | scope=${report.scope} | files=${report.scannedFiles}`);
      for (const f of report.findings) {
        const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
        console.log(`  [${f.severity}] ${f.code}${loc ? ` (${loc})` : ''}: ${f.message}`);
      }
    }
    if (report.incomplete) return 2;
    return report.ok ? 0 : 1;
  }

  if (cmd === 'bench-check') {
    assertExactPositionals(positionals, 1, 'use --table <file>');
    assertAllowedFlags(flags, ['table']);
    if (!flags.table) throw new Error('bench-check requires --table <results.json|results.csv>');
    const report = runBenchCheck(flags.table);
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else {
      const badge = report.ok ? 'PASS (0 P0)' : `BLOCK (${report.summary.p0} P0)`;
      console.log(`[LabCompass Bench-Check] ${badge} | ${report.summary.warn} WARN | Tasks=${report.summary.tasks}`);
      for (const f of report.findings) {
        console.log(`  [${f.severity}] ${f.code}: ${f.message}`);
      }
      if (report.markdownTable) {
        console.log('\n' + report.markdownTable);
      }
    }
    return report.ok ? 0 : 1;
  }

  if (cmd === 'check') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['root', 'pack', 'skip-ast', 'tex', 'metrics', 'tolerance', 'no-write-cache']);
    if (flags.metrics && !flags.tex) {
      throw new Error('--metrics requires --tex <file.tex>');
    }
    let tolerance = 1e-4;
    if (flags.tolerance !== undefined) {
      tolerance = parseStrictFiniteNumber(flags.tolerance, '--tolerance');
      if (tolerance < 0) {
        throw new Error(`--tolerance must be non-negative, got: ${flags.tolerance}`);
      }
    }
    const report = runPreflightCheck(root, {
      packPath: flags.pack,
      skipAst: flags['skip-ast'] === true,
      texPath: typeof flags.tex === 'string' ? flags.tex : undefined,
      metricsPath: typeof flags.metrics === 'string' ? flags.metrics : undefined,
      tolerance,
      writeLastCheck: flags['no-write-cache'] !== true,
    });
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else console.log(formatCheckHuman(report));
    if (report.incomplete) return 2;
    return report.ok ? 0 : 1;
  }

  if (cmd === 'brief') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['root', 'mode', 'write']);
    const res = generateBrief(root, {
      mode: flags.mode || 'handoff',
      writeFile: flags.write === true,
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(res.text);
      if (res.writtenPath) console.log(`(Written to: ${res.writtenPath})`);
    }
    return 0;
  }

  if (cmd === 'demo') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, []);
    const res = runLiveDemo();
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(res.text);
    return 0;
  }

  if (cmd === 'doctor') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, []);
    const res = runDoctor();
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`LabCompass v${res.version} Doctor: ${res.ok ? 'HEALTHY' : 'NEEDS ATTENTION'}`);
      console.log(`- Node  : ${res.runtime.nodeVersion} (supported=${res.runtime.nodeSupported})`);
      console.log(`- Python: ${res.runtime.pythonExecutable || 'NOT FOUND'} (AST=${res.runtime.pythonAstReady})`);
      console.log(`- Hosts : AG=${res.hosts.antigravity.installed} | CC=${res.hosts.claudeCode.installed} | Codex=${res.hosts.codex.installed}`);
    }
    return res.ok ? 0 : 1;
  }

  if (cmd === 'install') {
    assertExactPositionals(positionals, 1);
    assertAllowedFlags(flags, ['host', 'target', 'dry-run']);
    const host = String(flags.host || 'antigravity').trim().toLowerCase();
    const opts = {
      targetDir: typeof flags.target === 'string' ? flags.target : undefined,
      dryRun: flags['dry-run'] === true,
    };
    let res;
    if (host === 'antigravity' || host === 'ag') res = installAntigravityPlugin(opts);
    else if (host === 'claude-code' || host === 'cc') res = installClaudeCodeSkill(opts);
    else if (host === 'codex') res = installCodexSkill(opts);
    else throw new Error(`Unsupported --host: ${host} (supported: antigravity | claude-code | codex)`);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(
        `${res.dryRun ? '[DRY-RUN]' : '[INSTALLED]'} host=${res.host} | files=${res.filesCount} | target=${res.targetDir}`,
      );
    }
    return 0;
  }

  throw new Error(`Unknown command: ${cmd} (run \`compass --help\` for usage)`);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync.native(path.resolve(process.argv[1]));
    const b = fs.realpathSync.native(fileURLToPath(import.meta.url));
    return a.toLowerCase() === b.toLowerCase();
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    console.error(`[compass error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}
