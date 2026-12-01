import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { application, deferredFile } from './helpers/application.js';
import { compareVariants } from '../scripts/variant-comparison.js';

const fixture = () => JSON.parse(readFileSync(new URL('../examples/meridian-experiment.json', import.meta.url), 'utf8'));
const filename = 'detourlab-review-profile.json';
const rows = app => app.element('impact-rows').children.map(row => row.children[0].children[0].textContent);
const controls = app => ['impact-reference', 'impact-variant', 'impact-filter', 'impact-search', 'impact-sort'].map(id => app.element(id).value);
const profileFile = object => new Blob([JSON.stringify(object)], { type: 'application/json' });
const openFile = (app, file) => app.element('impact-profile-input').emit('change', { target: { files: [file], value: '' } });

async function ready(input = fixture(), opts) {
  const app = application(opts);
  await app.importExperiment(input); app.latestWorker().respond();
  await app.change('variant-select', 'market-10');
  await app.element('impact-button').click();
  return app;
}

async function configure(app, query = 'JOB-11-4') {
  await app.change('impact-reference', 'market-05');
  await app.change('impact-filter', 'later');
  await app.change('impact-search', query, 'input');
  await app.change('impact-sort', 'candidate-lateness-desc');
}

async function downloaded(app) {
  const link = app.created.findLast(node => node.download === filename);
  assert.ok(link);
  try { return await resolveObjectURL(link.href).text(); }
  finally { URL.revokeObjectURL(link.href); }
}

test('a saved named profile reopens exact controls in a fresh completed view without carrying experiment data or rerunning', async () => {
  const input = fixture();
  const source = await ready(input);
  const save = source.element('impact-save-profile');
  assert.equal(save.disabled, false);
  await configure(source);
  assert.equal(save.disabled, false);
  save.focus();
  await save.click();
  assert.equal(source.document.activeElement, save);
  const text = await downloaded(source);
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, {
    format: 'detourlab-comparison-review-profile', version: 1,
    experimentSha256: compareVariants(input, 'market-05', 'market-10').experimentSha256,
    referenceId: 'market-05', candidateId: 'market-10', filter: 'later', query: 'JOB-11-4', sort: 'candidate-lateness-desc',
  });
  assert.ok(text.length < 400);
  assert.match(source.element('impact-profile-status').textContent, /includes the typed search/);

  const recipient = await ready(input);
  await recipient.change('impact-variant', 'market-05');
  const before = [recipient.state.experiment, recipient.state.allResults, recipient.state.time, recipient.posted.length];
  const opener = recipient.element('impact-open-profile');
  opener.focus();
  let nativePickerRequested = false;
  recipient.element('impact-profile-input').addEventListener('click', () => { nativePickerRequested = true; });
  await opener.click();
  assert.equal(nativePickerRequested, true);
  await openFile(recipient, new Blob([text]));
  assert.deepEqual(controls(recipient), ['market-05', 'market-10', 'later', 'JOB-11-4', 'candidate-lateness-desc']);
  assert.deepEqual(rows(recipient), ['job-11-4']);
  assert.equal(recipient.document.activeElement, opener);
  assert.deepEqual([recipient.state.experiment, recipient.state.allResults, recipient.state.time, recipient.posted.length], before);
});

