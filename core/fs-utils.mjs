// Zero-dependency file, path, and safety helpers for LabCompass.
// Guarantees: strict UTF-8 without BOM, zero delete APIs in production code,
// Windows path-bypass defense, and native symlink/junction resolution.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getPluginRoot() {
  return path.resolve(__dirname, '..');
}

export function nowIso() {
  return new Date().toISOString();
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Strictly parse a finite number, rejecting null, undefined, booleans, empty/blank strings, NaN, and Infinity.
 */
export function parseStrictFiniteNumber(raw, label = 'number') {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(`${label} must be a finite number, got: ${String(raw)}`);
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    throw new Error(`${label} must not be empty`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${label} must be a finite number, got: ${String(raw)}`);
  }
  return n;
}

export function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

export function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

export function isSymlink(targetPath) {
  const st = safeLstat(targetPath);
  return Boolean(st && st.isSymbolicLink());
}

export function realpathNative(targetPath) {
  if (typeof fs.realpathSync.native === 'function') {
    return fs.realpathSync.native(targetPath);
  }
  return fs.realpathSync(targetPath);
}

/**
 * Resolve the nearest existing ancestor via native realpath, then re-attach remaining segments.
 */
export function realpathNearestNative(targetPath) {
  const abs = path.resolve(targetPath);
  const parts = [];
  let cur = abs;
  for (let i = 0; i < 64; i += 1) {
    try {
      const realBase = realpathNative(cur);
      return parts.length > 0 ? path.join(realBase, ...parts.reverse()) : realBase;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.push(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

export function normalizeComparePath(p) {
  const resolved = path.resolve(String(p || ''));
  const stripped = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

export function isFilesystemRoot(p) {
  const resolved = path.resolve(String(p || ''));
  const parsed = path.parse(resolved);
  return normalizeComparePath(resolved) === normalizeComparePath(parsed.root);
}

export function isSameOrSubpath(parentDir, candidatePath) {
  const parentNorm = normalizeComparePath(parentDir);
  const candNorm = normalizeComparePath(candidatePath);
  if (parentNorm === candNorm) return true;
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  const prefix = parentNorm.endsWith(sep) ? parentNorm : `${parentNorm}${sep}`;
  return candNorm.startsWith(prefix);
}

/**
 * Reject Windows/POSIX path bypass vectors: UNC/device prefixes, NTFS ADS colons,
 * drive-relative paths (e.g. C:dir), root-relative cross-drive paths, trailing dots/spaces,
 * and control characters.
 */
export function assertSafeLocalPath(rawInput, label = 'path') {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawInput)) {
    throw new Error(`${label} contains control characters`);
  }
  if (rawInput !== rawInput.trim()) {
    throw new Error(`Refusing ${label} with leading or trailing whitespace: "${rawInput}"`);
  }
  if (/^[\\/]{2}/.test(rawInput)) {
    throw new Error(`Refusing UNC, loopback share, or device path (${label}): ${rawInput}`);
  }
  if (process.platform === 'win32') {
    const afterDrive = /^[A-Za-z]:/.test(rawInput) ? rawInput.slice(2) : rawInput;
    if (afterDrive.includes(':')) {
      throw new Error(`Refusing NTFS ADS or unexpected colon in ${label}: ${rawInput}`);
    }
    if (/^[A-Za-z]:(?![\\/])/.test(rawInput)) {
      throw new Error(`Refusing drive-relative path (${label}): ${rawInput}`);
    }
    if (/^[\\/](?![\\/])/.test(rawInput)) {
      throw new Error(`Refusing drive-less root-relative path (${label}): ${rawInput}`);
    }
  }
  const segments = rawInput.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') continue;
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      throw new Error(`Refusing path segment ending with dot or space (${label}): ${rawInput}`);
    }
  }
  const resolved = path.resolve(rawInput);
  if (/^[\\/]{2}/.test(resolved)) {
    throw new Error(`Resolved ${label} is a UNC or device path: ${resolved}`);
  }
  return resolved;
}

export function ensureDirSync(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Zero-delete atomic write: refuses symlink/junction targets and parent directories,
 * writes sibling temp file, then replaces target via renameSync.
 */
export function atomicWriteFileSync(targetPath, data) {
  const abs = path.resolve(targetPath);
  const parentDir = path.dirname(abs);
  if (isSymlink(parentDir)) {
    throw new Error(`Refusing to write inside symlink or junction directory: ${parentDir}`);
  }
  if (isSymlink(abs)) {
    throw new Error(`Refusing to overwrite symlink or junction target: ${abs}`);
  }
  ensureDirSync(parentDir);
  const tmpName = `.${path.basename(abs)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(parentDir, tmpName);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, abs);
}

export function atomicWriteJsonSync(targetPath, obj) {
  const text = `${JSON.stringify(obj, null, 2)}\n`;
  atomicWriteFileSync(targetPath, text);
}

export function appendJsonlLineSync(targetPath, obj) {
  const abs = path.resolve(targetPath);
  const parentDir = path.dirname(abs);
  if (isSymlink(parentDir)) {
    throw new Error(`Refusing to append inside symlink or junction directory: ${parentDir}`);
  }
  if (isSymlink(abs)) {
    throw new Error(`Refusing to append to symlink target: ${abs}`);
  }
  ensureDirSync(parentDir);
  const line = `${JSON.stringify(obj)}\n`;
  fs.appendFileSync(abs, line, 'utf8');
}

export function readJsonSafeSync(filePath, fallback = null) {
  try {
    if (isSymlink(path.dirname(filePath)) || isSymlink(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function readJsonlSafeSync(filePath) {
  try {
    if (isSymlink(path.dirname(filePath)) || isSymlink(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch {
        // Skip malformed lines cleanly.
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readStdinJsonSync(maxBytes = 2 * 1024 * 1024) {
  try {
    const buf = fs.readFileSync(0);
    if (!buf || buf.length === 0) return {};
    const clipped = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
    const raw = clipped.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function fileUriToPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    let p = decodeURIComponent(u.pathname);
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
      p = p.slice(1);
    }
    return path.resolve(p);
  } catch {
    return '';
  }
}

/**
 * Guard against writing into filesystem roots, user home, or raw host config containers.
 */
export function isProtectedHostWriteTarget(candidatePath, options = {}) {
  const norm = normalizeComparePath(candidatePath);
  const realPath = realpathNearestNative(candidatePath);
  const realNorm = normalizeComparePath(realPath);
  const home = os.homedir();

  const geminiReal = realpathNearestNative(path.join(home, '.gemini'));
  const claudeBase = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const claudeReal = realpathNearestNative(claudeBase);
  const codexBase = process.env.CODEX_HOME || path.join(home, '.codex');
  const codexReal = realpathNearestNative(codexBase);

  if (options.allowAgPluginName) {
    const allowedAg = normalizeComparePath(
      path.join(geminiReal, 'config', 'plugins', options.allowAgPluginName),
    );
    if (realNorm === allowedAg) return null;
  }
  if (options.allowCcSkillName) {
    const allowedCc = normalizeComparePath(path.join(claudeReal, 'skills', options.allowCcSkillName));
    if (realNorm === allowedCc) return null;
  }
  if (options.allowCodexSkillName) {
    const allowedCodex = normalizeComparePath(
      path.join(codexReal, 'skills', options.allowCodexSkillName),
    );
    if (realNorm === allowedCodex) return null;
  }

  const exactProtected = [
    home,
    path.join(home, '.gemini'),
    path.join(home, '.gemini', 'config'),
    path.join(home, '.gemini', 'config', 'plugins'),
    claudeBase,
    path.join(claudeBase, 'skills'),
    codexBase,
    path.join(codexBase, 'skills'),
  ].map((p) => normalizeComparePath(p));

  for (const p of exactProtected) {
    if (norm === p || realNorm === p) {
      return `Refusing to write directly into protected host container: ${candidatePath}`;
    }
  }

  const forbiddenPrefixes = [
    path.join(home, '.gemini'),
    geminiReal,
    claudeBase,
    claudeReal,
    codexBase,
    codexReal,
  ];
  for (const pref of forbiddenPrefixes) {
    if (isSameOrSubpath(pref, candidatePath) || isSameOrSubpath(pref, realPath)) {
      return `Refusing to write inside protected host directory: ${candidatePath}`;
    }
  }
  return null;
}

/**
 * Walk upward from startDir to find the nearest non-symlinked `.research/compass.json`.
 */
export function findCompassRoot(startDir) {
  if (!startDir || typeof startDir !== 'string') return null;
  let cur;
  try {
    cur = realpathNearestNative(path.resolve(startDir));
  } catch {
    return null;
  }
  for (let i = 0; i < 24; i += 1) {
    const researchDir = path.join(cur, '.research');
    const candidate = path.join(researchDir, 'compass.json');
    const st = safeStat(candidate);
    if (st && st.isFile() && !isSymlink(researchDir) && !isSymlink(candidate)) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}
