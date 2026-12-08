#!/usr/bin/env node
// LabCompass zero-noise hook dispatcher (Antigravity + Claude Code compatible, fail-open).
// Enforces 4 high-signal research guardrails:
//   1. PreToolUse: Unannounced local heavy training (opt-in via COMPASS_LOCAL_TRAIN_NOTIFIED=1)
//   2. PreToolUse (in .research/ repos): Unregistered access to sealed held-out eval paths
//   3. PreToolUse (in .research/ repos): Staging large weight files (.pt/.pth/.ckpt/.safetensors/.onnx) via git add
//   4. PreToolUse (in .research/ repos): Zombie-stacking breaker (blocks new training runs when an active
//      hypothesis has >= 2 consecutive unrevised failures; override via COMPASS_ALLOW_STACKING=1)
//   5. Stop (in .research/ repos): Advisory 0-token user_markdown reminder when unresolved P0 findings exist
//      within 6 hours (zero repeated-reply loops; opt-in strict blocking via COMPASS_STOP_MODE=block).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHypothesisStates, getSealedEvalStatus, loadCompass } from '../core/compass.mjs';
import {
  atomicWriteJsonSync,
  fileUriToPath,
  findCompassRoot,
  getPluginRoot,
  isSameOrSubpath,
  normalizeComparePath,
  readJsonSafeSync,
  readStdinJsonSync,
  realpathNearestNative,
} from '../core/fs-utils.mjs';

const STOP_STALE_MS = 6 * 60 * 60 * 1000;
const STOP_REMINDED_FILE = '.stop-reminded.json';

function safeStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function parseCliArgs(argv) {
  let host = 'antigravity';
  let event = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host' && argv[i + 1]) {
      host = argv[i + 1].toLowerCase();
      i += 1;
    } else if (argv[i] === '--event' && argv[i + 1]) {
      event = argv[i + 1].toLowerCase();
      i += 1;
    }
  }
  return { host, event };
}

export function normalizePayload(raw, cliEvent = '') {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const tc = obj.tool_call || obj.toolCall || {};
  const ti =
    (obj.tool_input && typeof obj.tool_input === 'object' && obj.tool_input) ||
    (obj.toolInput && typeof obj.toolInput === 'object' && obj.toolInput) ||
    (tc.args && typeof tc.args === 'object' && tc.args) ||
    (tc.input && typeof tc.input === 'object' && tc.input) ||
    (tc.arguments && typeof tc.arguments === 'object' && tc.arguments) ||
    {};

  const toolName = safeStr(obj.tool_name || obj.toolName || tc.name).toLowerCase();
  const commandLine =
    safeStr(ti.CommandLine) ||
    safeStr(ti.commandLine) ||
    safeStr(ti.command) ||
    safeStr(ti.cmd);
  const filePath =
    safeStr(ti.Path) ||
    safeStr(ti.path) ||
    safeStr(ti.AbsolutePath) ||
    safeStr(ti.absolute_path) ||
    safeStr(ti.file_path) ||
    safeStr(ti.filePath) ||
    safeStr(ti.TargetFile) ||
    safeStr(ti.target_file) ||
    safeStr(ti.SearchPath) ||
    safeStr(ti.DirectoryPath);

  let cwd =
    safeStr(ti.Cwd) ||
    safeStr(ti.cwd) ||
    safeStr(obj.cwd) ||
    safeStr(obj.workspace_path) ||
    safeStr(obj.workspacePath) ||
    safeStr(obj.project_dir);

  if (!cwd) {
    const wsArr = obj.workspacePaths || obj.workspace_paths || obj.workspaceUris || obj.workspace_uris;
    if (Array.isArray(wsArr) && wsArr.length > 0 && typeof wsArr[0] === 'string') {
      cwd = fileUriToPath(wsArr[0]);
    } else if (typeof (obj.workspaceUri || obj.workspace_uri) === 'string') {
      cwd = fileUriToPath(obj.workspaceUri || obj.workspace_uri);
    }
  }

  const conversationId =
    safeStr(obj.conversationId) ||
    safeStr(obj.conversation_id) ||
    safeStr(obj.session_id) ||
    safeStr(obj.sessionId);

  const continuationActive = Boolean(
    obj.stop_hook_active === true ||
      obj.stopHookActive === true ||
      obj.continuation_active === true ||
      obj.continuationActive === true,
  );

  const nestingDepth = Number(obj.nestingDepth ?? obj.nesting_depth ?? 0);
  const isSubagent = Boolean(
    obj.is_subagent === true ||
      obj.isSubagent === true ||
      safeStr(obj.hook_event_name).toLowerCase() === 'subagentstop' ||
      safeStr(obj.agent_id) ||
      safeStr(obj.parent_session_id) ||
      safeStr(obj.parentConversationId) ||
      safeStr(obj.parent_conversation_id) ||
      (Number.isFinite(nestingDepth) && nestingDepth > 0),
  );

  return {
    event: cliEvent || safeStr(obj.hook_event_name || obj.event).toLowerCase(),
    toolName,
    commandLine,
    filePath,
    cwd,
    conversationId,
    continuationActive,
    isSubagent,
  };
}

