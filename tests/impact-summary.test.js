import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { application } from './helpers/application.js';
import { renderImpactSummary } from '../src/impact-summary.js';

test('totals-only text is independent of search, pagination, workload labels and browser reruns', async () => {
  const app = application();
  const experiment = JSON.parse(readFileSync(new URL('../examples/meridian-experiment.json', import.meta.url), 'utf8'));
  await app.importExperiment(experiment);
  app.latestWorker().respond();
  await app.change('variant-select', 'market-10');
  await app.element('impact-button').click();
  const button = app.element('impact-download-summary');
  const take = async () => {
    await button.click();
    const link = app.created.findLast(node => node.download === 'detourlab-comparison-totals.txt');
    assert.ok(link, app.element('impact-export-summary-status').textContent);
    const blob = resolveObjectURL(link.href);
    URL.revokeObjectURL(link.href);
    assert.equal(blob.type, 'text/plain;charset=utf-8');
    return blob.text();
  };
  const workers = app.posted.length;
  assert.equal(button.disabled, false);
  const baseline = await take();
  assert.match(baseline, /Clear-road baseline/);
  assert.match(baseline, /All 192 deliveries: 0 earlier, 78 unchanged, 114 later, 0 not comparable/);
  await app.change('impact-reference', 'market-05');
  const all = await take();
  assert.match(all, /Completed deliveries: 192 → 192 \(0\)/);
  assert.match(all, /Late deliveries: 118 → 106 \(-12\)/);
  assert.match(all, /46 earlier, 81 unchanged, 65 later, 0 not comparable/);
  await app.change('impact-filter', 'later');
  await app.change('impact-search', 'sensitive-note-xyz', 'input');
  assert.equal(await take(), all);
  assert.doesNotMatch(all, /sensitive-note|job-11|market-05|market-10|Meridian|sha256/i);
  assert.equal(app.posted.length, workers);
  await app.element('impact-close').click();
  const existing = app.created.length;
  await button.click();
  assert.equal(app.created.length, existing);
});

test('aggregate treats missing arrival separately and warns on equal totals with mixed reachability', () => {
  const side = { completedJobs: 1, lateJobs: 0, unreachableJobs: 1 };
  const report = {
    reference: { id: 'reference-hidden' }, referenceMetrics: side, variantMetrics: side,
    jobs: [{ arrivalDeltaS: null, id: 'private-a' }, { arrivalDeltaS: null, id: 'private-b' }],
    summary: { totalJobs: 2, transitions: {
      'on-time': { late: 0, unreachable: 1 }, late: { 'on-time': 0, unreachable: 0 },
      unreachable: { 'on-time': 1, late: 0 },
    } },
  };
  const text = renderImpactSummary(report);
  assert.match(text, /0 later, 2 not comparable/);
  assert.match(text, /1 newly unreachable; 1 recovered/);
  assert.match(text, /Completed totals are equal, but different deliveries were reached/);
  assert.doesNotMatch(text, /reference-hidden|private-a|private-b/);
  assert.throws(() => renderImpactSummary({ ...report, jobs: [] }), /Incomplete/);
});
