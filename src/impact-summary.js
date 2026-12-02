/**
 * Render totals from the full completed comparison, never from the visible
 * page. Intentionally select numbers: never serialize input names or rows.
 */
export function renderImpactSummary(report) {
  const reference = report.reference ? report.referenceMetrics : report.baselineMetrics;
  const candidate = report.variantMetrics;
  const count = value => {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid comparison count.');
    return value;
  };
  const measures = [
    ['Completed deliveries', 'completedJobs'], ['Late deliveries', 'lateJobs'],
    ['Unreachable deliveries', 'unreachableJobs'],
  ];
  const lines = [
    'DetourLab aggregate comparison (synthetic)',
    `Reference: ${report.reference ? 'Saved plan' : 'Clear-road baseline'}`,
    'Candidate: Selected plan',
    '',
    'Reference → candidate (candidate minus reference):',
  ];
  for (const [label, key] of measures) {
    const a = count(reference[key]), b = count(candidate[key]), d = b - a;
    lines.push(`${label}: ${a} → ${b} (${d > 0 ? '+' : ''}${d})`);
  }
  const buckets = { earlier: 0, unchanged: 0, later: 0, notComparable: 0 };
  for (const row of report.jobs) {
    const delta = row.arrivalDeltaS;
    if (delta === null) buckets.notComparable++;
    else if (!Number.isFinite(delta)) throw new Error('Invalid comparison timing.');
    else if (delta < 0) buckets.earlier++;
    else if (delta > 0) buckets.later++;
    else buckets.unchanged++;
  }
  if (report.jobs.length !== count(report.summary.totalJobs)) throw new Error('Incomplete comparison.');
  const t = report.summary.transitions;
  const lost = count(t['on-time'].unreachable) + count(t.late.unreachable);
  const recovered = count(t.unreachable['on-time']) + count(t.unreachable.late);
  lines.push('', `All ${report.jobs.length} deliveries: ${buckets.earlier} earlier, ${buckets.unchanged} unchanged, ${buckets.later} later, ${buckets.notComparable} not comparable.`,
    `Deadline changes: ${count(t['on-time'].late)} newly late; ${count(t.late['on-time'])} back on time.`,
    `Reachability changes: ${lost} newly unreachable; ${recovered} recovered.`);
  if (reference.completedJobs === candidate.completedJobs && lost && recovered) {
    lines.push('Completed totals are equal, but different deliveries were reached.');
  }
  lines.push('', 'Includes totals only, not proof or a prediction. Small counts may still be sensitive.');
  return lines.join('\n') + '\n';
}