function looksLikeWindowsTrailingSlashQuote(quoteBody, afterNext) {
  const endsToken = afterNext === undefined || /[\s;&|)\r\n]/.test(afterNext);
  if (!endsToken) return false;
  const candidate = `${quoteBody}\\`;
  return (
    /^[A-Za-z]:\\/.test(candidate) ||
    /^\\\\/.test(candidate) ||
    candidate === '\\' ||
    quoteBody.includes('\\')
  );
}

/**
 * Quote-aware shell clause splitter supporting `;`, `&&`, `||`, `|`, standalone `&` (while
 * preserving `2>&1`, `>&`, `<&`, `&>`, and PowerShell leading `&`), newlines, `#` comments,
 * and Windows quoted paths with trailing backslashes (including `"D:\"` and `"\"`).
 */
export function splitShellClauses(commandLine) {
  const raw = String(commandLine || '');
  const clauses = [];
  let cur = '';
  let inQuote = '';
  let quoteBody = '';

  const flush = () => {
    let trimmed = cur.trim();
    while (trimmed.startsWith('(') && trimmed.endsWith(')') && trimmed.length >= 2) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    if (trimmed) clauses.push(trimmed);
    cur = '';
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    const prev = i > 0 ? raw[i - 1] : '';

    if (inQuote) {
      if (ch === '\\' && inQuote === '"' && next === '"') {
        if (looksLikeWindowsTrailingSlashQuote(quoteBody, raw[i + 2])) {
          cur += '\\"';
          inQuote = '';
          quoteBody = '';
          i += 1;
          continue;
        }
        cur += '\\"';
        quoteBody += '\\"';
        i += 1;
        continue;
      }
      cur += ch;
      if (ch === inQuote) {
        inQuote = '';
        quoteBody = '';
      } else {
        quoteBody += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      quoteBody = '';
      cur += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(prev))) {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      flush();
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      flush();
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      flush();
      i += 1;
      continue;
    }
    if (ch === '|') {
      flush();
      continue;
    }
    if (ch === '&') {
      // Preserve FD redirections (`2>&1`, `>&`, `<&`, `&>`) and clause-leading PowerShell `&`
      const isFdRedirect = prev === '>' || prev === '<' || next === '>';
      const isLeadingCallOp = cur.trim() === '';
      if (!isFdRedirect && !isLeadingCallOp) {
        flush();
        continue;
      }
    }
    cur += ch;
  }
  flush();
  return clauses;
}

export function tokenizeClause(clause) {
  const tokens = [];
  let cur = '';
  let inQuote = '';
  let quoteBody = '';
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i];
    if (inQuote) {
      if (ch === '\\' && inQuote === '"' && clause[i + 1] === '"') {
        if (looksLikeWindowsTrailingSlashQuote(quoteBody, clause[i + 2])) {
          cur += '\\';
          inQuote = '';
          quoteBody = '';
          i += 1;
        } else {
          cur += '"';
          quoteBody += '"';
          i += 1;
        }
      } else if (ch === inQuote) {
        inQuote = '';
        quoteBody = '';
      } else {
        cur += ch;
        quoteBody += ch;
      }
    } else if (ch === "'" || ch === '"') {
      inQuote = ch;
      quoteBody = '';
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);

  // Normalize subshell parens, brace groups, and spaceless PowerShell `&cmd`
  const cleaned = [];
  for (let tok of tokens) {
    if (tok.length > 1 && tok.startsWith('&') && !tok.startsWith('&>')) {
      cleaned.push('&');
      tok = tok.slice(1);
    }
    if ((tok.startsWith('(') || tok.startsWith('{')) && !/^[<$>]\(/.test(tok)) {
      tok = tok.replace(/^[({]+/, '');
    }
    if ((tok.endsWith(')') && !tok.includes('(')) || (tok.endsWith('}') && !tok.includes('{'))) {
      tok = tok.replace(/[)}]+$/, '');
    }
    if (tok) cleaned.push(tok);
  }
  return cleaned;
}