test('wrong fingerprint, unknown plans, wrong schema and UTF-8 or byte limits leave the completed view unchanged', async () => {
  const input = fixture();
  const app = await ready(input);
  await configure(app);
  await app.element('impact-save-profile').click();
  const profile = JSON.parse(await downloaded(app));
  await app.change('impact-filter', 'all');
  const snapshot = () => [controls(app), rows(app), app.state.experiment, app.state.allResults, app.posted.length];
  const before = snapshot();
  for (const [file, expected] of [
    [profileFile({ ...profile, experimentSha256: '0'.repeat(64) }), /exact experiment/],
    [profileFile({ ...profile, candidateId: 'missing-plan' }), /not present/],
    [profileFile({ ...profile, version: 3 }), /not a supported/],
    [profileFile({ ...profile, version: 2 }), /fields are invalid/],
    [profileFile({ ...profile, referenceId: null }), /fields are invalid/],
    [profileFile({ ...profile, query: 'x'.repeat(129) }), /fields are invalid/],
    [profileFile({ ...profile, results: [] }), /not a supported/],
    [new Blob([Uint8Array.of(0xff)]), /not valid UTF-8/],
    [new Blob([' '.repeat(2049)]), /exceeds 2 KiB/],
  ]) {
    await openFile(app, file);
    assert.deepEqual(snapshot(), before);
    assert.match(app.element('impact-profile-status').textContent, expected);
  }
});

test('a superseded file read or fingerprint may not overwrite newer typed choices or a closed dialog', async () => {
  const input = fixture(), experimentSha256 = compareVariants(input, 'market-05', 'market-10').experimentSha256;
  let resolveHash, hashStarted;
  const started = new Promise(resolve => { hashStarted = resolve; });
  const app = await ready(input, { profileFingerprint: () => {
    hashStarted();
    return new Promise(resolve => { resolveHash = resolve; });
  } });
  const contents = { format: 'detourlab-comparison-review-profile', version: 1, experimentSha256,
    referenceId: 'market-05', candidateId: 'market-10', filter: 'later', query: 'job-11-4', sort: 'arrival-desc' };
  const stale = deferredFile();
  const early = openFile(app, stale.file);
  const later = openFile(app, profileFile(contents));
  await started;
  await app.change('impact-search', 'job-01', 'input');
  resolveHash(experimentSha256);
  stale.resolve(await profileFile(contents).arrayBuffer());
  await Promise.all([early, later]);
  assert.equal(app.element('impact-reference').value, '');
  assert.equal(app.element('impact-search').value, 'job-01');
  assert.doesNotMatch(app.element('impact-profile-status').textContent, /restored/);

  const closed = deferredFile();
  const pending = openFile(app, closed.file);
  await app.element('impact-close').click();
  closed.resolve(await profileFile(contents).arrayBuffer());
  await pending;
  assert.equal(app.element('impact-open-profile').disabled, true);
  assert.doesNotMatch(app.element('impact-profile-status').textContent, /restored/);
});

test('a clear-road profile restores the automatic baseline, candidate, and controls without creating a plan', async () => {
  const input = fixture();
  const source = await ready(input);
  await source.change('impact-filter', 'later');
  await source.change('impact-search', 'job-11-4', 'input');
  await source.change('impact-sort', 'arrival-desc');
  await source.element('impact-save-profile').click();
  const profile = JSON.parse(await downloaded(source));
  assert.deepEqual(profile, {
    format: 'detourlab-comparison-review-profile', version: 2,
    experimentSha256: compareVariants(input, 'market-05', 'market-10').experimentSha256,
    referenceId: null, candidateId: 'market-10', filter: 'later', query: 'job-11-4', sort: 'arrival-desc',
  });
  const recipient = await ready(input);
  await recipient.change('impact-variant', 'market-05');
  await recipient.change('impact-reference', 'market-10');
  const before = [recipient.state.experiment, recipient.state.allResults, recipient.posted.length];
  await openFile(recipient, profileFile(profile));
  assert.deepEqual(controls(recipient), ['', 'market-10', 'later', 'job-11-4', 'arrival-desc']);
  assert.deepEqual(rows(recipient), rows(source));
  assert.equal(recipient.element('impact-download-evidence').disabled, false);
  assert.deepEqual([recipient.state.experiment, recipient.state.allResults, recipient.posted.length], before);
  await openFile(recipient, profileFile({ ...profile, candidateId: 'absent' }));
  assert.match(recipient.element('impact-profile-status').textContent, /not present/);
  assert.deepEqual(controls(recipient), ['', 'market-10', 'later', 'job-11-4', 'arrival-desc']);
});
