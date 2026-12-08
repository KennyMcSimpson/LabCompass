#!/usr/bin/env node
// Public open-source release hygiene scanner for LabCompass (`npm run scan`).
// Verifies:
//   1. Zero CJK characters across all repository files
//   2. Zero delete APIs in production runtime files (bin/, core/, hooks/, scripts/ast_research_lint.py)
//   3. Zero hardcoded personal paths or private workspace leaks
//   4. Strict Antigravity plugin.json whitelist & valid UTF-8 without BOM
//   5. Zero broken relative Markdown links in README.md and skills/

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.local-data', '.research', '__pycache__', 'dist', 'coverage']);
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;
const PROD_DELETE_RE = /\b(?:rmSync|unlinkSync|rmdirSync|fs\.promises\.rm|fs\.promises\.unlink|os\.remove|os\.unlink|shutil\.rmtree)\b/;
const PRIVATE_LEAK_RE = /(?:[A-Za-z]:\\Users\\[^\\\s]+|[A-Za-z]:\\Ecosystem|[A-Za-z]:\\Codex|[A-Za-z]:\\class|\/Users\/[A-Za-z0-9._-]+\/|KENNY-DEEP-MEMORY|central-project-memory-writer|kenny-research-mode|wxid_)/i;
const ALLOWED_PLUGIN_KEYS = new Set([
  'name',
  'displayName',
  'description',
  'logo',
  'suggestedPrompts',
  'version',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

function walkFiles(dir, relBase = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.name === '.local-config.json') continue;
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, rel));
    } else if (entry.isFile()) {
      out.push({ full, rel });
    }
  }
  return out;
}

const files = walkFiles(ROOT);
const violations = [];

for (const { full, rel } of files) {
  const buf = fs.readFileSync(full);
  // 1. UTF-8 no BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    violations.push(`[BOM] ${rel}: UTF-8 BOM detected`);
  }
  const text = buf.toString('utf8');

  // 2. Zero CJK across entire repository
  if (CJK_RE.test(text)) {
    const lines = text.split(/\r?\n/);
    const hitLine = lines.findIndex((l) => CJK_RE.test(l)) + 1;
    violations.push(`[CJK] ${rel}:${hitLine}: CJK character detected in public English repo`);
  }

  // 3. Zero private paths / identity leaks (skip this scanner's own regex line)
  if (rel !== 'scripts/release_hygiene_scan.mjs') {
    const mLeak = text.match(PRIVATE_LEAK_RE);
    if (mLeak) {
      violations.push(`[PRIVACY] ${rel}: matched restricted private pattern "${mLeak[0]}"`);
    }
  }

  // 4. Zero delete APIs in production runtime files
  const isProdRuntime =
    rel.startsWith('bin/') ||
    rel.startsWith('core/') ||
    rel.startsWith('hooks/') ||
    rel === 'scripts/ast_research_lint.py';
  if (isProdRuntime) {
    const mDel = text.match(PROD_DELETE_RE);
    if (mDel) {
      violations.push(`[DELETE_API] ${rel}: forbidden delete API "${mDel[0]}" in production code`);
    }
  }

  // 5. Relative markdown links check
  if (rel.endsWith('.md')) {
    const stripped = text.replace(/```[\s\S]*?```/g, '');
    const linkRe = /\[[^\]]+\]\(([^)#\s]+)\)/g;
    let m;
    while ((m = linkRe.exec(stripped)) !== null) {
      const target = m[1];
      if (/^(?:https?:|mailto:|customization:)/i.test(target)) continue;
      const resolved = path.resolve(path.dirname(full), target);
      if (!fs.existsSync(resolved)) {
        violations.push(`[BROKEN_LINK] ${rel}: broken relative link "${target}"`);
      }
    }
  }
}

// 6. Strict plugin.json whitelist & suggestedPrompts <= 3
const manifestPath = path.join(ROOT, 'plugin.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
for (const key of Object.keys(manifest)) {
  if (!ALLOWED_PLUGIN_KEYS.has(key)) {
    violations.push(`[MANIFEST] plugin.json: unknown top-level key "${key}"`);
  }
}
if (Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 3) {
  violations.push(`[MANIFEST] plugin.json: suggestedPrompts exceeds 3 items`);
}

if (violations.length > 0) {
  console.error(`Release hygiene scan FAILED (${violations.length} violation(s) across ${files.length} files):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`Release hygiene scan PASS: ${files.length}/${files.length} files clean (0 CJK, 0 delete APIs, 0 privacy leaks, 0 broken links).`);