function parseEnvAssignmentClause(clause) {
  const tokens = tokenizeClause(clause);
  if (tokens.length === 0) return { isPureEnv: false, notified: false, allowStacking: false };
  let idx = 0;
  const head = tokens[0].toLowerCase();
  if (head === 'export' || head === 'set') {
    idx = 1;
  }
  if (idx >= tokens.length) return { isPureEnv: false, notified: false, allowStacking: false };

  let notified = false;
  let allowStacking = false;
  let allAssign = true;
  for (let i = idx; i < tokens.length; i += 1) {
    const t = tokens[i];
    const m = t.match(/^(?:\$env:)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/i);
    if (!m) {
      // PowerShell `$env:VAR = 1` with spaces around `=`
      if (
        tokens.length === 3 &&
        tokens[1] === '=' &&
        /^\$env:[A-Za-z_][A-Za-z0-9_]*$/i.test(tokens[0])
      ) {
        const k = tokens[0].slice(5).toUpperCase();
        const v = tokens[2].toLowerCase();
        if (k === 'COMPASS_LOCAL_TRAIN_NOTIFIED' && /^(?:1|true|yes)$/.test(v)) notified = true;
        if (k === 'COMPASS_ALLOW_STACKING' && /^(?:1|true|yes)$/.test(v)) allowStacking = true;
        return { isPureEnv: true, notified, allowStacking };
      }
      allAssign = false;
      break;
    }
    const key = m[1].toUpperCase();
    const val = m[2].replace(/^['"]|['"]$/g, '').toLowerCase();
    if (key === 'COMPASS_LOCAL_TRAIN_NOTIFIED' && /^(?:1|true|yes)$/.test(val)) notified = true;
    if (key === 'COMPASS_ALLOW_STACKING' && /^(?:1|true|yes)$/.test(val)) allowStacking = true;
  }
  return { isPureEnv: allAssign, notified, allowStacking };
}

/**
 * Strip transparent command wrappers (`env`, `nohup`, `time`, `nice`, `timeout`, `stdbuf`,
 * `setsid`, `ionice`, `conda/mamba/micromamba run`, PowerShell `&`, inline `VAR=val`).
 */
function stripCommandWrappers(tokens) {
  let idx = 0;
  let notifiedInline = false;
  let allowStackingInline = false;

  while (idx < tokens.length) {
    const t = tokens[idx];
    const tl = path.basename(t).toLowerCase().replace(/\.exe$/, '');

    if (t === '&') {
      idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      if (/^COMPASS_LOCAL_TRAIN_NOTIFIED=(?:1|true|yes)$/i.test(t)) notifiedInline = true;
      if (/^COMPASS_ALLOW_STACKING=(?:1|true|yes)$/i.test(t)) allowStackingInline = true;
      idx += 1;
      continue;
    }
    if (tl === 'env' || tl === 'nohup' || tl === 'time' || tl === 'setsid') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '-u' || tokens[idx] === '-C' || tokens[idx] === '-p') idx += 2;
        else idx += 1;
      }
      continue;
    }
    if (tl === 'nice' || tl === 'ionice' || tl === 'stdbuf') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (/^-(?:n|c|i|o|e)$/.test(tokens[idx])) idx += 2;
        else idx += 1;
      }
      continue;
    }
    if (tl === 'timeout') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (/^-(?:k|s)$/.test(tokens[idx])) idx += 2;
        else idx += 1;
      }
      // Skip duration argument (e.g. 10m, 3600)
      if (idx < tokens.length && /^\d/.test(tokens[idx])) idx += 1;
      continue;
    }
    if ((tl === 'conda' || tl === 'mamba' || tl === 'micromamba') && tokens[idx + 1]?.toLowerCase() === 'run') {
      idx += 2;
      while (idx < tokens.length && tokens[idx].startsWith('-')) {
        if (tokens[idx] === '-n' || tokens[idx] === '--name' || tokens[idx] === '-p' || tokens[idx] === '--prefix') {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      continue;
    }
    break;
  }

  return { rest: tokens.slice(idx), notifiedInline, allowStackingInline };
}

const NON_TRAIN_HEADS = new Set([
  'ssh', 'scp', 'sftp', 'rsync', 'sbatch', 'srun',
  'git', 'ls', 'dir', 'cat', 'type', 'head', 'tail', 'rg', 'grep',
  'select-string', 'get-content', 'get-childitem', 'echo', 'write-output',
  'pytest', 'unittest',
]);

const NON_TRAIN_SCRIPT_SUFFIX_RE =
  /(?:plot|chart|fig|figure|check|inspect|audit|verify|config|summary|report|test|lint|eval_only)\.py$/i;

