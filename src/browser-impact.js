import { copyCompletedResults } from './report-results.js';
import { projectJobOutcomes } from './job-impact.js';
import { canonicalExperiment, EXPERIMENT_LIMITS, parseExperiment } from './experiment.js';
import { decodeFileInput, FILE_INPUT_MAX_BYTES } from './file-input.js';
import {
  BASELINE_EVIDENCE_VERSION, CLEAR_ROAD_REFERENCE_NAME, COMPARISON_EVIDENCE_FORMAT, COMPARISON_EVIDENCE_VERSION, createVariantComparisonReport,
  projectVariantComparison, renderComparisonEvidence, renderVariantComparisonJson, summarizeVariantComparison,
} from './variant-comparison.js';

export const IMPACT_PAGE_SIZE = 20;
const FILTERS = new Map([
  ['changed', job => job.changed],
  ['status', job => job.statusChanged],
  ['timing', job => !job.statusChanged && job.baseline.arrivalS !== job.variant.arrivalS],
  ['later', job => job.arrivalDeltaS !== null && job.arrivalDeltaS > 0],
  ['newly-unreachable', job => job.baseline.status !== 'unreachable' && job.variant.status === 'unreachable'],
  ['recovered', job => job.baseline.status === 'unreachable' && job.variant.status !== 'unreachable'],
  ['newly-late', job => job.baseline.status === 'on-time' && job.variant.status === 'late'],
  ['back-on-time', job => job.baseline.status === 'late' && job.variant.status === 'on-time'],
  ['all', () => true],
]);
const sortValue = new Map([
  ['arrival-desc', job => job.arrivalDeltaS],
  ['candidate-lateness-desc', job => job.variant.delayS],
]);

/**
 * Inspect internal, completed Worker results for an already validated input.
 * Reuse the report boundary and the CLI's exact outcome projection. No routing,
 * timing rounding, acceptance policy or implementation-authenticity claim.
 */
export function createBrowserImpact(experiment, completedResults, variantId, referenceId = null) {
  const simulation = copyCompletedResults(experiment, completedResults);
  const selected = simulation.variants.find(variant => variant.id === variantId);
  if (!selected) throw new Error('Choose a variant from the completed experiment.');
  const reference = referenceId === null ? null : simulation.variants.find(variant => variant.id === referenceId);
  if (referenceId !== null && (!reference || reference === selected)) throw new Error('Choose a distinct reference from the completed experiment.');
  const comparison = reference
    ? { reference: { id: reference.id, name: reference.name }, referenceMetrics: reference.result.metrics,
        ...projectVariantComparison(experiment, reference.result, selected.result) }
    : { baselineMetrics: simulation.baseline.metrics, delta: selected.delta,
        ...projectJobOutcomes(experiment, simulation.baseline, selected.result) };
  return {
    variant: { id: selected.id, name: selected.name },
    variantMetrics: selected.result.metrics,
    ...comparison,
    sameStatusArrivalChanges: comparison.jobs.filter(job => !job.statusChanged && job.baseline.arrivalS !== job.variant.arrivalS).length,
  };
}

const profileFormat = 'detourlab-comparison-review-profile';
export const REVIEW_PROFILE_MAX_BYTES = 2048;
const reviewSearchLimit = 128;

async function sha256(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function fingerprintReviewExperiment(input) {
  if (!globalThis.crypto?.subtle) throw new Error('Review profiles require Web Crypto in a secure browser context.');
  const bytes = new TextEncoder().encode(canonicalExperiment(input));
  if (bytes.byteLength > FILE_INPUT_MAX_BYTES) throw new Error('Canonical experiment must be at most 2 MiB.');
  return sha256(bytes);
}

function normalizedProfile(value) {
  const keys = ['format', 'version', 'experimentSha256', 'referenceId', 'candidateId', 'filter', 'query', 'sort'];
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key)) ||
    value.format !== profileFormat || ![1, 2].includes(value.version)) {
    throw new Error('This is not a supported DetourLab review profile.');
  }
  const safeId = id => typeof id === 'string' && id.length <= EXPERIMENT_LIMITS.idLength &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(id);
  if (typeof value.experimentSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.experimentSha256) ||
    (value.version === 1 ? !safeId(value.referenceId) : value.referenceId !== null) ||
    !safeId(value.candidateId) || value.referenceId === value.candidateId ||
    !FILTERS.has(value.filter) || (value.sort !== 'input' && !sortValue.has(value.sort)) ||
    typeof value.query !== 'string' || value.query.length > reviewSearchLimit ||
    !value.query.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(value.query)) {
    throw new Error('Review profile fields are invalid.');
  }
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

