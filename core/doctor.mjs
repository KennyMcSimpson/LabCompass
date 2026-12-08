// Read-only runtime health & host capability check (`compass doctor`).

import os from 'node:os';
import path from 'node:path';
import { getPluginRoot, readJsonSafeSync, realpathNearestNative, safeStat } from './fs-utils.mjs';
import { resolvePythonExecutable } from './preflight.mjs';

export function runDoctor(env = process.env) {
  const pluginRoot = getPluginRoot();
  const pkg = readJsonSafeSync(path.join(pluginRoot, 'package.json'), { version: '0.1.0' });
  const manifest = readJsonSafeSync(path.join(pluginRoot, 'plugin.json'), null);
  const pyExe = resolvePythonExecutable(env);

  const home = os.homedir();
  const agTarget = path.join(realpathNearestNative(path.join(home, '.gemini')), 'config', 'plugins', 'lab-compass');
  const ccBase = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const ccTarget = path.join(realpathNearestNative(ccBase), 'skills', 'lab-compass');
  const codexBase = env.CODEX_HOME || path.join(home, '.codex');
  const codexTarget = path.join(realpathNearestNative(codexBase), 'skills', 'lab-compass');

  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  const nodeOk = nodeMajor >= 22;

  return {
    ok: nodeOk && Boolean(manifest) && Boolean(pyExe),
    version: pkg.version,
    pluginRoot,
    runtime: {
      nodeVersion: process.versions.node,
      nodeSupported: nodeOk,
      platform: process.platform,
      pythonExecutable: pyExe,
      pythonAstReady: Boolean(pyExe),
    },
    manifestValid: Boolean(manifest && manifest.name === 'lab-compass'),
    hosts: {
      antigravity: {
        installed: Boolean(safeStat(path.join(agTarget, 'plugin.json'))),
        targetPath: agTarget,
        capabilities: ['skill', 'cli', 'PreToolUse-hook', 'Stop-advisory-hook'],
      },
      claudeCode: {
        installed: Boolean(safeStat(path.join(ccTarget, 'SKILL.md'))),
        targetPath: ccTarget,
        capabilities: ['skill', 'cli', 'PreToolUse-hook-opt-in'],
      },
      codex: {
        installed: Boolean(safeStat(path.join(codexTarget, 'SKILL.md'))),
        targetPath: codexTarget,
        capabilities: ['skill', 'agents/openai.yaml', 'cli'],
      },
      standaloneCli: {
        installed: true,
        targetPath: path.join(pluginRoot, 'bin', 'compass.mjs'),
        capabilities: ['init', 'check', 'audit-diff', 'bench-check', 'hypothesis', 'verify-gain', 'pivot-note', 'demo'],
      },
    },
  };
}
