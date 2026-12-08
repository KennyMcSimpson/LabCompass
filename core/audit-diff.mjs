// Zero-LLM Drop-in Isolation & Anti-Patchwork Diff/Static Auditor.
// Catches:
//   1. P0_DROPIN_CAPACITY_CREEP: Claimed scope is loss/optimizer/criterion/training/postprocess,
//      yet the git diff or newly added untracked .py files introduce learnable layers/parameters.
//   2. WARN_PATCHWORK_DIFF_CREEP: Single diff introduces >= 3 distinct auxiliary loss/gate/teacher symbols.
//   3. Static AST causal/minimalism rules via scripts/ast_research_lint.py --mode audit:
//      WARN_HARDCODED_INSTANCE, WARN_MAGIC_CONSTANT, WARN_PATCHWORK_LOSS, WARN_DIAGNOSTIC_IN_EVAL.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertSafeLocalPath,
  getPluginRoot,
  isSymlink,
  safeStat,
} from './fs-utils.mjs';
import { resolvePythonExecutable } from './preflight.mjs';

const VALID_SCOPES = new Set(['loss', 'optimizer', 'criterion', 'training', 'postprocess', 'any']);

const CAPACITY_PATTERNS = [
  { label: 'nn.Linear', re: /\b(?:nn\.)?(?:Lazy)?Linear\s*\(/ },
  { label: 'nn.Bilinear', re: /\b(?:nn\.)?Bilinear\s*\(/ },
  { label: 'nn.Conv*', re: /\b(?:nn\.)?(?:Lazy)?Conv(?:Transpose)?[123]d\s*\(/ },
  { label: 'nn.Embedding*', re: /\b(?:nn\.)?Embedding(?:Bag)?\s*\(/ },
  { label: 'nn.MultiheadAttention', re: /\b(?:nn\.)?MultiheadAttention\s*\(/ },
  { label: 'nn.Transformer*', re: /\b(?:nn\.)?Transformer(?:Encoder|Decoder)?(?:Layer)?\s*\(/ },
  { label: 'nn.LSTM/GRU/RNN', re: /\b(?:nn\.)?(?:LSTM|GRU|RNN)\s*\(/ },
  { label: 'nn.Parameter*', re: /\b(?:nn\.)?Parameter(?:List|Dict)?\s*\(/ },
  { label: 'register_parameter', re: /\bregister_parameter\s*\(/ },
  { label: 'nn.*Norm', re: /\b(?:nn\.)?(?:BatchNorm[123]d|LayerNorm|GroupNorm|RMSNorm|InstanceNorm[123]d)\s*\(/ },
  { label: 'trainable tensor', re: /\b(?:torch\.)?(?:randn|rand|zeros|ones|empty|full|tensor)\s*\(.*?\brequires_grad\s*=\s*True\b/ },
  { label: 'LoRA/Adapter layer', re: /\b(?:LoraLayer|AdapterLayer|LinearLoRA)\s*\(/i },
];

const AUX_PATCH_RE =
  /\b(?:aux_loss|teacher_loss|distill_loss|gate_loss|reg_loss|consistency_loss|align_loss|contrastive_loss)\b/gi;

function isSafeGitRef(ref) {
  if (typeof ref !== 'string' || !ref.trim()) return false;
  if (ref.startsWith('-')) return false;
  if (/[\x00-\x1f\x7f\s;|&$`"'<>]/.test(ref)) return false;
  return /^[A-Za-z0-9._/@~^:-]+$/.test(ref);
}

function isTestFilePath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);
  return (
    norm.startsWith('test/') ||
    norm.startsWith('tests/') ||
    norm.includes('/test/') ||
    norm.includes('/tests/') ||
    base.startsWith('test_') ||
    base.endsWith('_test.py')
  );
}

function hasRuleAllow(line, ruleCode) {
  const m = String(line || '').match(/#\s*compass-allow:\s*([A-Z0-9_,\s-]+)/i);
  if (!m) return false;
  const tokens = m[1]
    .split(/[\s,]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);
  return tokens.includes('ALL') || tokens.includes(ruleCode.toUpperCase());
}

/**
 * Strip inline comments and replace string literal contents with spaces so strings like
 * `msg = "Do not call nn.Linear(64, 64)"` never false-positive on code regexes.
 */
function stripStringsAndComments(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '#') break;
    if (ch === "'" || ch === '"') {
      const triple = line.slice(i, i + 3) === ch.repeat(3);
      const delim = triple ? ch.repeat(3) : ch;
      out += ' ';
      i += delim.length;
      while (i < line.length) {
        if (!triple && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line.slice(i, i + delim.length) === delim) {
          i += delim.length;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseGitDiffPath(rawTarget) {
  const trimmed = String(rawTarget || '').trim();
  if (trimmed === '/dev/null') return '';
  let unquoted = trimmed;
  if (unquoted.startsWith('"') && unquoted.endsWith('"')) {
    unquoted = unquoted
      .slice(1, -1)
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (unquoted.startsWith('b/')) return unquoted.slice(2);
  if (unquoted.startsWith('a/')) return unquoted.slice(2);
  return unquoted;
}

function inspectAddedPythonLine(relFile, lineNo, rawLine, strictNoCapacity, findings, addedAuxSymbols) {
  const code = stripStringsAndComments(rawLine).trim();
  if (!code) return;

  if (strictNoCapacity && !hasRuleAllow(rawLine, 'P0_DROPIN_CAPACITY_CREEP')) {
    for (const pat of CAPACITY_PATTERNS) {
      if (pat.re.test(code)) {
        findings.push({
          severity: 'P0',
          code: 'P0_DROPIN_CAPACITY_CREEP',
          file: relFile,
          line: lineNo,
          message: `Drop-in isolation violation under claimed scope: added learnable parameter/layer (${pat.label}). Isolate the claimed mechanism without smuggling extra structural capacity.`,
        });
        break;
      }
    }
  }

  if (!hasRuleAllow(rawLine, 'WARN_PATCHWORK_DIFF_CREEP')) {
    for (const m of code.matchAll(AUX_PATCH_RE)) {
      addedAuxSymbols.add(`${relFile}:${m[0].toLowerCase()}`);
    }
  }
}

/**
 * Parse unified git diff output (works for both -U0 and standard -U3 diffs) for Python files
 * and evaluate Drop-in Isolation & Patchwork creep.
 */
export function analyzePythonDiffText(diffText, scope = 'any', extraAddedFiles = []) {
  const findings = [];
  const normScope = String(scope || 'any').trim().toLowerCase();
  if (!VALID_SCOPES.has(normScope)) {
    throw new Error(`--scope must be one of ${Array.from(VALID_SCOPES).join(' | ')}, got: ${scope}`);
  }
  const strictNoCapacity = normScope !== 'any';

  let currentFile = '';
  let currentLine = 0;
  let inHunk = false;
  const addedAuxSymbols = new Set();

  for (const rawLine of String(diffText || '').split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      currentFile = '';
      currentLine = 0;
      inHunk = false;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      currentFile = parseGitDiffPath(rawLine.slice(4));
      currentLine = 0;
      inHunk = false;
      continue;
    }
    const hunk = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      currentLine = Number(hunk[1]) - 1;
      inHunk = true;
      continue;
    }
    if (!inHunk || !currentFile || !currentFile.endsWith('.py') || isTestFilePath(currentFile)) {
      continue;
    }
    if (rawLine.startsWith(' ')) {
      currentLine += 1;
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      currentLine += 1;
      inspectAddedPythonLine(currentFile, currentLine, rawLine.slice(1), strictNoCapacity, findings, addedAuxSymbols);
    }
  }

  for (const extra of extraAddedFiles) {
    if (!extra || !extra.relFile || !extra.relFile.endsWith('.py') || isTestFilePath(extra.relFile)) continue;
    const lines = String(extra.content || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      inspectAddedPythonLine(extra.relFile, i + 1, lines[i], strictNoCapacity, findings, addedAuxSymbols);
    }
  }

  if (addedAuxSymbols.size >= 3) {
    findings.push({
      severity: 'WARN',
      code: 'WARN_PATCHWORK_DIFF_CREEP',
      file: currentFile || extraAddedFiles[0]?.relFile || '',
      line: 0,
      message: `Single diff introduces ${addedAuxSymbols.size} auxiliary loss/teacher/gate symbols (${Array.from(addedAuxSymbols).slice(0, 5).join(', ')}). Enforce one-mechanism-per-failure-mode and replacement selection.`,
    });
  }

  // Enrich capacity-creep messages with exact scope
  for (const f of findings) {
    if (f.code === 'P0_DROPIN_CAPACITY_CREEP') {
      f.message = f.message.replace('under claimed scope:', `under claimed scope "${normScope}":`);
    }
  }

  return findings;
}

export function runAuditDiff(projectRoot, options = {}) {
  const absRoot = assertSafeLocalPath(projectRoot, 'projectRoot');
  const scope = String(options.scope || 'any').trim().toLowerCase();
  if (!VALID_SCOPES.has(scope)) {
    throw new Error(`--scope must be one of ${Array.from(VALID_SCOPES).join(' | ')}, got: ${scope}`);
  }

  const findings = [];
  let diffChecked = false;
  let astChecked = false;
  let scannedFiles = 0;
  let incomplete = false;

  // 1. Optional Git diff Drop-in Isolation check (explicit prefixes + untracked .py files)
  if (options.baseRef) {
    if (!isSafeGitRef(options.baseRef)) {
      throw new Error(`Unsafe --base git ref rejected: ${options.baseRef}`);
    }
    const diffProc = spawnSync(
      'git',
      [
        '-C',
        absRoot,
        'diff',
        '--unified=0',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--no-ext-diff',
        '--no-textconv',
        options.baseRef,
        '--',
        '*.py',
      ],
      {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    if (diffProc.status !== 0) {
      throw new Error(
        `git diff against "${options.baseRef}" failed: ${String(diffProc.stderr || diffProc.error?.message || '').trim()}`,
      );
    }

    // Also inspect newly created untracked .py files so smuggling capacity into a new module cannot bypass diff audit
    const untrackedFiles = [];
    const untrackedProc = spawnSync(
      'git',
      ['-C', absRoot, 'ls-files', '--others', '--exclude-standard', '-z', '--', '*.py'],
      {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    if (untrackedProc.status === 0 && untrackedProc.stdout) {
      const relList = untrackedProc.stdout.split('\0').filter(Boolean);
      for (const rel of relList.slice(0, 100)) {
        const full = path.join(absRoot, rel);
        if (isSymlink(full)) continue;
        const st = safeStat(full);
        if (!st || !st.isFile() || st.size > 1024 * 1024) continue;
        try {
          untrackedFiles.push({
            relFile: rel.replace(/\\/g, '/'),
            content: fs.readFileSync(full, 'utf8'),
          });
        } catch {
          // ignore unreadable file
        }
      }
    }

    diffChecked = true;
    findings.push(...analyzePythonDiffText(diffProc.stdout, scope, untrackedFiles));
  }

  // 2. Static AST minimalism & causal hygiene audit (Rules 9-12)
  if (options.skipAst !== true) {
    const pyExe = resolvePythonExecutable(options.env || process.env);
    if (!pyExe) {
      incomplete = true;
      findings.push({
        severity: 'P0',
        code: 'P0_AST_INCOMPLETE',
        file: '',
        line: 0,
        message: 'No usable Python 3 interpreter found; audit-diff AST scan did not complete.',
      });
    } else {
      const linterPath = path.join(getPluginRoot(), 'scripts', 'ast_research_lint.py');
      const proc = spawnSync(pyExe, [linterPath, absRoot, '--mode', 'audit'], {
        shell: false,
        windowsHide: true,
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
        findings.push({
          severity: 'P0',
          code: 'P0_AST_INCOMPLETE',
          file: '',
          line: 0,
          message: `AST audit exited with code ${proc.status}: ${String(proc.stderr || proc.error?.message || '').trim().slice(0, 200)}`,
        });
      } else {
        try {
          const parsed = JSON.parse(String(proc.stdout || '{}'));
          if (parsed.ok !== true) {
            throw new Error(parsed.error || 'AST audit returned ok=false');
          }
          astChecked = true;
          scannedFiles = parsed.scannedFiles || 0;
          findings.push(...(parsed.findings || []));
          if (parsed.truncated) {
            findings.push({
              severity: 'WARN',
              code: 'WARN_AST_TRUNCATED',
              file: '',
              line: 0,
              message: `AST audit stopped at file limit (${scannedFiles} .py files scanned); some files were not scanned.`,
            });
          }
          if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
            incomplete = true;
            findings.push({
              severity: 'P0',
              code: 'P0_AST_INCOMPLETE',
              file: '',
              line: 0,
              message: `AST audit failed to read ${parsed.errors.length} file(s): ${parsed.errors.slice(0, 3).join('; ')}`,
            });
          }
        } catch (err) {
          incomplete = true;
          findings.push({
            severity: 'P0',
            code: 'P0_AST_INCOMPLETE',
            file: '',
            line: 0,
            message: `Failed to parse AST audit output (refusing PASS): ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
  }

  const p0 = findings.filter((f) => f.severity === 'P0').length;
  const warn = findings.filter((f) => f.severity === 'WARN').length;

  return {
    ok: p0 === 0 && !incomplete,
    incomplete,
    projectRoot: absRoot,
    scope,
    baseRef: options.baseRef || null,
    diffChecked,
    astChecked,
    scannedFiles,
    summary: { p0, warn, total: findings.length },
    findings,
  };
}
