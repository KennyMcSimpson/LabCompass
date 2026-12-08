// Cross-host incremental handoff card & plain-language stakeholder summary generator.

import path from 'node:path';
import { getHypothesisStates, getSealedEvalStatus, loadCompass } from './compass.mjs';
import { atomicWriteFileSync, nowIso } from './fs-utils.mjs';

const VERDICT_LABEL = {
  positive: 'GOOD NEWS (Positive validation)',
  negative: 'BAD NEWS (Falsified / negative result)',
  mixed: 'MIXED (Inspect scope & counterexamples)',
  blocked: 'BLOCKED (Actionable blocker pending)',
};

export function generateBrief(projectRoot, options = {}) {
  const loaded = loadCompass(projectRoot);
  if (!loaded) {
    throw new Error('No .research/compass.json found. Run `compass init` first.');
  }

  const { compass, lockMatches, ledger, paths } = loaded;
  const deadEnds = ledger.filter((e) => e.kind === 'dead_end');
  const receipts = ledger.filter((e) => e.kind === 'receipt');
  const latestReceipt = receipts.length > 0 ? receipts[receipts.length - 1] : null;
  const evalStatuses = getSealedEvalStatus(loaded);
  const hypotheses = getHypothesisStates(loaded);
  const mode = String(options.mode || 'handoff').trim().toLowerCase();

  if (mode === 'summary' || mode === 'advisor') {
    const verdictLine = latestReceipt
      ? `Current verdict: ${VERDICT_LABEL[latestReceipt.verdict] || latestReceipt.verdict} — ${latestReceipt.summary}.`
      : 'Compass and core mechanism are locked; preparing the minimal Phase-0 falsification test.';
    const deadEndLine =
      deadEnds.length > 0
        ? ` We have ruled out ${deadEnds.length} dead end(s), most recently "${deadEnds[deadEnds.length - 1].summary}" (${deadEnds[deadEnds.length - 1].whyFailed || 'see ledger'}).`
        : '';
    const text = [
      `# Research Status Summary (${compass.project})`,
      '',
      `We are targeting "${compass.problem}" while keeping our protected core on "${compass.coreMechanism}". ${verdictLine}${deadEndLine} Next decision gate: "${compass.phase0Gate}".`,
      '',
      '> Tip: Lead with one clean external benchmark comparison table and keep internal run IDs in traceable attachments.',
    ].join('\n');

    if (options.writeFile) {
      const outPath = path.join(paths.dir, 'summary-brief.md');
      atomicWriteFileSync(outPath, `${text}\n`);
      return { ok: true, mode, text, writtenPath: outPath };
    }
    return { ok: true, mode, text };
  }

  const lines = [
    `# Cross-Host Research Handoff: ${compass.project}`,
    '',
    `- Generated: ${nowIso()}`,
    `- Project Root: \`${paths.root}\``,
    `- Compass Lock: ${lockMatches ? `VALID (\`${compass.lockSha256.slice(0, 12)}\`)` : '**DRIFT DETECTED (verify unauthorized edits!)**'}`,
    '',
    '## 1. Verdict First (Latest Receipt)',
  ];

  if (latestReceipt) {
    lines.push(`- **Verdict**: ${VERDICT_LABEL[latestReceipt.verdict] || latestReceipt.verdict}`);
    lines.push(`- **Summary**: ${latestReceipt.summary}`);
    if (latestReceipt.metrics) lines.push(`- **Key Metrics**: ${latestReceipt.metrics}`);
    if (latestReceipt.evidencePath) lines.push(`- **Evidence Path**: \`${latestReceipt.evidencePath}\``);
  } else {
    lines.push('- No experimental receipt recorded yet (do not claim validation).');
  }

  lines.push(
    '',
    '## 2. Protected Mainline (Do Not Drift)',
    `- **Problem**: ${compass.problem} (source: ${compass.problemSource})`,
    `- **Protected Core Mechanism**: ${compass.coreMechanism}`,
    `- **Authoritative Baselines**: ${(compass.targetBaselines || []).join(' / ') || '(unset)'}`,
    `- **Phase-0 Falsification Gate**: ${compass.phase0Gate}`,
    `- **Fallback / Stop Rule**: ${compass.fallbackRule}`,
    '- **Forbidden Detours**:',
  );
  for (const d of compass.forbiddenDetours || []) {
    lines.push(`  - ${d}`);
  }

  lines.push('', `## 3. Hypotheses & Bidirectional Lesion Status (${hypotheses.length})`);
  if (hypotheses.length === 0) {
    lines.push('- No hypotheses registered yet (`compass hypothesis add ...`).');
  } else {
    for (const h of hypotheses) {
      const gainBadge = h.latestGainAudit ? h.latestGainAudit.verdict : 'NO_GAIN_AUDIT_YET';
      const zombieFlag = h.zombieStackingAlert
        ? ` | ALERT: ${h.consecutiveFailuresSinceRevision} consecutive unrevised failures`
        : '';
      lines.push(
        `- **${h.id}** [${h.status} | ${h.mode}]: lesion=\`${h.lesionMetric}\` | gain=\`${gainBadge}\`${zombieFlag}`,
      );
    }
  }

  lines.push('', '## 4. Sealed Held-Out Evaluation Splits');
  if (evalStatuses.length === 0) {
    lines.push('- No `sealedEval` paths declared.');
  } else {
    for (const es of evalStatuses) {
      lines.push(`- \`${es.target}\` -> **${es.status}** (${es.unsealCount} unseal(s))`);
    }
  }

  lines.push('', `## 5. Ruled-Out Dead Ends (${deadEnds.length} total — do not repeat)`);
  if (deadEnds.length === 0) {
    lines.push('- None recorded yet.');
  } else {
    for (const d of deadEnds.slice(-12)) {
      const hTag = d.hypothesisId ? `[${d.hypothesisId}] ` : '';
      lines.push(
        `- [${String(d.recordedAt || '').slice(0, 10)}] ${hTag}**${d.summary}**${d.whyFailed ? ` — cause: ${d.whyFailed}` : ''}${d.evidencePath ? ` (\`${d.evidencePath}\`)` : ''}`,
      );
    }
  }

  lines.push(
    '',
    '## 6. Next-Agent Startup Checklist',
    '- Run `compass check` before heavy compute; classify any proposed edit as `in-mechanism fix`, `diagnostic ruler`, or `human-approved pivot`.',
    '- After any metric gain, run `compass verify-gain` to confirm the Step-1 diagnostic lesion actually decreased (bidirectional closed-loop audit).',
  );

  const text = `${lines.join('\n')}\n`;
  if (options.writeFile) {
    const outPath = path.join(paths.dir, 'handoff.md');
    atomicWriteFileSync(outPath, text);
    return { ok: true, mode, text, writtenPath: outPath };
  }
  return { ok: true, mode, text };
}
