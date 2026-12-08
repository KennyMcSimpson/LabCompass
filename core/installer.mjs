// Pure-copy cross-host installer for Antigravity, Claude Code, and Codex.
// Guarantees: zero symlinks/junctions, zero delete APIs, zero edits to host config.json/settings.json,
// byte-level write verification, and strict Windows/POSIX path safety.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeLocalPath,
  atomicWriteFileSync,
  atomicWriteJsonSync,
  ensureDirSync,
  getPluginRoot,
  isFilesystemRoot,
  isProtectedHostWriteTarget,
  isSameOrSubpath,
  isSymlink,
  normalizeComparePath,
  nowIso,
  readJsonSafeSync,
  realpathNearestNative,
  safeLstat,
  safeStat,
} from './fs-utils.mjs';

export const PLUGIN_DIR_NAME = 'lab-compass';

export const AG_BUNDLE_FILES = Object.freeze([
  'plugin.json',
  'package.json',
  'hooks.json',
  'README.md',
  'LICENSE',
  'assets/logo.svg',
  'data/public-packs.json',
  'bin/compass.mjs',
  'core/fs-utils.mjs',
  'core/compass.mjs',
  'core/bench-check.mjs',
  'core/audit-diff.mjs',
  'core/preflight.mjs',
  'core/brief.mjs',
  'core/doctor.mjs',
  'core/demo.mjs',
  'core/installer.mjs',
  'scripts/ast_research_lint.py',
  'hooks/dispatch.mjs',
  'skills/lab-compass/SKILL.md',
  'skills/lab-compass/agents/openai.yaml',
  'skills/lab-compass/references/correction-playbook.md',
  'skills/lab-compass/references/anti-drift-gates.md',
  'skills/lab-compass/references/overnight-and-swarm.md',
  'skills/lab-compass/references/writing-and-collab.md',
]);

export const SKILL_ONLY_FILES = Object.freeze([
  'skills/lab-compass/SKILL.md',
  'skills/lab-compass/agents/openai.yaml',
  'skills/lab-compass/references/correction-playbook.md',
  'skills/lab-compass/references/anti-drift-gates.md',
  'skills/lab-compass/references/overnight-and-swarm.md',
  'skills/lab-compass/references/writing-and-collab.md',
]);

function assertNotRootOrContainer(resolvedPath, realPath, label) {
  if (isFilesystemRoot(resolvedPath) || isFilesystemRoot(realPath)) {
    throw new Error(`Refusing filesystem root (${label}): ${resolvedPath}`);
  }
  const home = os.homedir();
  const claudeBase = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const codexBase = process.env.CODEX_HOME || path.join(home, '.codex');
  const containers = [
    home,
    path.join(home, '.gemini'),
    path.join(home, '.gemini', 'config'),
    path.join(home, '.gemini', 'config', 'plugins'),
    claudeBase,
    path.join(claudeBase, 'skills'),
    codexBase,
    path.join(codexBase, 'skills'),
  ];
  for (const c of containers) {
    const cNorm = normalizeComparePath(c);
    const cReal = normalizeComparePath(realpathNearestNative(c));
    if (
      normalizeComparePath(resolvedPath) === cNorm ||
      normalizeComparePath(realPath) === cNorm ||
      normalizeComparePath(realPath) === cReal
    ) {
      throw new Error(`Refusing to overwrite protected host container (${label}): ${resolvedPath}`);
    }
  }
}