export function renderReviewProfile(selection, experimentSha256) {
  const { referenceId, candidateId, filter, query, sort } = selection;
  const output = JSON.stringify(normalizedProfile({
    // Keep named-pair exports byte-identical and readable by older builds.
    format: profileFormat, version: referenceId === null ? 2 : 1, experimentSha256, referenceId, candidateId, filter, query, sort,
  })) + '\n';
  if (new TextEncoder().encode(output).byteLength > REVIEW_PROFILE_MAX_BYTES) throw new Error('Review profile exceeds 2 KiB.');
  return output;
}

export function parseReviewProfile(bytes) {
  if (bytes.byteLength > REVIEW_PROFILE_MAX_BYTES) throw new Error('Review profile exceeds 2 KiB.');
  const text = decodeFileInput(bytes);
  let decoded;
  try { decoded = JSON.parse(text); }
  catch { throw new Error('Review profile must be valid JSON.'); }
  return normalizedProfile(decoded);
}

/** Serialize an inspector snapshot; verify independently with the CLI. */
export async function createBrowserComparisonEvidence(input, impact) {
  if (!globalThis.crypto?.subtle) throw new Error('Comparison evidence requires Web Crypto in a secure browser context.');
  const canonical = canonicalExperiment(input);
  const bytes = new TextEncoder().encode(canonical);
  if (bytes.byteLength > FILE_INPUT_MAX_BYTES) throw new Error('Canonical experiment must be at most 2 MiB.');
  const experiment = parseExperiment(canonical);
  const reference = impact.reference
    ? { ...impact.reference, metrics: impact.referenceMetrics }
    : { id: null, name: CLEAR_ROAD_REFERENCE_NAME, metrics: impact.baselineMetrics };
  const projection = impact.reference ? impact
    : summarizeVariantComparison(impact, reference.metrics, impact.variantMetrics);
  const report = structuredClone(createVariantComparisonReport(experiment.id, '',
    reference, { ...impact.variant, metrics: impact.variantMetrics }, projection));
  report.experimentSha256 = await sha256(bytes);
  return renderComparisonEvidence({
    format: COMPARISON_EVIDENCE_FORMAT, version: impact.reference ? COMPARISON_EVIDENCE_VERSION : BASELINE_EVIDENCE_VERSION,
    experiment, report: JSON.parse(renderVariantComparisonJson(report)),
  });
}

/**
 * Filter, literal ID search, then stable ordering across every matching row.
 * Numeric orders leave missing values last, even after zero or negative
 * values. Stable ties keep input order. Neither order ranks overall severity.
 * Case folding uses JavaScript toLowerCase, not locale-sensitive collation.
 */
export function selectDeliveryImpact(impact, filter = 'changed', options = {}) {
  const matchesOutcome = FILTERS.get(filter);
  if (!matchesOutcome) throw new Error('Choose a supported delivery filter.');
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Choose supported delivery search options.');
  const { query = '', sort = 'input' } = options;
  if (typeof query !== 'string') throw new Error('Enter delivery search text as a string.');
  if (sort !== 'input' && !sortValue.has(sort)) throw new Error('Choose a supported delivery order.');
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = impact.jobs.filter(matchesOutcome);
  const matches = filtered.filter(job => !normalizedQuery || [job.id, job.vehicleId, job.nodeId]
    .some(id => id.toLowerCase().includes(normalizedQuery)));
  const value = sortValue.get(sort);
  if (value) matches.sort((left, right) => {
    const a = value(left), b = value(right);
    if (a === null) return b === null ? 0 : 1;
    if (b === null) return -1;
    return b - a;
  });
  return { jobs: matches, filter, query: normalizedQuery, sort, filteredJobs: filtered.length,
    totalJobs: impact.summary.totalJobs, matchingJobs: matches.length };
}

/** Project only the requested page, never used for CSV cohort selection. */
export function pageDeliveryImpact(impact, filter = 'changed', requestedPage = 0, options = {}) {
  const selection = selectDeliveryImpact(impact, filter, options);
  const pageCount = Math.ceil(selection.matchingJobs / IMPACT_PAGE_SIZE);
  const pageIndex = Math.max(0, Math.min(Math.max(0, pageCount - 1), Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 0));
  const start = pageIndex * IMPACT_PAGE_SIZE;
  const jobs = selection.jobs.slice(start, start + IMPACT_PAGE_SIZE);
  return { ...selection, jobs, pageIndex, pageCount, from: jobs.length ? start + 1 : 0, to: start + jobs.length };
}