function classifyClauseTraining(clause) {
  const tokens = tokenizeClause(clause);
  if (tokens.length === 0) return { isTraining: false, notifiedInline: false, allowStackingInline: false, reason: '' };

  const { rest, notifiedInline, allowStackingInline } = stripCommandWrappers(tokens);
  if (rest.length === 0) return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };

  const headBase = path.basename(rest[0]).toLowerCase();
  const restStr = rest.join(' ');

  if (NON_TRAIN_HEADS.has(headBase) || headBase === 'node' || headBase === 'node.exe') {
    return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
  }
  if (rest.some((t) => t === '--help' || t === '-h' || t === '--dry-run' || t === '--check' || t === '--fast-tests')) {
    return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
  }

  if (
    headBase === 'torchrun' ||
    headBase === 'torchrun.exe' ||
    headBase === 'deepspeed' ||
    (headBase === 'accelerate' && rest[1]?.toLowerCase() === 'launch') ||
    (headBase === 'llamafactory-cli' && rest[1]?.toLowerCase() === 'train') ||
    (headBase === 'trl' && /^(?:sft|dpo|grpo)$/i.test(rest[1] || ''))
  ) {
    return {
      isTraining: true,
      notifiedInline,
      allowStackingInline,
      reason: 'Detected local distributed/heavy training launcher (torchrun/accelerate/deepspeed)',
    };
  }

  let pyArgStart = -1;
  if (/^python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(headBase)) {
    pyArgStart = 1;
  } else if (headBase === 'uv' && rest[1]?.toLowerCase() === 'run') {
    pyArgStart = /^python/i.test(path.basename(rest[2] || '')) ? 3 : 2;
  }
  if (pyArgStart === -1 || pyArgStart >= rest.length) {
    return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
  }

  const pyArgs = rest.slice(pyArgStart);
  if (pyArgs[0] === '-m') {
    const modName = String(pyArgs[1] || '').toLowerCase();
    if (/^(?:pytest|unittest|py_compile|pip|venv)$/.test(modName)) {
      return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
    }
    if (/(?:^|\.)(?:train|finetune|pretrain|run_train|trainer)[a-z0-9_]*$/.test(modName)) {
      return {
        isTraining: true,
        notifiedInline,
        allowStackingInline,
        reason: `Detected local Python training module (-m ${pyArgs[1]})`,
      };
    }
  }
  if (pyArgs[0] === '-c') {
    const code = pyArgs[1] || '';
    if (/\b(?:Trainer\(|accelerator\.prepare|finetune\()/i.test(code)) {
      return {
        isTraining: true,
        notifiedInline,
        allowStackingInline,
        reason: 'Detected inline heavy training invocation in python -c',
      };
    }
    return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
  }

  let scriptArg = '';
  for (let i = 0; i < pyArgs.length; i += 1) {
    const a = pyArgs[i];
    if (a === '-W' || a === '-X' || a === '--check-hash-based-pycs' || a === '-m') {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    scriptArg = a;
    break;
  }
  const scriptBase = path.basename(scriptArg).toLowerCase();
  if (scriptBase === 'ast_research_lint.py') {
    return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
  }

  let epochsVal = null;
  let stepsVal = null;
  for (let i = 0; i < pyArgs.length; i += 1) {
    const a = pyArgs[i];
    const em = a.match(/^--(?:num[-_](?:train[-_])?)?epochs=(\d+)$/i);
    if (em) epochsVal = Number(em[1]);
    else if (/^--(?:num[-_](?:train[-_])?)?epochs$/i.test(a) && /^\d+$/.test(pyArgs[i + 1] || '')) {
      epochsVal = Number(pyArgs[i + 1]);
    }
    const sm = a.match(/^--max[-_]steps=(\d+)$/i);
    if (sm) stepsVal = Number(sm[1]);
    else if (/^--max[-_]steps$/i.test(a) && /^\d+$/.test(pyArgs[i + 1] || '')) {
      stepsVal = Number(pyArgs[i + 1]);
    }
  }

  if (epochsVal !== null && epochsVal >= 2) {
    return {
      isTraining: true,
      notifiedInline,
      allowStackingInline,
      reason: `Detected local Python training command with --epochs ${epochsVal}`,
    };
  }
  if (stepsVal !== null && stepsVal >= 50) {
    return {
      isTraining: true,
      notifiedInline,
      allowStackingInline,
      reason: `Detected local Python training command with --max_steps ${stepsVal}`,
    };
  }
  if (/\bsmoke\b/i.test(restStr)) {
    return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
  }
  if (
    /^(?:train|finetune|pretrain|run_train|run_finetune|run_pretrain|launch_train)[a-z0-9_.-]*\.py$/i.test(scriptBase) &&
    !NON_TRAIN_SCRIPT_SUFFIX_RE.test(scriptBase)
  ) {
    return {
      isTraining: true,
      notifiedInline,
      allowStackingInline,
      reason: `Detected local training/fine-tuning script (${scriptBase})`,
    };
  }

  return { isTraining: false, notifiedInline, allowStackingInline, reason: '' };
}

/**
 * Inspect ALL clauses in a command (no short-circuit bypass on multi-clause training).
 */
export function inspectTrainingCommand(commandLine) {
  const clauses = splitShellClauses(commandLine);
  let envNotified = false;
  let envAllowStacking = false;
  let anyTraining = false;
  let allNotified = true;
  let allAllowStacking = true;
  let unnotifiedReason = '';
  let unallowedStackingReason = '';
  let firstReason = '';

  for (const clause of clauses) {
    const envParsed = parseEnvAssignmentClause(clause);
    if (envParsed.isPureEnv) {
      if (envParsed.notified) envNotified = true;
      if (envParsed.allowStacking) envAllowStacking = true;
      continue;
    }
    const res = classifyClauseTraining(clause);
    if (res.isTraining) {
      anyTraining = true;
      if (!firstReason) firstReason = res.reason;
      const clauseNotified = envNotified || res.notifiedInline;
      const clauseAllowStack = envAllowStacking || res.allowStackingInline;
      if (!clauseNotified) {
        allNotified = false;
        if (!unnotifiedReason) unnotifiedReason = res.reason;
      }
      if (!clauseAllowStack) {
        allAllowStacking = false;
        if (!unallowedStackingReason) unallowedStackingReason = res.reason;
      }
    }
  }

  return {
    isTraining: anyTraining,
    notified: anyTraining ? allNotified : envNotified,
    allowStacking: anyTraining ? allAllowStacking : envAllowStacking,
    reason: unnotifiedReason || unallowedStackingReason || firstReason,
  };
}

export function detectUnannouncedLocalTraining(commandLine) {
  const info = inspectTrainingCommand(commandLine);
  return info.isTraining && !info.notified ? info.reason : null;
}

/**
 * Strictly allow ONLY a single clean `compass record unseal ...` (no subshell substitution,
 * no arbitrary script impersonation) so the researcher can register an unseal cleanly.
 */
function isSingleCompassUnsealInvocation(clauses, baseCwd) {
  if (clauses.length !== 1) return false;
  const raw = clauses[0];
  if (raw.includes('$(') || raw.includes('`') || raw.includes('<(') || raw.includes('>(')) return false;
  const tokens = tokenizeClause(raw);
  const { rest } = stripCommandWrappers(tokens);
  if (rest.length < 3) return false;

  const head = path.basename(rest[0]).toLowerCase();
  let subIdx = -1;
  if (head === 'compass' || head === 'lab-compass') {
    subIdx = 1;
  } else if (head === 'node' || head === 'node.exe') {
    const scriptTok = rest[1] || '';
    if (path.basename(scriptTok).toLowerCase() !== 'compass.mjs') return false;
    try {
      const resolvedScript = realpathNearestNative(
        path.isAbsolute(scriptTok) ? scriptTok : path.resolve(baseCwd || process.cwd(), scriptTok),
      );
      const expectedBin = realpathNearestNative(path.join(getPluginRoot(), 'bin', 'compass.mjs'));
      // Allow either this exact plugin's bin/compass.mjs or an installed compass.mjs inside plugins/lab-compass
      const normRes = resolvedScript.replace(/\\/g, '/').toLowerCase();
      const normExp = expectedBin.replace(/\\/g, '/').toLowerCase();
      if (normRes !== normExp && !normRes.endsWith('/lab-compass/bin/compass.mjs')) {
        return false;
      }
    } catch {
      return false;
    }
    subIdx = 2;
  } else {
    return false;
  }

  return (rest[subIdx] || '').toLowerCase() === 'record' && (rest[subIdx + 1] || '').toLowerCase() === 'unseal';
}

const DIR_SCAN_TOOLS = new Set([
  'grep_search', 'find_by_name', 'list_dir', 'grep', 'glob', 'find',
]);

const DIR_SCAN_OR_MOVE_HEADS = new Set([
  'cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'rsync', 'scp', 'tar', 'zip', '7z', '7za',
  'mv', 'move', 'move-item', 'mi', 'rg', 'grep', 'egrep', 'fgrep', 'find', 'ls', 'dir', 'tree', 'get-childitem', 'gci',
]);

export function detectUnregisteredSealedEvalAccess(compassRoot, loaded, { toolName, filePath, commandLine, cwd }) {
  const sealedList = loaded?.compass?.sealedEval || [];
  if (sealedList.length === 0) return null;

  const evalStatuses = getSealedEvalStatus(loaded);
  const sealedOnly = evalStatuses.filter((e) => e.unsealCount === 0);
  if (sealedOnly.length === 0) return null;

  const baseCwd = safeStr(cwd) || compassRoot;
  const realCompassRootNorm = normalizeComparePath(realpathNearestNative(compassRoot));
  const sealedResolved = sealedOnly.map((item) => {
    const abs = path.isAbsolute(item.target)
      ? realpathNearestNative(item.target)
      : realpathNearestNative(path.resolve(compassRoot, item.target));
    return { ...item, abs };
  });

  if (filePath) {
    try {
      const absTarget = path.isAbsolute(filePath)
        ? realpathNearestNative(filePath)
        : realpathNearestNative(path.resolve(baseCwd, filePath));
      const absTargetNorm = normalizeComparePath(absTarget);
      for (const item of sealedResolved) {
        if (isSameOrSubpath(item.abs, absTarget)) return item.target;
        // Block directory-scanning tools targeting an ancestor subdirectory containing sealedEval
        // (while still allowing root-level workspace searches at compassRoot itself)
        if (
          DIR_SCAN_TOOLS.has(toolName) &&
          absTargetNorm !== realCompassRootNorm &&
          isSameOrSubpath(absTarget, item.abs)
        ) {
          return item.target;
        }
      }
    } catch {
      const normFp = filePath.replace(/\\/g, '/').toLowerCase();
      for (const item of sealedResolved) {
        if (item.normalizedTarget && normFp.includes(item.normalizedTarget)) return item.target;
      }
    }
  }

  if (commandLine && (toolName === 'run_command' || toolName === 'bash')) {
    const clauses = splitShellClauses(commandLine);
    if (isSingleCompassUnsealInvocation(clauses, baseCwd)) return null;

    let effectiveCwd = path.resolve(baseCwd);
    const checkDirInsideSealed = (dirPath) => {
      try {
        const dirReal = realpathNearestNative(dirPath);
        for (const item of sealedResolved) {
          if (isSameOrSubpath(item.abs, dirReal)) return item.target;
        }
      } catch {
        // ignore
      }
      return null;
    };
    const initCwdHit = checkDirInsideSealed(effectiveCwd);
    if (initCwdHit) return initCwdHit;

    for (const clause of clauses) {
      const tokens = tokenizeClause(clause);
      if (tokens.length === 0) continue;
      const { rest } = stripCommandWrappers(tokens);
      const head = path.basename(rest[0] || tokens[0]).toLowerCase();

      if ((head === 'cd' || head === 'set-location' || head === 'sl' || head === 'pushd') && rest.length >= 2) {
        const dirTok = rest.slice(1).find((t) => t && !t.startsWith('-') && t !== '/d');
        if (dirTok) {
          effectiveCwd = path.resolve(effectiveCwd, dirTok);
          const cdHit = checkDirInsideSealed(effectiveCwd);
          if (cdHit) return cdHit;
          continue;
        }
      }

      const clauseSlashNorm = clause.replace(/\\/g, '/').replace(/\/\.\/+/g, '/').toLowerCase();
      for (const item of sealedResolved) {
        const relKey = item.normalizedTarget.replace(/\/+$/, '');
        if (relKey) {
          const idx = clauseSlashNorm.indexOf(relKey);
          if (idx !== -1) {
            const before = idx > 0 ? clauseSlashNorm[idx - 1] : '';
            const after = clauseSlashNorm[idx + relKey.length] || '';
            const leftBoundary = !before || /[\s"'`(/\\=<,:;]/.test(before);
            const rightBoundary = !after || /[\s"'`)/\\>,:;*?]/.test(after);
            if (leftBoundary && rightBoundary) return item.target;
          }
        }
      }

      const isDirScanOrMove = DIR_SCAN_OR_MOVE_HEADS.has(head);

      for (const tok of tokens) {
        const cleanedTok = tok.replace(/^[<>]+/, '').replace(/^['"`(]+|['"`),;]+$/g, '');
        const candidates = [cleanedTok];
        const eqIdx = cleanedTok.indexOf('=');
        if (eqIdx > 0 && eqIdx < cleanedTok.length - 1) {
          const rhs = cleanedTok.slice(eqIdx + 1).replace(/^[<>]+/, '').replace(/^['"`(]+|['"`),;]+$/g, '');
          candidates.push(rhs);
        }
        for (const m of tok.matchAll(/['"]([^'"]+)['"]/g)) {
          if (m[1]) candidates.push(m[1]);
        }
        for (const rawCand of candidates) {
          if (!rawCand || rawCand.startsWith('-')) continue;
          const hasGlob = /[*?\[]/.test(rawCand);
          const pathToResolve = hasGlob ? rawCand.replace(/[/\\]?[^/\\]*[*?\[]+.*$/, '') || '.' : rawCand;
          try {
            const absCand = path.isAbsolute(pathToResolve)
              ? realpathNearestNative(pathToResolve)
              : realpathNearestNative(path.resolve(effectiveCwd, pathToResolve));
            for (const item of sealedResolved) {
              if (isSameOrSubpath(item.abs, absCand)) return item.target;
              if (
                (hasGlob || isDirScanOrMove) &&
                isSameOrSubpath(absCand, item.abs) &&
                normalizeComparePath(absCand) !== realCompassRootNorm
              ) {
                return item.target;
              }
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return null;
}

export function detectLargeWeightGitAdd(commandLine) {
  const clauses = splitShellClauses(commandLine);
  for (const clause of clauses) {
    const tokens = tokenizeClause(clause);
    const { rest } = stripCommandWrappers(tokens);
    if (rest.length === 0) continue;
    const head = path.basename(rest[0]).toLowerCase();
    if (head !== 'git' && head !== 'git.exe') continue;

    let subIdx = 1;
    while (subIdx < rest.length && rest[subIdx].startsWith('-')) {
      const opt = rest[subIdx];
      if (
        opt === '-C' ||
        opt === '-c' ||
        opt === '--git-dir' ||
        opt === '--work-tree' ||
        opt === '--namespace' ||
        opt === '--config-env' ||
        opt === '--super-prefix'
      ) {
        subIdx += 2;
      } else {
        subIdx += 1;
      }
    }
    if ((rest[subIdx] || '').toLowerCase() !== 'add') continue;
    for (const arg of rest.slice(subIdx + 1)) {
      if (/\.(?:pt|pth|ckpt|safetensors|onnx)(?:[*?\[\]]*)$/i.test(arg)) {
        return arg;
      }
    }
  }
  return null;
}

/**
 * Discover all candidate .research roots touched by a shell command (including via `cd <dir>`
 * or `git -C <dir>` launched from a parent workspace directory).
 */
function discoverCompassRootsForPayload(payload, baseCwd) {
  const found = new Map();
  const addDir = (dir) => {
    if (!dir) return;
    const root = findCompassRoot(dir);
    if (root) found.set(root.toLowerCase(), root);
  };

  if (payload.filePath) {
    addDir(path.dirname(path.resolve(baseCwd, payload.filePath)));
  }
  addDir(baseCwd);

  if (payload.commandLine && (payload.toolName === 'run_command' || payload.toolName === 'bash')) {
    let effectiveCwd = path.resolve(baseCwd);
    for (const clause of splitShellClauses(payload.commandLine)) {
      const { rest } = stripCommandWrappers(tokenizeClause(clause));
      if (rest.length < 2) continue;
      const head = path.basename(rest[0]).toLowerCase();
      if (head === 'cd' || head === 'set-location' || head === 'sl' || head === 'pushd') {
        const dirTok = rest.slice(1).find((t) => t && !t.startsWith('-') && t !== '/d');
        if (dirTok) {
          effectiveCwd = path.resolve(effectiveCwd, dirTok);
          addDir(effectiveCwd);
        }
      } else if (head === 'git' || head === 'git.exe') {
        for (let i = 1; i < rest.length - 1; i += 1) {
          if (rest[i] === '-C') {
            addDir(path.resolve(effectiveCwd, rest[i + 1]));
          }
        }
      }

      // Also probe any path-like arguments (e.g. `cat study1/data/sealed_eval/holdout.json` from parent workspace)
      for (const tok of rest.slice(1)) {
        const cleaned = tok.replace(/^[<>]+/, '').replace(/^['"`(]+|['"`),;]+$/g, '');
        const eqIdx = cleaned.indexOf('=');
        const cands = [cleaned];
        if (eqIdx > 0 && eqIdx < cleaned.length - 1) cands.push(cleaned.slice(eqIdx + 1));
        for (const c of cands) {
          if (!c || c.startsWith('-') || (!c.includes('/') && !c.includes('\\'))) continue;
          const strippedGlob = c.replace(/[/\\]?[^/\\]*[*?\[]+.*$/, '') || '.';
          const resolved = path.resolve(effectiveCwd, strippedGlob);
          addDir(resolved);
          addDir(path.dirname(resolved));
        }
      }
    }
  }

  return Array.from(found.values());
}

export function evaluateHookDecision(host, payload, env = process.env) {
  const event = payload.event;

  if (event === 'pre-tool' || event === 'pretooluse') {
    const isShell = payload.toolName === 'run_command' || payload.toolName === 'bash';
    const trainInfo = isShell ? inspectTrainingCommand(payload.commandLine) : { isTraining: false };

    // Guard 1: Unannounced local heavy training
    if (isShell && trainInfo.isTraining && !trainInfo.notified) {
      return {
        action: 'deny',
        reason: `[LabCompass · Local Compute Guard] ${trainInfo.reason}. Notify the researcher before launching substantial local CPU/GPU training (task, device, scale/ETA, output path), then re-run with COMPASS_LOCAL_TRAIN_NOTIFIED=1.`,
      };
    }

    const baseCwd = safeStr(payload.cwd) || process.cwd();
    const compassRoots = discoverCompassRootsForPayload(payload, baseCwd);
    if (compassRoots.length === 0) return { action: 'allow' };

    for (const compassRoot of compassRoots) {
      const loaded = loadCompass(compassRoot);
      if (!loaded) continue;

      // Guard 2: Unregistered sealed held-out eval access
      const sealedHit = detectUnregisteredSealedEvalAccess(compassRoot, loaded, payload);
      if (sealedHit) {
        return {
          action: 'deny',
          reason: `[LabCompass · Sealed Eval Guard] Path \`${sealedHit}\` is locked in .research/compass.json as sealed held-out eval. Confirm single-shot readiness and register \`compass record unseal --target "${sealedHit}" --reason "..."\` first.`,
        };
      }

      // Guard 3: Large weight git add guard
      if (isShell) {
        const weightHit = detectLargeWeightGitAdd(payload.commandLine);
        if (weightHit) {
          return {
            action: 'deny',
            reason: `[LabCompass · Repo Hygiene Guard] Refusing to stage model checkpoint \`${weightHit}\` in Git. Store checkpoints in object storage or artifact registries instead.`,
          };
        }
      }

      // Guard 4: Zombie-stacking breaker on training commands
      if (isShell && trainInfo.isTraining && !trainInfo.allowStacking) {
        const zombieHyps = getHypothesisStates(loaded).filter((h) => h.zombieStackingAlert);
        if (zombieHyps.length > 0) {
          const ids = zombieHyps.map((h) => `${h.id} (${h.consecutiveFailuresSinceRevision} failures)`).join(', ');
          return {
            action: 'deny',
            reason: `[LabCompass · Anti-Stacking Breaker] Active hypothesis ${ids} has >= 2 consecutive failed attempts without revision. Lower confidence or revise root cause via \`compass hypothesis revise --id ${zombieHyps[0].id} --why "..."\` instead of stacking another module (or pass COMPASS_ALLOW_STACKING=1 if explicitly approved).`,
          };
        }
      }
    }

    return { action: 'allow' };
  }

  if (event === 'stop' || event === 'subagentstop') {
    if (payload.continuationActive || payload.isSubagent) {
      return { action: 'allow' };
    }
    const baseCwd = safeStr(payload.cwd);
    if (!baseCwd) return { action: 'allow' };
    const compassRoot = findCompassRoot(baseCwd);
    if (!compassRoot) return { action: 'allow' };

    const lastCheckPath = path.join(compassRoot, '.research', '.last-check.json');
    const lastCheck = readJsonSafeSync(lastCheckPath, null);
    if (!lastCheck || lastCheck.ok !== false || Number(lastCheck.p0Count) <= 0) {
      return { action: 'allow' };
    }

    const checkedMs = Date.parse(String(lastCheck.checkedAt || ''));
    if (!Number.isFinite(checkedMs) || Date.now() - checkedMs > STOP_STALE_MS) {
      return { action: 'allow' };
    }

    if (payload.conversationId) {
      const remindedPath = path.join(compassRoot, '.research', STOP_REMINDED_FILE);
      const prev = readJsonSafeSync(remindedPath, {});
      if (prev && prev[payload.conversationId] === lastCheck.checkedAt) {
        return { action: 'allow' };
      }
      try {
        const next = prev && typeof prev === 'object' ? { ...prev } : {};
        const keys = Object.keys(next);
        if (keys.length > 32) {
          for (const k of keys.slice(0, keys.length - 32)) delete next[k];
        }
        next[payload.conversationId] = lastCheck.checkedAt;
        atomicWriteJsonSync(remindedPath, next);
      } catch {
        // Ignore dedup persistence failure
      }
    }

    const items = Array.isArray(lastCheck.p0Codes) ? lastCheck.p0Codes.slice(0, 3).join('; ') : '';
    const stopMode = String(env.COMPASS_STOP_MODE || 'advisory').trim().toLowerCase();
    const message = `[LabCompass] Latest \`compass check\` still has ${lastCheck.p0Count} unresolved P0 finding(s) (${items}). Fix and re-run \`compass check\` or disclose them explicitly before claiming results.`;

    if (stopMode === 'block') {
      return { action: 'continue', reason: message };
    }
    return { action: 'advise', reason: message };
  }

  return { action: 'allow' };
}

export function formatResponse(host, event, decision) {
  const isCC = host === 'claude-code' || host === 'cc';
  if (event === 'pre-tool' || event === 'pretooluse') {
    if (decision.action === 'deny') {
      if (isCC) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: decision.reason,
          },
        };
      }
      return { decision: 'deny', reason: decision.reason };
    }
    return isCC ? {} : { decision: 'allow' };
  }

  if (event === 'stop' || event === 'subagentstop') {
    if (decision.action === 'advise') {
      if (isCC) return { systemMessage: decision.reason };
      return {
        systemMessage: '',
        metadata: { user_markdown: decision.reason },
      };
    }
    if (decision.action === 'continue') {
      if (isCC) return { decision: 'block', reason: decision.reason };
      return { decision: 'continue', reason: decision.reason };
    }
    return {};
  }

  return {};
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
    const { host, event } = parseCliArgs(process.argv.slice(2));
    const raw = readStdinJsonSync();
    const payload = normalizePayload(raw, event);
    const decision = evaluateHookDecision(host, payload);
    const response = formatResponse(host, payload.event, decision);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
  process.exit(0);
}