function assertCleanTargetTree(targetDir, relFiles) {
  const stRoot = safeLstat(targetDir);
  if (stRoot) {
    if (stRoot.isSymbolicLink()) {
      throw new Error(`Refusing to write into symlink/junction target directory: ${targetDir}`);
    }
    if (!stRoot.isDirectory()) {
      throw new Error(`Target exists and is not a directory: ${targetDir}`);
    }
  }
  for (const rel of relFiles) {
    const segs = rel.split('/');
    let cur = targetDir;
    for (let i = 0; i < segs.length; i += 1) {
      cur = path.join(cur, segs[i]);
      const st = safeLstat(cur);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink inside target tree: ${cur}`);
      }
      const isLeaf = i === segs.length - 1;
      if (isLeaf && !st.isFile()) {
        throw new Error(`Target leaf is not a regular file: ${cur}`);
      }
      if (!isLeaf && !st.isDirectory()) {
        throw new Error(`Target parent segment is not a directory: ${cur}`);
      }
    }
  }
}

export function installAntigravityPlugin(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || getPluginRoot());
  const sourceReal = realpathNearestNative(sourceRoot);
  const defaultTarget = path.join(
    realpathNearestNative(path.join(os.homedir(), '.gemini')),
    'config',
    'plugins',
    PLUGIN_DIR_NAME,
  );
  const rawTarget = options.targetDir !== undefined ? options.targetDir : defaultTarget;
  const targetDir = assertSafeLocalPath(rawTarget, '--target');
  const targetReal = realpathNearestNative(targetDir);

  assertNotRootOrContainer(targetDir, targetReal, '--target');
  const protErr = isProtectedHostWriteTarget(targetDir, { allowAgPluginName: PLUGIN_DIR_NAME });
  if (protErr) throw new Error(protErr);
  if (
    isSameOrSubpath(sourceRoot, targetDir) ||
    isSameOrSubpath(targetDir, sourceRoot) ||
    isSameOrSubpath(sourceReal, targetReal) ||
    isSameOrSubpath(targetReal, sourceReal)
  ) {
    throw new Error(`Target overlaps source directory: ${targetDir}`);
  }

  const manifest = readJsonSafeSync(path.join(sourceRoot, 'plugin.json'), null);
  if (!manifest || manifest.name !== PLUGIN_DIR_NAME) {
    throw new Error(`Invalid source plugin.json or mismatched name (expected ${PLUGIN_DIR_NAME})`);
  }

  for (const rel of AG_BUNDLE_FILES) {
    const src = path.join(sourceRoot, ...rel.split('/'));
    const st = safeStat(src);
    if (!st || !st.isFile() || isSymlink(src)) {
      throw new Error(`Missing required source file or source is symlink: ${rel}`);
    }
  }

  assertCleanTargetTree(targetDir, [...AG_BUNDLE_FILES, '.local-config.json']);

  if (options.dryRun) {
    return {
      ok: true,
      host: 'antigravity',
      dryRun: true,
      sourceRoot: sourceReal,
      targetDir,
      targetReal,
      filesCount: AG_BUNDLE_FILES.length,
      symlinksCreated: 0,
      touchedHostConfigJson: false,
    };
  }

  ensureDirSync(targetDir);
  let totalBytes = 0;
  for (const rel of AG_BUNDLE_FILES) {
    const src = path.join(sourceRoot, ...rel.split('/'));
    const dst = path.join(targetDir, ...rel.split('/'));
    const buf = fs.readFileSync(src);
    atomicWriteFileSync(dst, buf);
    const dstSt = safeStat(dst);
    if (!dstSt || dstSt.size !== buf.length) {
      throw new Error(`Byte verification mismatch for ${rel}`);
    }
    totalBytes += dstSt.size;
  }

  atomicWriteJsonSync(path.join(targetDir, '.local-config.json'), {
    installedFrom: sourceReal,
    installedAt: nowIso(),
    host: 'antigravity',
    version: manifest.version,
  });

  return {
    ok: true,
    host: 'antigravity',
    dryRun: false,
    sourceRoot: sourceReal,
    targetDir,
    targetReal,
    filesCount: AG_BUNDLE_FILES.length,
    totalBytes,
    symlinksCreated: 0,
    touchedHostConfigJson: false,
  };
}

function installSkillOnlyHost(hostName, baseDir, allowOptionKey, options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || getPluginRoot());
  const sourceReal = realpathNearestNative(sourceRoot);
  const defaultTarget = path.join(baseDir, 'skills', PLUGIN_DIR_NAME);
  const rawTarget = options.targetDir !== undefined ? options.targetDir : defaultTarget;
  const targetDir = assertSafeLocalPath(rawTarget, '--target');
  const targetReal = realpathNearestNative(targetDir);

  assertNotRootOrContainer(targetDir, targetReal, '--target');
  const protErr = isProtectedHostWriteTarget(targetDir, { [allowOptionKey]: PLUGIN_DIR_NAME });
  if (protErr) throw new Error(protErr);
  if (isSameOrSubpath(sourceReal, targetReal) || isSameOrSubpath(targetReal, sourceReal)) {
    throw new Error(`Target overlaps source directory: ${targetDir}`);
  }

  const relPairs = SKILL_ONLY_FILES.map((srcRel) => ({
    srcRel,
    dstRel: srcRel.replace(/^skills\/lab-compass\//, ''),
  }));

  for (const p of relPairs) {
    const src = path.join(sourceRoot, ...p.srcRel.split('/'));
    const st = safeStat(src);
    if (!st || !st.isFile() || isSymlink(src)) {
      throw new Error(`Missing required skill file: ${p.srcRel}`);
    }
  }

  assertCleanTargetTree(
    targetDir,
    relPairs.map((p) => p.dstRel),
  );

  if (options.dryRun) {
    return {
      ok: true,
      host: hostName,
      dryRun: true,
      sourceRoot: sourceReal,
      targetDir,
      targetReal,
      filesCount: relPairs.length,
      symlinksCreated: 0,
      touchedHostConfigJson: false,
    };
  }

  ensureDirSync(targetDir);
  let totalBytes = 0;
  for (const p of relPairs) {
    const src = path.join(sourceRoot, ...p.srcRel.split('/'));
    const dst = path.join(targetDir, ...p.dstRel.split('/'));
    const buf = fs.readFileSync(src);
    atomicWriteFileSync(dst, buf);
    const dstSt = safeStat(dst);
    if (!dstSt || dstSt.size !== buf.length) {
      throw new Error(`Byte verification mismatch for ${p.dstRel}`);
    }
    totalBytes += dstSt.size;
  }

  return {
    ok: true,
    host: hostName,
    dryRun: false,
    sourceRoot: sourceReal,
    targetDir,
    targetReal,
    filesCount: relPairs.length,
    totalBytes,
    symlinksCreated: 0,
    touchedHostConfigJson: false,
  };
}

export function installClaudeCodeSkill(options = {}) {
  const ccBase = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return installSkillOnlyHost('claude-code', ccBase, 'allowCcSkillName', options);
}

export function installCodexSkill(options = {}) {
  const codexBase = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return installSkillOnlyHost('codex', codexBase, 'allowCodexSkillName', options);
}
