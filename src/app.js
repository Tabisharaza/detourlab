import { renderImpactSummary } from './impact-summary.js';
import { createExperimentHistory, recordExperimentHistory, selectExperimentHistory, undoExperimentHistory, redoExperimentHistory } from './experiment-history.js';
import { parseReplayBookmark, exportReplayBookmark } from './replay-bookmark.js';
import { createReplayEvents, pageReplayEvents, adjacentReplayEvent } from './replay-events.js';
import { createDemoScenario, createPresets, validateScenario, LIMITS } from './scenario.js';
import { experimentFromScenario, validateExperiment, parseExperiment, scenarioForVariant, exportExperiment, EXPERIMENT_LIMITS } from './experiment.js';
import { createBrowserReview } from './browser-review.js';
import { createBrowserComparisonEvidence, createBrowserImpact, pageDeliveryImpact, selectDeliveryImpact, fingerprintReviewExperiment, parseReviewProfile, renderReviewProfile, REVIEW_PROFILE_MAX_BYTES } from './browser-impact.js';
import { renderJobImpactCohortCsv, renderJobImpactCsv } from './job-impact-csv.js';
import { createCutoffExperiment, normalizeCutoffTimes } from './cutoff-experiment.js';
import { summarizeCutoffResults } from './cutoff-comparison.js';
import { normalizePolicy } from './experiment-report.js';
import { NetworkMap } from './map.js';
import { createTutorialExperiment } from './tutorial.js';
import { decodeFileInput, FILE_INPUT_MAX_BYTES, formatInputError } from './file-input.js';

const $ = (id) => document.getElementById(id);
const node = (tag, text, className) => { const element = document.createElement(tag); if (text !== undefined) element.textContent = text; if (className) element.className = className; return element; };
const clock = (seconds) => { const value = Math.max(0, Math.floor(seconds)); return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`; };
const distanceParts = (meters) => meters < 1000 ? [String(Number(meters.toPrecision(6))), 'm'] : [(meters / 1000).toFixed(1), 'km'];
const distanceText = (meters) => distanceParts(meters).join(' ');
const latenessText = (seconds) => seconds < 60 ? `+${Number(seconds.toPrecision(12))} s` : `+${Math.ceil(seconds / 60)} min`;
function createInitialExperiment() { const experiment = experimentFromScenario(createDemoScenario(42)); experiment.variants[0].name = 'Market Bridge closure'; return experiment; }
const initialExperiment = createInitialExperiment();
const initialScenario = scenarioForVariant(initialExperiment, initialExperiment.variants[0].id);
const state = { experiment: initialExperiment, selectedVariantId: initialExperiment.variants[0].id, allResults: null, scenario: initialScenario, baseline: null, disrupted: null, time: 360, playing: false, speed: 60, selectedVehicle: null, view: 'disruption', editing: false, zoom: 1, pending: true, lessonActive: false, lessonModified: false };
// History contains validated inputs and variant selection only, never results.
let editHistory = createExperimentHistory(state.experiment, state.selectedVariantId);
let historyNotice = 'History starts here.';
let baselineMap;
let namedReplay = null;
let worker;
let revision = 0;
let importRevision = 0;
let pendingReplay = null;
let replayNavigation = 0;
let inspectedReplayEvents = null;
let replayEventsPage = 0;
let replayEventsRenderRevision = 0;
let workerTimeout;
let toastTimeout;
let initial = true;
let lessonBackup = null;
let dialogFocus = null;
let reviewRevision = 0;
let preparedReview = null;
let inspectedImpact = null;
let impactReturn = null, impactReturnListener = null;
let impactRenderRevision = 0;
let impactPage = 0;
let impactProfileRequest = 0;
let cutoffSource = null;
let cutoffWorker = null;
let cutoffRevision = 0;
let cutoffTimeout;
let completedCutoff = null;
const lessonSteps = [
  { id: 'clear', time: 0, story: 'With clear roads, the van takes A → B → C: 200 m and arrival at 20 s, before the 22 s deadline. Its run finishes at 23 s because delivery service takes 3 more seconds.' },
  { id: 'close-at-10', time: 10, story: 'At 10 s the van reaches B. B → C closes at that exact instant, so entry is blocked. It takes A → B → D → C instead: 260 m, arrival at 26 s, and 4 s late. The run finishes at 29 s, including 3 s of service.' },
  { id: 'close-at-11', time: 11, story: 'At 11 s the van is already on B → C: it entered at 10 s. It finishes that edge even though it closes. A → B → C stays 200 m, with arrival at 20 s and no late delivery. The run finishes at 23 s, including 3 s of service.' },
];
let roads = [];
let visibleRoads = [];
let edgesById = new Map();
let roadPairs = new Map();
const map = new NetworkMap($('network-map'), state, {
  onRoad: (edgeId) => { if (state.editing) toggleRoad(edgeId); },
  onVehicle: (id) => { abandonReplayNavigation(); state.selectedVehicle = id; $('vehicle-select').value = id; updateInspector(); },
  onHover: (text, x, y) => { const tip = $('map-tooltip'); tip.hidden = !text; tip.textContent = text; tip.style.left = `${Math.min(x + 12, Math.max(0, map.width - 210))}px`; tip.style.top = `${Math.max(0, y - 38)}px`; },
});

function toast(message, error = false) { const el = $('toast'); el.textContent = message; el.classList.toggle('error', error); el.hidden = false; clearTimeout(toastTimeout); toastTimeout = setTimeout(() => { el.hidden = true; }, error ? 9000 : 4500); }
function setPlaying(value) { state.playing = value; $('play-button').textContent = value ? 'Ⅱ' : '▶'; $('play-button').setAttribute('aria-label', value ? 'Pause simulation' : 'Play simulation'); }
function setTime(value) { state.time = Math.max(0, Math.min(Number($('timeline').max), Number(value))); $('timeline').value = String(Math.floor(state.time)); $('clock-label').textContent = clock(state.time); updateVehicleStatus(); updateReplayEventNavigation(); }
const defaultSplitHelp = 'Same replay time, vehicle selection and zoom in both panes. Select a vehicle in either map; the inspector compares both routes, with status and deliveries for the selected variant. Edit roads only in the selected-variant pane. Cards above show final outcomes, not the current replay instant.';
function setView(view, reference = null) {
  const referenceChanged = namedReplay !== reference;
  namedReplay = reference;
  const layoutChanged = (state.view === 'split') !== (view === 'split');
  state.view = view;
  const split = view === 'split';
  for (const other of ['disruption', 'baseline', 'compare', 'split']) {
    $('view-' + other).classList.toggle('active', other === view);
    $('view-' + other).setAttribute('aria-pressed', String(other === view));
  }
  $('baseline-pane').hidden = !split; $('variant-pane-label').hidden = !split;
  $('split-help').hidden = !split; $('map-panes').classList.toggle('split', split);
  $('map-tooltip').hidden = true;
  if (split && !baselineMap) {
    // Both renderers read the same time, zoom and vehicle directly. The left
    // pane alone substitutes the named reference's actual schedule and ledger.
    const baselineState = new Proxy(state, {
      get(target, key) {
        if (key === 'editing') return false;
        if (key === 'view') return namedReplay ? 'disruption' : 'baseline';
        if (key === 'routeTone') return namedReplay ? 'reference' : undefined;
        if (key === 'scenario' && namedReplay) return namedReplay.scenario;
        if (key === 'disrupted' && namedReplay) return namedReplay.result;
        return target[key];
      },
      set: () => { throw new Error('Reference pane state is read-only.'); },
    });
    baselineMap = new NetworkMap($('baseline-map'), baselineState, {
      onRoad: () => {}, onHover: () => {},
      onVehicle: id => { abandonReplayNavigation(); state.selectedVehicle = id; $('vehicle-select').value = id; updateInspector(); },
    });
  }
  updateReplayLabels();
  // Clear old hit targets before the next frame after a layout or source change.
  for (const renderer of [map, baselineMap].filter(Boolean)) {
    if (layoutChanged || referenceChanged) { renderer.vehiclePoints = []; renderer.edgePoints = []; renderer.resize(); renderer.invalidate(); }
    else renderer.invalidateFrame();
  }
  if (referenceChanged) { updateInspector(); updateReplayAvailability(); }
}
function updateReplayLabels() {
  const referenceLabel = namedReplay ? impactPlanLabel(namedReplay.plan) : 'Clear-road baseline';
  const candidateLabel = namedReplay ? impactPlanLabel(activeVariant()) : activeVariant().name;
  if (!namedReplay && document.activeElement === $('exit-named-replay')) focusFirst([$('view-' + state.view)]);
  $('named-replay-controls').hidden = !namedReplay;
  $('split-help').textContent = namedReplay
    ? 'Both plans use the same clock, vehicle and zoom. Compare routes and scheduled closures below. Final fleet cards above still compare the candidate with clear roads.'
    : defaultSplitHelp;
  $('baseline-pane-label').textContent = namedReplay ? `Reference: ${referenceLabel}` : referenceLabel;
  $('baseline-pane-label').title = $('baseline-pane-label').textContent;
  $('variant-pane-label').textContent = `${namedReplay ? 'Candidate' : 'Selected variant'}: ${candidateLabel}`;
  $('variant-pane-label').title = $('variant-pane-label').textContent;
  $('baseline-map').setAttribute('aria-label', `${namedReplay ? 'Reference: ' : ''}${referenceLabel} at the shared replay time. Use the vehicle selector for keyboard access.`);
  $('network-map').setAttribute('aria-label', namedReplay
    ? `Candidate: ${candidateLabel} at the shared replay time. Use the vehicle selector for keyboard access.`
    : 'Synthetic district map showing roads, selected route, active closures, and simulated vehicles. All controls are also available outside this map.');
  $('legend-reference').textContent = namedReplay ? 'Reference route' : 'Baseline route';
  $('legend-candidate').textContent = namedReplay ? 'Candidate route' : 'Disrupted route';
  $('route-reference-label').textContent = namedReplay ? 'REFERENCE' : 'BASELINE';
  $('route-candidate-label').textContent = namedReplay ? 'CANDIDATE' : 'DISRUPTED';
  const closures = state.scenario.closures;
  const scheduleLabel = closures.length > 1 ? `${closures.length} scheduled closure events` : closures.length ? `Closure starts at ${clock(closures[0].atS)}` : 'Control run · no closures';
  $('event-label').textContent = namedReplay ? `Candidate · ${scheduleLabel}` : scheduleLabel;
}
function setEditing(value) { state.editing = value; $('edit-roads').setAttribute('aria-pressed', String(value)); $('map-help').textContent = value ? 'Click a road to edit the selected direction in this variant' : 'Click a vehicle to inspect its route'; }
function closedIds() { return new Set(state.scenario.closures.flatMap(closure => closure.edgeIds)); }
function closureAt() { return Number($('closure-time').value); }
function pairsFor(id) { const edge = edgesById.get(id); return edge ? roadPairs.get([edge.from, edge.to].sort().join('|')) || [] : []; }
function roadEditIds(id, forceReopen = false) {
  const edge = edgesById.get(id); if (!edge) return [];
  const direction = $('road-direction').value || 'both';
  return forceReopen || direction === 'both' ? pairsFor(id) : direction === 'forward' ? [id] : pairsFor(id).filter(edgeId => { const item = edgesById.get(edgeId); return item.from === edge.to && item.to === edge.from; });
}
function activeVariant() { return state.experiment.variants.find(variant => variant.id === state.selectedVariantId); }
function updateHistory() {
  const undo = $('undo-edit'), redo = $('redo-edit'), focused = document.activeElement;
  const undoLabel = editHistory.undo.length ? editHistory.current.label : null;
  const redoLabel = editHistory.redo.at(-1)?.label;
  undo.disabled = state.lessonActive || !undoLabel;
  redo.disabled = state.lessonActive || !redoLabel;
  for (const [button, action, label] of [[undo, 'Undo', undoLabel], [redo, 'Redo', redoLabel]]) {
    button.setAttribute('aria-label', label && !state.lessonActive ? `${action}: ${label}` : action);
    button.title = label && !state.lessonActive ? `${action}: ${label}` : `${action} unavailable`;
  }
  const message = state.lessonActive ? 'History paused for this lesson. Return to use your experiment’s edits.' : `${historyNotice} ${editHistory.undo.length} undo · ${editHistory.redo.length} redo.`;
  if ($('history-status').textContent !== message) $('history-status').textContent = message;
  if ([undo, redo].includes(focused) && focused.disabled) focusFirst(state.lessonActive ? [$('return-experiment'), $('variant-select')] : [undo, redo, $('variant-select')]);
}
function restoreEdit(direction) {
  if (state.lessonActive) return;
  const restored = direction === 'undo' ? undoExperimentHistory(editHistory) : redoExperimentHistory(editHistory);
  if (!restored) return;
  // A later history action wins over every asynchronous import or perspective.
  importRevision += 1; abandonReplayNavigation(); setPlaying(false);
  editHistory = restored.history;
  historyNotice = `${direction === 'undo' ? 'Undid' : 'Redid'} ${restored.label}.`;
  state.experiment = restored.experiment; state.selectedVariantId = restored.selectedId;
  state.scenario = scenarioForVariant(state.experiment, state.selectedVariantId);
  // Graph and demand cannot change within this history boundary. Keep the
  // current view, zoom, road picker and native controls while recomputing.
  updateControls(); compute();
}
function changedExperiment(experiment, selectedId = state.selectedVariantId, label = 'Edit experiment') {
  let validated;
  let nextHistory;
  try {
    validated = validateExperiment(experiment);
    if (!validated.variants.some(variant => variant.id === selectedId)) throw new Error('Choose a valid variant.');
    // Lesson actions retain their existing narrative-reset behavior, even for
    // unchanged inputs. They never enter the preserved parent history.
    if (!state.lessonActive) {
      nextHistory = recordExperimentHistory(editHistory, validated, selectedId, label);
      if (nextHistory === editHistory) return true;
    }
  } catch (error) { toast(`Change rejected. ${formatInputError(error)}`, true); return false; }
  importRevision += 1;
  if (!state.lessonActive) { editHistory = nextHistory; historyNotice = `${label}.`; }
  state.experiment = validated;
  if (state.lessonActive) state.lessonModified = true;
  state.selectedVariantId = selectedId;
  state.scenario = scenarioForVariant(state.experiment, selectedId);
  updateControls(); compute(); return true;
}
function replaceClosures(closures, label = 'Change road closure') {
  return changedExperiment({ ...state.experiment, variants: state.experiment.variants.map(variant => variant.id === state.selectedVariantId ? { ...variant, closures } : variant) }, state.selectedVariantId, label);
}
function setClosures(ids, label, atS = closureAt()) {
  const edgeIds = [...new Set(ids)].sort();
  replaceClosures(edgeIds.length ? [{ id: 'interactive-closure', edgeIds, atS }] : [], label);
}
function toggleRoad(id, forceReopen = false) {
  if (!id) return;
  const closed = closedIds();
  const pairs = roadEditIds(id, forceReopen);
  if (!pairs.length) { toast('This segment has no reverse edge. Choose its listed direction.'); return; }
  const removing = forceReopen || pairs.every(value => closed.has(value));
  const closures = state.scenario.closures.map(closure => ({ ...closure, edgeIds: closure.edgeIds.filter(edgeId => !pairs.includes(edgeId)) })).filter(closure => closure.edgeIds.length);
  if (!removing) {
    let closureId = 'road-edit', counter = 1;
    while (closures.some(closure => closure.id === closureId)) closureId = `road-edit-${counter++}`;
    closures.push({ id: closureId, edgeIds: pairs, atS: closureAt() });
  }
  replaceClosures(closures);
}
function selectVariant(id) {
  if (!state.experiment.variants.some(variant => variant.id === id)) return;
  if (id !== state.selectedVariantId) {
    clearImpactReturn();
    if (namedReplay) setView(state.view);
  }
  abandonReplayNavigation();
  importRevision += 1;
  if (!state.lessonActive) editHistory = selectExperimentHistory(editHistory, id);
  state.selectedVariantId = id; state.scenario = scenarioForVariant(state.experiment, id);
  updateControls(); showSelectedResult();
}
function updateControlList(region, records, render, fallback, keyFor = record => record.id) {
  const active = document.activeElement;
  const controls = () => [...region.querySelectorAll('button, input, select, textarea')].filter(control => control.tagName === active?.tagName);
  const index = controls().indexOf(active);
  const key = [...region.children].find(child => child.contains(active))?.dataset.controlKey;
  const existing = new Map([...region.children].map(child => [child.dataset.controlKey, child]));
  const children = records.map((record, position) => {
    const key = keyFor(record), child = render(record, existing.get(key), position);
    child.dataset.controlKey = key; return child;
  });
  const retained = new Set(children);
  for (const child of [...region.children]) if (!retained.has(child)) child.remove();
  // Keep surviving native controls in place. Replacing even the same input node
  // can interrupt a change event's native Tab/blur destination.
  children.forEach((child, position) => { if (region.children[position] !== child) region.insertBefore(child, region.children[position] ?? null); });
  if (index < 0 || document.activeElement === active && canFocus(active)) return;
  const current = document.activeElement;
  if (current !== active && current !== document.body && current !== document.documentElement && canFocus(current)) return;
  const candidates = controls(), sameRecord = children.find(child => child.dataset.controlKey === key);
  // After deletion, retain the action at the next row, or the previous last row.
  focusFirst([candidates.find(control => sameRecord?.contains(control)), ...candidates.slice(index), ...candidates.slice(0, index).reverse(), fallback]);
}
function updateVariants(preserveName = false) {
  updateCutoffAvailability();
  $('experiment-name').textContent = state.experiment.name;
  $('variant-select').replaceChildren(...state.experiment.variants.map(variant => { const option = node('option', variant.name); option.value = variant.id; return option; }));
  $('variant-select').value = state.selectedVariantId;
  if (!preserveName) $('variant-name').value = activeVariant().name;
  $('variant-limit').textContent = `${state.experiment.variants.length} / ${EXPERIMENT_LIMITS.maxVariants} variants · edits stay independent`;
  const focusedAction = document.activeElement;
  $('duplicate-variant').disabled = state.experiment.variants.length >= EXPERIMENT_LIMITS.maxVariants;
  $('delete-variant').disabled = state.experiment.variants.length <= EXPERIMENT_LIMITS.minVariants;
  if ([$('duplicate-variant'), $('delete-variant')].includes(focusedAction) && focusedAction.disabled) focusFirst([$('variant-select')]);
  updateControlList($('variant-results'), state.experiment.variants, (variant, button) => {
    const result = state.allResults?.variants.find(item => item.id === variant.id);
    if (!button) { button = node('button', undefined, 'variant-result'); button.addEventListener('click', () => selectVariant(variant.id)); }
    button.dataset.variant = variant.id; button.classList.toggle('active', variant.id === state.selectedVariantId); button.setAttribute('aria-pressed', String(variant.id === state.selectedVariantId));
    button.classList.remove('has-skips'); button.replaceChildren(node('strong', variant.name));
    const numbers = node('div');
    if (result) {
      const metrics = result.result.metrics;
      numbers.append(node('span', distanceText(metrics.distanceM)), node('span', `${metrics.lateJobs} late`), node('span', `${metrics.unreachableJobs} unreachable`));
      const skipped = metrics.unreachableJobs > state.allResults.baseline.metrics.unreachableJobs;
      button.classList.toggle('has-skips', skipped);
      button.append(numbers, node('small', skipped ? `${metrics.completedJobs}/${metrics.totalJobs} completed · skipped work reduces distance` : `${result.delta.extraDistancePct > 0 ? '+' : ''}${result.delta.extraDistancePct.toFixed(1)}% distance · ${metrics.completedJobs}/${metrics.totalJobs} completed`));
    } else { numbers.append(node('span', state.pending ? 'Calculating…' : 'Run to compare')); button.append(numbers); }
    return button;
  }, $('variant-select'));
}
function updateEvents() {
  const edgeMap = new Map(state.scenario.edges.map(edge => [edge.id, edge]));
  updateControlList($('event-list'), state.scenario.closures, (closure, row) => {
    if (!row) {
      row = node('div', undefined, 'event-row');
      const variantId = state.selectedVariantId, closureId = closure.id;
      const controls = node('div', undefined, 'event-edit'), label = node('label', 'Start (sec)'), input = node('input'), remove = node('button', 'Remove');
      input.type = 'number'; input.min = '0'; input.max = String(LIMITS.maxTimeS); input.step = 'any';
      input.addEventListener('change', () => {
        if (state.selectedVariantId !== variantId) return;
        const current = state.scenario.closures.find(item => item.id === closureId); if (!current) return;
        const atS = Number(input.value);
        if (input.value.trim() === '' || !Number.isFinite(atS) || atS < 0 || atS > LIMITS.maxTimeS) { input.value = String(current.atS); toast('Enter a closure time from 0 to 604800 seconds.', true); return; }
        if (!replaceClosures(state.scenario.closures.map(item => item.id === closureId ? { ...item, atS } : item), 'Change closure time')) input.value = String(current.atS);
      });
      remove.addEventListener('click', () => { if (state.selectedVariantId === variantId) replaceClosures(state.scenario.closures.filter(item => item.id !== closureId), 'Remove closure'); });
      controls.append(label, input, remove); row.append(node('strong'), node('small'), controls);
    }
    const roads = [...new Set(closure.edgeIds.map(id => edgeMap.get(id).roadName))];
    const [title, detail, controls] = row.children, [, input, remove] = controls.children;
    title.textContent = roads.join(', '); detail.textContent = `${closure.edgeIds.length} directed edges · ${closure.id}`;
    input.value = String(closure.atS); input.setAttribute('aria-label', `Start time in seconds for ${closure.id}`);
    remove.setAttribute('aria-label', `Remove closure event ${closure.id}`); return row;
  }, roadPickerFocusTarget(), closure => JSON.stringify([state.selectedVariantId, closure.id]));
}

function makeRoads() {
  const seen = new Set(); roads = []; edgesById = new Map(state.scenario.edges.map(edge => [edge.id, edge])); roadPairs = new Map();
  for (const edge of state.scenario.edges) { const key = [edge.from, edge.to].sort().join('|'); if (!roadPairs.has(key)) roadPairs.set(key, []); roadPairs.get(key).push(edge.id); }
  for (const edge of state.scenario.edges) { const key = [edge.from, edge.to].sort().join('|'); if (seen.has(key)) continue; seen.add(key); roads.push(edge); }
  roads.sort((a, b) => Number(b.id.startsWith('bridge')) - Number(a.id.startsWith('bridge')) || a.roadName.localeCompare(b.roadName) || a.id.localeCompare(b.id));
  $('road-select').replaceChildren(); visibleRoads = [];
  filterRoads();
}

function roadPickerFocusTarget() { return $('road-select').disabled ? $('road-search') : $('road-select'); }
function selectedRoad() { return visibleRoads.find(edge => edge.id === $('road-select').value); }
function filterRoads(preferredId = $('road-select').value) {
  const query = $('road-search').value.trim().toLowerCase();
  const matches = roads.filter(edge => [edge.roadName, edge.from, edge.to, edge.id].some(value => value.toLowerCase().includes(query)));
  // Preserve the native select and its options when the visible list is unchanged.
  if (matches.length !== visibleRoads.length || matches.some((edge, index) => edge !== visibleRoads[index])) {
    $('road-select').replaceChildren(...matches.map(edge => { const option = node('option', `${edge.roadName} · ${edge.from} → ${edge.to} · ${edge.id}`); option.value = edge.id; return option; }));
  }
  visibleRoads = matches;
  $('road-select').value = matches.some(edge => edge.id === preferredId) ? preferredId : matches[0]?.id ?? '';
  $('road-select').disabled = !matches.length;
  const countText = !roads.length ? 'No road segments in this graph.' : matches.length ? `${matches.length} of ${roads.length} road segments shown.` : `No matching roads. 0 of ${roads.length} road segments shown. Clear search to show all roads.`;
  if ($('road-results-count').textContent !== countText) $('road-results-count').textContent = countText;
  updateRoadDetails();
}
function updateRoadDetails() {
  const edge = selectedRoad(), variant = activeVariant();
  $('toggle-road').disabled = !edge;
  if (!edge) {
    $('road-selection-detail').textContent = `No road selected. Variant: ${variant.name} (${variant.id}). Road toggle is unavailable.`;
    return;
  }
  // Each edge is governed by its earliest scheduled closure. Keep this summary
  // bounded even when imported events repeat an edge or the pair has parallels.
  const cutoffs = new Map();
  for (const closure of state.scenario.closures) for (const id of closure.edgeIds) cutoffs.set(id, Math.min(cutoffs.get(id) ?? Infinity, closure.atS));
  const time = seconds => `${seconds} s`;
  const status = ids => {
    const times = ids.filter(id => cutoffs.has(id)).map(id => cutoffs.get(id));
    const count = `${ids.length} ${ids.length === 1 ? 'edge' : 'edges'}`;
    if (!times.length) return `${count}, no scheduled closures`;
    const first = Math.min(...times), last = Math.max(...times);
    return `${count}, ${times.length} scheduled; ${first === last ? 'cutoff ' + time(first) : 'earliest cutoff ' + time(first) + ', latest ' + time(last)}`;
  };
  const pair = pairsFor(edge.id), reverse = pair.filter(id => { const other = edgesById.get(id); return other.from === edge.to && other.to === edge.from; });
  const reverseIds = new Set(reverse), parallel = pair.filter(id => id !== edge.id && !reverseIds.has(id));
  const targets = roadEditIds(edge.id), closed = closedIds(), direction = $('road-direction').value || 'both';
  const directionName = direction === 'both' ? 'Both directions' : direction === 'forward' ? 'Listed direction only (representative edge)' : 'Reverse direction only';
  const targetCount = `${targets.length} directed ${targets.length === 1 ? 'edge' : 'edges'}`;
  const action = !targets.length ? 'No reverse edge; toggle changes nothing.' : targets.every(id => closed.has(id)) ? `Next toggle removes scheduled closures from ${targetCount}.` : `Next toggle closes all ${targetCount} at ${time(closureAt())}, replacing their cutoffs.`;
  $('road-selection-detail').textContent = [
    `Selected: ${edge.roadName}. Variant: ${variant.name} (${variant.id}).`,
    `Listed ${edge.from} → ${edge.to} (${edge.id}): ${cutoffs.has(edge.id) ? 'scheduled cutoff ' + time(cutoffs.get(edge.id)) : 'no scheduled closure'}.`,
    ...(parallel.length ? [`Other listed-direction edges: ${status(parallel)}.`] : []),
    `Reverse ${edge.to} → ${edge.from}: ${reverse.length ? status(reverse) : 'no reverse edge (one-way)'}.`,
    `${directionName}. ${action} New-closure cutoff: ${time(closureAt())}.`,
    'Schedule status is independent of replay time.',
  ].join(' ');
}
function updateControls() {
  const scenario = state.scenario;
  updateReplayLabels();
  $('scene-name').textContent = scenario.name;
  $('map-scene-title').textContent = `${scenario.name.toUpperCase()} / EXPERIMENT VIEW`;
  $('map-watermark-name').textContent = scenario.name.toUpperCase();
  $('seed-label').textContent = `seed ${scenario.seed}`;
  $('scenario-hash').textContent = `Scenario v${scenario.version} · seed ${scenario.seed}`;
  $('network-description').textContent = `${scenario.nodes.length} junctions · ${scenario.vehicles.length} vehicles · ${scenario.jobs.length} deliveries`;
  $('closure-time-label').textContent = clock(closureAt());
  $('closure-time').max = '1800';
  const closed = closedIds();
  $('closure-count').textContent = String(roads.filter(edge => pairsFor(edge.id).some(id => closed.has(id))).length);
  const presets = createPresets(scenario).filter(preset => preset.id === 'clear' || preset.edgeIds.length > 0);
  updateControlList($('preset-list'), presets, (preset, button, index) => {
    if (!button) {
      button = node('button', undefined, 'preset'); button.dataset.preset = preset.id;
      button.addEventListener('click', () => { const current = createPresets(state.scenario).find(item => item.id === button.dataset.preset); if (current) setClosures(current.edgeIds, `Apply ${current.name}`); });
    }
    const active = preset.edgeIds.length === closed.size && preset.edgeIds.every(id => closed.has(id)); button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active));
    const names = { central: ['Bridge works', 'A busy crossing goes offline'], 'all-bridges': ['River cut', 'Three crossings. One hard limit.'], clear: ['Clear roads', 'The unchanged control run'] };
    const [name, detail] = names[preset.id] ?? [preset.name, preset.description];
    const text = node('div'); text.append(node('strong', name), node('small', detail)); button.replaceChildren(node('span', ['⌁','⊘','↗'][index] ?? '◇', 'preset-icon'), text); button.title = preset.description; return button;
  }, roadPickerFocusTarget());
  const closedRoads = roads.filter(edge => pairsFor(edge.id).some(id => closed.has(id)));
  updateControlList($('closed-roads'), closedRoads, (edge, button) => {
    if (!button) { button = node('button', undefined, 'closure-chip'); button.addEventListener('click', () => toggleRoad(edge.id, true)); }
    button.textContent = `${edge.roadName} ×`; button.title = `Reopen ${edge.roadName}, ${edge.from} to ${edge.to}`; button.setAttribute('aria-label', button.title); return button;
  }, roadPickerFocusTarget());
  updateVariants(); updateEvents(); updateLesson(); updateHistory(); updateRoadDetails(); map.invalidate();
}
function clearResults() {
  if (pendingReplay) $('replay-status').textContent = 'Replay restore canceled because the run or experiment changed.';
  pendingReplay = null; updateReplayAvailability();
  invalidateReview();
  invalidateImpact();
  if (namedReplay) setView(state.view);
  updateReplayEvents();
  for (const id of ['distance', 'late', 'unreachable']) { $(id + '-value').textContent = '—'; $(id + '-delta').textContent = 'Calculating…'; $(id + '-baseline').textContent = ''; }
  for (const id of ['route-baseline-distance', 'route-scenario-distance', 'route-baseline-time', 'route-scenario-time']) $(id).textContent = '—';
  $('route-reason').textContent = 'Calculating this experiment. No previous results are shown.';
  $('route-path').textContent = ''; $('route-path').hidden = true;
  $('job-list').replaceChildren(); $('job-count').textContent = ''; $('vehicle-status').textContent = 'Calculating…';
}
function computationFailed(message) {
  if (pendingReplay) $('replay-status').textContent = 'Replay computation failed. Saved perspective was not restored; run again to retry.';
  state.pending = false; pendingReplay = null; updateReplayAvailability(); updateReplayEvents();
  for (const id of ['distance', 'late', 'unreachable']) $(id + '-delta').textContent = 'Unavailable';
  $('route-reason').textContent = message; $('status-line').parentElement.setAttribute('aria-busy', 'false');
}
function hideCancelRun() {
  const cancel = $('cancel-run');
  // Hand off before hiding the focused button, without reclaiming newer focus.
  if (document.activeElement === cancel) focusFirst([$('run-experiment')]);
  cancel.hidden = true;
}
function cancelComputation(message = 'Run canceled. Your variants are preserved.') {
  revision += 1; clearTimeout(workerTimeout); worker?.terminate(); worker = null; state.pending = false; setPlaying(false);
  state.allResults = null; state.baseline = null; state.disrupted = null; clearResults(); computationFailed(message);
  $('status-line').textContent = message; $('comparison-status').textContent = message; hideCancelRun(); updateVariants(true); map.invalidateFrame();
}
function showSelectedResult() {
  const selected = state.allResults?.variants.find(variant => variant.id === state.selectedVariantId);
  if (!selected) { state.baseline = null; state.disrupted = null; updateReplayEvents(); map.invalidateFrame(); return; }
  state.baseline = state.allResults.baseline; state.disrupted = selected.result;
  if (!state.selectedVehicle || !state.disrupted.vehicles.some(vehicle => vehicle.id === state.selectedVehicle)) state.selectedVehicle = state.disrupted.vehicles[0]?.id ?? null;
  $('vehicle-select').replaceChildren(...state.disrupted.vehicles.map(vehicle => { const option = node('option', `${vehicle.id.toUpperCase()} · ${vehicle.jobs.length} deliveries`); option.value = vehicle.id; return option; }));
  $('vehicle-select').value = state.selectedVehicle;
  // Scheduled closures are inspectable even after the fleet has finished. Keep
  // one horizon for every variant and both panes, without changing result data.
  const lastClosure = state.experiment.variants.reduce((maximum, variant) => variant.closures.reduce((atS, closure) => Math.max(atS, closure.atS), maximum), 0);
  const duration = Math.max(state.baseline.durationS, ...state.allResults.variants.map(variant => variant.result.durationS), lastClosure, 1);
  $('timeline').max = String(duration); $('duration-label').textContent = clock(duration); setTime(Math.min(state.time, duration));
  updateMetrics(); updateInspector(); updateVariants(true); updateImpactSelection(); map.invalidateFrame();
}
function compute() {
  invalidateCutoff();
  const id = ++revision;
  clearTimeout(workerTimeout); worker?.terminate();
  state.pending = true; state.allResults = null; state.baseline = null; state.disrupted = null; clearResults(); updateVariants(true);
  $('status-line').textContent = 'Calculating one baseline and all independent variants…';
  $('comparison-status').textContent = `Running ${state.experiment.variants.length} variants with identical network and demand…`;
  $('status-line').parentElement.setAttribute('aria-busy', 'true'); $('cancel-run').hidden = false;
  let currentWorker;
  try { currentWorker = new Worker(new URL('./simulation-worker.js', import.meta.url), { type: 'module' }); }
  catch (error) { cancelComputation('The simulation worker could not start. Use a modern browser and an HTTP origin.'); toast(error.message || 'Worker unavailable', true); return; }
  worker = currentWorker;
  currentWorker.onmessage = ({ data }) => {
    if (id !== revision || data.id !== revision || worker !== currentWorker) return;
    clearTimeout(workerTimeout); state.pending = false; $('status-line').parentElement.setAttribute('aria-busy', 'false'); hideCancelRun();
    currentWorker.terminate(); if (worker === currentWorker) worker = null;
    if (data.error) { computationFailed(data.error); toast(`The experiment could not run: ${data.error}`, true); $('status-line').textContent = 'Experiment failed. Edit or import a smaller experiment.'; $('comparison-status').textContent = 'No partial results shown. ' + data.error; updateVariants(true); return; }
    state.allResults = { baseline: data.baseline, variants: data.variants }; showSelectedResult(); restoreReplay(id); updateReplayAvailability(); updateReviewAvailability(); updateImpactAvailability();
    $('status-line').textContent = `${state.scenario.jobs.length} shared orders · ${state.experiment.variants.length} variants · synchronized replay`;
    $('comparison-status').textContent = `Open-network baseline: ${distanceText(data.baseline.metrics.distanceM)}, ${data.baseline.metrics.lateJobs} late, ${data.baseline.metrics.unreachableJobs} unreachable. Cards show final modeled outcomes.`;
    if (initial) { initial = false; document.documentElement.dataset.ready = 'true'; }
    document.documentElement.dataset.revision = String(revision);
  };
  currentWorker.onerror = (event) => { if (id !== revision || worker !== currentWorker) return; cancelComputation('Simulation worker failed. Run again to retry.'); toast(event.message || 'Worker error', true); };
  currentWorker.postMessage({ id, experiment: state.experiment });
  workerTimeout = setTimeout(() => { if (id === revision) { cancelComputation('Calculation stopped after the 30-second safety limit.'); toast('Try fewer variants, smaller networks or fewer closure events.', true); } }, 30000);
}

function metric(id, value, unit, base, delta, suffix) {
  $(id + '-value').replaceChildren(document.createTextNode(String(value)), ...(unit ? [node('small', unit)] : []));
  const element = $(id + '-delta'); element.textContent = delta === 0 ? 'No change' : `${delta > 0 ? '+' : ''}${delta}${suffix}`; element.classList.toggle('good', delta <= 0);
  $(id + '-baseline').textContent = `BASE ${base}`;
}
function updateMetrics() {
  const a = state.baseline.metrics, b = state.disrupted.metrics;
  const percentage = a.distanceM ? Math.round((b.distanceM - a.distanceM) / a.distanceM * 100) : 0;
  const [distance, unit] = distanceParts(b.distanceM);
  metric('distance', distance, unit, distanceText(a.distanceM), percentage, '% vs baseline');
  metric('late', b.lateJobs, `/ ${b.totalJobs}`, a.lateJobs, b.lateJobs - a.lateJobs, ' deliveries');
  metric('unreachable', b.unreachableJobs, 'stops', a.unreachableJobs, b.unreachableJobs - a.unreachableJobs, ' unreachable');
  $('distance-value').closest('.metric-card').title = 'Final traveled fleet distance. With unreachable stops, a shorter distance may reflect skipped work rather than improvement.';
  if (b.unreachableJobs > a.unreachableJobs && percentage < 0) { $('distance-delta').textContent = `${percentage}% · some stops skipped`; $('distance-delta').classList.remove('good'); }
}
function updateVehicleStatus() {
  if (!state.disrupted) return;
  const vehicle = state.disrupted.vehicles.find(v => v.id === state.selectedVehicle); if (!vehicle) return;
  const source = state.scenario.vehicles.find(v => v.id === vehicle.id);
  const completed = vehicle.jobs.filter(job => job.completedS !== null && job.completedS <= state.time).length;
  $('vehicle-status').textContent = state.time < source.startTimeS ? 'Waiting for dispatch' : state.time >= vehicle.finishS ? 'Run finished' : `${completed} / ${vehicle.jobs.length} stops completed`;
}
function updateInspector() {
  updateReplayEvents();
  if (!state.disrupted || !state.selectedVehicle) return;
  const vehicle = state.disrupted.vehicles.find(v => v.id === state.selectedVehicle);
  const base = (namedReplay?.result ?? state.baseline).vehicles.find(v => v.id === state.selectedVehicle); if (!vehicle || !base) return;
  $('vehicle-name').textContent = vehicle.id.toUpperCase();
  $('route-baseline-distance').textContent = distanceText(base.distanceM); $('route-scenario-distance').textContent = distanceText(vehicle.distanceM);
  const start = state.scenario.vehicles.find(v => v.id === vehicle.id).startTimeS;
  $('route-baseline-time').textContent = `${clock(base.finishS - start)} elapsed`; $('route-scenario-time').textContent = `${clock(vehicle.finishS - start)} elapsed`;
  const unreachable = vehicle.jobs.filter(job => job.status === 'unreachable').length;
  const difference = vehicle.distanceM - base.distanceM;
  const reroutes = vehicle.reroutes ?? [];
  const changed = vehicle.segments.some((seg, i) => seg.edgeId !== base.segments[i]?.edgeId) || vehicle.segments.length !== base.segments.length;
  let reason = 'This vehicle keeps its original route. The selected closure does not change the shortest available path at its arrival times.';
  if (!state.scenario.closures.length) reason = 'All roads remain open. Both runs use identical demand, dispatch times, and delivery order, so their results match.';
  else if (unreachable) reason = `${unreachable} assigned ${unreachable === 1 ? 'stop is' : 'stops are'} disconnected when this vehicle tries to route there. Each is recorded as unreachable; the vehicle stays at its current junction and tries the next stop.`;
  else if (changed) reason = `${reroutes.length} routing ${reroutes.length === 1 ? 'decision' : 'decisions'} changed after a closure. ${difference > 0 ? `${distanceText(difference)} of extra travel` : 'A different path'} connects the same stops in the same order. Roads already entered are completed before rerouting.`;
  if (namedReplay) reason = `${impactPlanLabel(namedReplay.plan)} → ${impactPlanLabel(activeVariant())}: ${changed ? 'different recorded vehicle paths' : 'same recorded edge sequence'}. Status, path details and stop outcomes below are for the candidate plan.`;
  $('route-reason').textContent = reason;
  $('route-path').hidden = state.scenario.nodes.length > 12;
  if (!$('route-path').hidden) {
    const segments = vehicle.segments.slice(0, 24);
    const path = segments.length ? [segments[0].from, ...segments.map(segment => segment.to)] : [state.scenario.vehicles.find(item => item.id === vehicle.id).startNode];
    $('route-path').textContent = `Computed path: ${path.join(' → ')}${vehicle.segments.length > segments.length ? ' → …' : ''}`;
  } else $('route-path').textContent = '';
  $('job-count').textContent = `${vehicle.jobs.length} STOPS · FINAL OUTCOMES`;
  $('job-list').replaceChildren(...vehicle.jobs.map((job, index) => {
    const item = node('li', undefined, `job-item ${job.status === 'on-time' ? 'done' : job.status}`);
    const row = node('div'); row.append(node('strong', `Stop ${String(index + 1).padStart(2, '0')}`), node('small', job.status === 'unreachable' ? 'NO PATH' : job.status === 'late' ? latenessText(job.arrivalS - job.dueTimeS) : 'ON TIME'));
    item.append(row, node('p', job.status === 'unreachable' ? `Due ${clock(job.dueTimeS)} · skipped` : `Arrived ${clock(job.arrivalS)} · due ${clock(job.dueTimeS)}`)); return item;
  }));
  updateVehicleStatus(); map.invalidateFrame();
}
// The projection is tied to completed result identities, never to animation
// frames. Paging materializes at most 20 records; time changes only seek the
// adjacent event in the cached index and update the small navigation controls.
function replayEventsAreCurrent(context = inspectedReplayEvents) {
  return Boolean(context && !state.pending && context.results === state.allResults && context.experiment === state.experiment && context.scenario === state.scenario && context.variantId === state.selectedVariantId && context.vehicleId === state.selectedVehicle && context.reference === namedReplay);
}
function replayEventSource(event, context) {
  if (context.reference) {
    const isReference = event.run === 'reference' || event.run === 'reference-schedule';
    const label = isReference ? 'Reference' : 'Candidate';
    const plan = isReference ? context.index.reference : context.index.variant;
    return `${label}${event.category === 'closures' ? ' schedule' : ''} · ${impactPlanLabel(plan)}`;
  }
  return event.run === 'baseline' ? 'Clear-road baseline' : `${event.run === 'schedule' ? 'Variant schedule' : 'Variant'} · ${context.index.variant.name}`;
}
function replayEventFocusFallback() { return [$('replay-events-filter'), $('vehicle-select'), $('run-experiment')]; }
function updateReplayEventNavigation() {
  const previous = $('replay-events-previous'), next = $('replay-events-next'), focused = document.activeElement;
  const current = replayEventsAreCurrent(), filter = $('replay-events-filter').value || 'all';
  for (const [direction, button] of [['previous', previous], ['next', next]]) {
    const event = current ? adjacentReplayEvent(inspectedReplayEvents.index, state.time, direction, filter) : null;
    button.disabled = !event;
    const label = event ? `${direction === 'previous' ? 'Previous' : 'Next'} event at ${event.atS} s` : `No ${direction} event`;
    if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
  }
  const time = `Shared replay time: ${state.time} s`;
  if ($('replay-events-time').textContent !== time) $('replay-events-time').textContent = time;
  if ((focused === previous || focused === next) && focused.disabled) focusFirst([previous, next, ...replayEventFocusFallback()]);
}
function jumpToReplayEvent(context, event) {
  if (!replayEventsAreCurrent(context) || inspectedReplayEvents !== context || !event) return;
  abandonReplayNavigation(); setPlaying(false); setTime(event.atS);
  map.invalidateFrame(); baselineMap?.invalidateFrame();
  $('replay-events-announcement').textContent = `Paused at ${event.atS} s. ${replayEventSource(event, context)}: ${event.label}. Both map panes use this exact time.`;
}
function renderReplayEventsPage() {
  if (!replayEventsAreCurrent()) return;
  const context = inspectedReplayEvents, renderRevision = ++replayEventsRenderRevision;
  const page = pageReplayEvents(context.index, $('replay-events-filter').value || 'all', replayEventsPage);
  replayEventsPage = page.pageIndex;
  const list = $('replay-events-list'), focused = document.activeElement, lostRowFocus = list.contains(focused);
  list.replaceChildren(...page.events.map(event => {
    const item = node('li'), button = node('button', undefined, 'replay-event'); button.type = 'button';
    Object.assign(button.dataset, { eventId: event.id, time: String(event.atS), kind: event.kind, run: event.run, category: event.category });
    const source = replayEventSource(event, context);
    button.setAttribute('aria-label', `Jump to ${event.atS} seconds. ${source}. ${event.label}. ${event.detail}`);
    button.append(node('span', `${event.atS} s`, 'replay-event-time'), node('span', source, `replay-event-source replay-event-${event.run}`), node('strong', event.label), node('span', event.detail, 'replay-event-detail'));
    button.addEventListener('click', () => { if (renderRevision === replayEventsRenderRevision) jumpToReplayEvent(context, event); });
    item.append(button); return item;
  }));
  list.hidden = !page.matchingEvents;
  const previous = $('replay-events-page-previous'), next = $('replay-events-page-next');
  previous.disabled = page.pageIndex <= 0; next.disabled = page.pageIndex + 1 >= page.pageCount;
  const counts = `${page.matchingEvents} matching of ${page.totalEvents} total timed events.`;
  $('replay-events-status').textContent = page.matchingEvents ? `Showing ${page.from}–${page.to}; page ${page.pageIndex + 1} of ${page.pageCount}. ${counts}` : `${page.totalEvents ? 'No events match this filter. Choose All events to show the full sequence.' : 'No timed events for this vehicle or variant schedule.'} ${counts}`;
  updateReplayEventNavigation();
  if (lostRowFocus) focusFirst(replayEventFocusFallback());
  else if ((focused === previous || focused === next) && focused.disabled) focusFirst([previous, next, ...replayEventFocusFallback()]);
}
function updateReplayEvents() {
  if (replayEventsAreCurrent()) return;
  const list = $('replay-events-list'), focused = document.activeElement;
  const lostRowFocus = list.contains(focused);
  inspectedReplayEvents = null; replayEventsPage = 0; replayEventsRenderRevision += 1;
  list.replaceChildren(); list.hidden = true;
  $('replay-events-announcement').textContent = '';
  $('replay-events-filter').disabled = true;
  $('replay-events-page-previous').disabled = true; $('replay-events-page-next').disabled = true;
  $('replay-events').setAttribute('aria-busy', String(state.pending));
  $('replay-events-summary').textContent = 'Vehicle events from the clear-road baseline and selected variant.';
  if (state.pending || !state.allResults) {
    $('replay-events-status').textContent = state.pending ? 'Calculating… Event navigation will be available when this run completes.' : 'No completed results. Run the experiment to inspect its events.';
  } else if (!state.selectedVehicle || !state.disrupted?.vehicles.some(vehicle => vehicle.id === state.selectedVehicle)) {
    $('replay-events-status').textContent = 'No vehicle selected. Select a vehicle to inspect its replay events.';
  } else {
    try {
      const index = createReplayEvents(state.experiment, state.allResults, state.selectedVariantId, state.selectedVehicle, namedReplay?.plan.id);
      inspectedReplayEvents = { index, experiment: state.experiment, results: state.allResults, scenario: state.scenario, variantId: state.selectedVariantId, vehicleId: state.selectedVehicle, reference: namedReplay };
      $('replay-events-filter').disabled = false;
      const missing = index.unreachableJobs;
      const left = namedReplay ? `Reference: ${impactPlanLabel(index.reference)}` : 'Clear-road baseline';
      const right = namedReplay ? `Candidate: ${impactPlanLabel(index.variant)}` : index.variant.name;
      $('replay-events-summary').textContent = `${state.selectedVehicle} · ${left} and ${right}.` + (missing && (missing.baseline || missing.variant) ? ` Unreachable deliveries: ${missing.baseline} ${namedReplay ? 'reference' : 'baseline'}, ${missing.variant} ${namedReplay ? 'candidate' : 'variant'}. Their null arrival and service times have no events.` : '');
      renderReplayEventsPage();
    } catch (error) { $('replay-events-status').textContent = `Event navigation unavailable. ${formatInputError(error)}`; }
  }
  updateReplayEventNavigation();
  if (lostRowFocus || $('replay-events').contains(focused) && focused.disabled) focusFirst(replayEventFocusFallback());
}
$('replay-events-filter').addEventListener('change', () => {
  if (!replayEventsAreCurrent()) return;
  replayEventsPage = 0; $('replay-events-announcement').textContent = ''; renderReplayEventsPage();
});
for (const direction of ['previous', 'next']) {
  $(`replay-events-${direction}`).addEventListener('click', () => {
    if (!replayEventsAreCurrent()) return;
    const context = inspectedReplayEvents;
    jumpToReplayEvent(context, adjacentReplayEvent(context.index, state.time, direction, $('replay-events-filter').value || 'all'));
  });
  $(`replay-events-page-${direction}`).addEventListener('click', () => {
    if (!replayEventsAreCurrent() || $(`replay-events-page-${direction}`).disabled) return;
    replayEventsPage += direction === 'previous' ? -1 : 1; renderReplayEventsPage();
  });
}

function loadExperiment(experiment, workspace = {}, { preserveHistory = false } = {}) {
  const validated = validateExperiment(experiment);
  importRevision += 1; setPlaying(false); state.experiment = validated;
  state.selectedVariantId = validated.variants.some(variant => variant.id === workspace.selectedVariantId) ? workspace.selectedVariantId : validated.variants[0].id;
  if (!state.lessonActive && !preserveHistory) { editHistory = createExperimentHistory(validated, state.selectedVariantId); historyNotice = 'History starts here.'; }
  state.scenario = scenarioForVariant(validated, state.selectedVariantId); state.baseline = null; state.disrupted = null; state.allResults = null;
  state.selectedVehicle = workspace.selectedVehicle ?? null; state.time = workspace.time ?? 0; state.zoom = workspace.zoom ?? 1;
  if (workspace.speed !== undefined) state.speed = workspace.speed;
  $('speed').value = String(state.speed);
  setView(workspace.view ?? state.view); setEditing(workspace.editing ?? state.editing);
  $('closure-time').step = state.lessonActive ? '1' : '60';
  if (workspace.closureTime !== undefined) $('closure-time').value = workspace.closureTime;
  if (workspace.roadDirection !== undefined) $('road-direction').value = workspace.roadDirection;
  // Establish the new timeline before setting time; a previous tiny run must not
  // clamp the restored experiment's replay position while its worker is pending.
  $('timeline').max = String(workspace.timelineMax ?? Math.max(state.scenario.durationS ?? 1, state.time, 1));
  // A successful import or reset starts an unfiltered picker; lesson return
  // explicitly restores its prior query and visible selection.
  $('road-search').value = workspace.roadSearch ?? '';
  $('road-select').value = '';
  setTime(state.time); map.invalidate(); makeRoads();
  filterRoads(workspace.roadId); updateControls();
  if (workspace.variantName !== undefined) $('variant-name').value = workspace.variantName;
  compute();
}
function loadScenario(scenario) { loadExperiment(experimentFromScenario(scenario)); }

function updateLesson() {
  $('lesson-panel').hidden = !state.lessonActive;
  $('import-button').disabled = state.lessonActive;
  updateReplayAvailability();
  $('lesson-import-help').hidden = !state.lessonActive;
  $('reset-button').textContent = state.lessonActive ? '↺ Reset lesson' : '↺ Reset experiment';
  $('closure-time').step = state.lessonActive ? '1' : '60';
  for (const id of ['try-example-button', 'quick-example-button', 'guide-example-button']) $(id).disabled = state.lessonActive;
  for (const step of lessonSteps) {
    const button = $('lesson-' + step.id);
    button.disabled = state.lessonModified || !state.experiment.variants.some(variant => variant.id === step.id);
    button.setAttribute('aria-pressed', String(state.lessonActive && !state.lessonModified && state.selectedVariantId === step.id));
  }
  const step = lessonSteps.find(item => item.id === state.selectedVariantId);
  $('lesson-story').textContent = state.lessonModified ? 'Your edits changed the example; reset lesson to repeat.' : step?.story ?? '';
}
function canFocus(element) {
  return element?.isConnected && !element.matches(':disabled') && !element.closest('[hidden], [inert]') && element.getClientRects().length > 0 && !['hidden', 'collapse'].includes(getComputedStyle(element).visibility);
}
function focusFirst(elements) {
  for (const element of elements) {
    if (!canFocus(element)) continue;
    element.focus();
    if (document.activeElement === element) return;
  }
}
function dialogControls(dialog) {
  return [...dialog.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]')].filter(element => element.tabIndex >= 0 && canFocus(element));
}
function dialogReturnTargets(dialog, source) {
  if (dialog === $('cutoff-dialog')) return [source, $('cutoff-button'), $('run-experiment')];
  if (dialog === $('impact-dialog')) return [source, $('impact-button'), $('run-experiment')];
  if (dialog === $('review-dialog')) return [source, $('review-button'), $('run-experiment')];
  return dialog === $('guide-dialog') ? [source, $('guide-button'), $('assumptions-button'), $('try-example-button')] : [source, $('try-example-button'), $('quick-example-button'), $('assumptions-button')];
}
function openDialog(dialog, source, initialFocus) {
  if (dialog.open) return;
  dialogFocus = { dialog, source, previousFocus: document.activeElement };
  dialog.showModal();
  focusFirst([initialFocus, ...dialogControls(dialog), dialog]);
}
function closeDialog(dialog, { restore = true, target = dialogFocus?.source } = {}) {
  if (!dialog.open) return;
  // Native close events are queued. Finish app-driven focus changes now, before
  // another dialog or lesson can take over; the eventual event must do nothing.
  if (dialogFocus?.dialog === dialog) dialogFocus = null;
  dialog.close();
  if (restore) focusFirst(dialogReturnTargets(dialog, target));
}
function restoreDialogFocus(dialog) {
  // Native Escape still closes the dialog normally. Ignore an older close event
  // if this dialog has reopened, or a different dialog now owns focus.
  if (dialog.open || dialogFocus?.dialog !== dialog) return;
  const { source, previousFocus } = dialogFocus;
  dialogFocus = null;
  // Native close may return focus before its queued event arrives. Do not undo
  // a newer focus choice outside the dialog; body is not a useful destination.
  const current = document.activeElement;
  if (current !== previousFocus && current !== document.body && current !== document.documentElement && canFocus(current)) return;
  focusFirst(dialogReturnTargets(dialog, source));
}
function containDialogTab(event, dialog) {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented || !dialog.open) return;
  const controls = dialogControls(dialog), index = controls.indexOf(document.activeElement);
  if (!controls.length || index < 0 || (event.shiftKey ? index === 0 : index === controls.length - 1)) {
    event.preventDefault();
    focusFirst([event.shiftKey ? controls.at(-1) : controls[0], dialog]);
  }
}
function showLessonConfirmation(source) {
  if (state.lessonActive || $('lesson-dialog').open) return;
  setPlaying(false);
  const trigger = source === $('guide-example-button') ? $('try-example-button') : source;
  closeDialog($('guide-dialog'), { restore: false });
  openDialog($('lesson-dialog'), trigger, $('lesson-cancel'));
}
function resetLesson() {
  if (!state.lessonActive || !lessonBackup) return;
  state.lessonModified = false;
  loadExperiment(createTutorialExperiment(), { selectedVariantId: 'clear', time: 0, speed: 1, view: 'compare', zoom: 1, editing: false, closureTime: '10', roadDirection: 'forward' });
}
function startLesson() {
  if (!$('lesson-dialog').open || state.lessonActive || lessonBackup) return;
  // Only the confirmed transition takes an independently validated snapshot.
  // Opening, Cancel and native Escape leave experiments and workers untouched.
  lessonBackup = {
    focus: dialogFocus?.source,
    experiment: validateExperiment(state.experiment),
    workspace: { selectedVariantId: state.selectedVariantId, time: state.time, speed: state.speed, view: state.view, zoom: state.zoom, selectedVehicle: state.selectedVehicle, editing: state.editing, closureTime: $('closure-time').value, roadDirection: $('road-direction').value, roadId: $('road-select').value, roadSearch: $('road-search').value, variantName: $('variant-name').value, timelineMax: $('timeline').max },
  };
  state.lessonActive = true;
  resetLesson();
  closeDialog($('lesson-dialog'), { target: $('lesson-clear') });
  toast('Tiny example ready. Your previous experiment is kept in memory until you return.');
}
function returnToExperiment() {
  if (!state.lessonActive || !lessonBackup) return;
  const backup = lessonBackup;
  state.lessonActive = false; state.lessonModified = false;
  loadExperiment(backup.experiment, backup.workspace, { preserveHistory: true });
  lessonBackup = null;
  focusFirst(dialogReturnTargets($('lesson-dialog'), backup.focus));
  toast('Your experiment and view are restored. Playback is paused; results are being recomputed.');
}

function updateReviewAvailability() {
  const button = $('review-button'), disabled = state.pending || !state.allResults;
  if (disabled && document.activeElement === button) focusFirst([$('run-experiment')]);
  button.disabled = disabled;
}
function invalidateReview() {
  reviewRevision += 1; preparedReview = null;
  // A pending import can finish while a download has focus. Move it before
  // disabling that control, without reclaiming a newer focus choice.
  if ($('review-dialog').open && [$('download-review'), $('download-bundle')].includes(document.activeElement)) focusFirst([$('review-close')]);
  for (const id of ['download-review', 'download-bundle']) $(id).disabled = true;
  $('review-status').textContent = 'Results changed. Close this window and finish a new run before exporting.';
  updateReviewAvailability();
}
async function prepareReview() {
  if (state.pending || !state.allResults) return;
  setPlaying(false);
  openDialog($('review-dialog'), $('review-button'), $('review-dialog-title'));
  const id = ++reviewRevision, experiment = state.experiment, results = state.allResults;
  preparedReview = null;
  for (const button of ['download-review', 'download-bundle']) $(button).disabled = true;
  $('review-status').textContent = 'Preparing the complete results from this run…';
  try {
    const files = await createBrowserReview(experiment, results);
    if (id !== reviewRevision || !reviewIsCurrent(experiment, results) || !$('review-dialog').open) return;
    preparedReview = { ...files, experiment, results };
    $('review-status').textContent = `${experiment.name} · ${experiment.variants.length} variants. Both files are ready. Acceptance: not evaluated (no thresholds configured).`;
    for (const button of ['download-review', 'download-bundle']) $(button).disabled = false;
  } catch (error) {
    if (id !== reviewRevision || !$('review-dialog').open) return;
    $('review-status').textContent = `Review could not be prepared. ${formatInputError(error)} Close and try again, or use the experiment export and CLI.`;
  }
}
function reviewIsCurrent(experiment, results) {
  return !state.pending && state.experiment === experiment && state.allResults === results;
}
function downloadReview(kind) {
  const packet = preparedReview;
  if (!packet || !$('review-dialog').open || !reviewIsCurrent(packet.experiment, packet.results)) { invalidateReview(); return; }
  const markdown = kind === 'review';
  const blob = new Blob([markdown ? packet.reviewMarkdown : packet.bundleJson], { type: markdown ? 'text/markdown;charset=utf-8' : 'application/json' });
  const url = URL.createObjectURL(blob), link = node('a');
  link.href = url; link.download = markdown ? 'REVIEW.md' : 'bundle.json';
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`${markdown ? 'Readable review' : 'Complete results bundle'} download requested. Save both files together.`);
}
$('review-button').addEventListener('click', prepareReview);
$('download-review').addEventListener('click', () => downloadReview('review'));
$('download-bundle').addEventListener('click', () => downloadReview('bundle'));
$('review-close').addEventListener('click', () => { invalidateReview(); closeDialog($('review-dialog')); });
$('review-dialog').addEventListener('cancel', invalidateReview);

function updateImpactAvailability() {
  const button = $('impact-button'), disabled = state.pending || !state.allResults;
  if (disabled && document.activeElement === button) focusFirst([$('run-experiment')]);
  button.disabled = disabled;
}
function impactIsCurrent() {
  return inspectedImpact && !state.pending && inspectedImpact.experiment === state.experiment && inspectedImpact.results === state.allResults;
}
function invalidateImpact() {
  clearImpactReturn();
  inspectedImpact = null; impactPage = 0; impactRenderRevision += 1;
  // Move focus before disabling a control or hiding its scroll region.
  if ($('impact-dialog').open && $('impact-dialog').contains(document.activeElement) && document.activeElement !== $('impact-close')) focusFirst([$('impact-close')]);
  for (const id of ['impact-download-csv', 'impact-download-cohort', 'impact-download-evidence', 'impact-download-summary', 'impact-save-profile', 'impact-open-profile', 'impact-reference', 'impact-variant', 'impact-filter', 'impact-search', 'impact-sort', 'impact-previous', 'impact-next']) $(id).disabled = true;
  $('impact-rows').replaceChildren(); $('impact-table-region').hidden = true;
  $('impact-summary').textContent = ''; $('impact-metrics').textContent = '';
  $('impact-replay-note').hidden = true; $('impact-replay-note').textContent = '';
  $('impact-export-status').textContent = 'CSV unavailable until a completed comparison is open.';
  $('impact-cohort-status').textContent = '';
  $('impact-profile-status').textContent = '';
  $('impact-export-summary-status').textContent = '';
  $('impact-download-evidence').setAttribute('aria-busy', 'false');
  $('impact-evidence-status').textContent = 'Evidence unavailable until a completed comparison is open.';
  $('impact-status').textContent = 'Results changed. Close this window and finish a new run before inspecting deliveries.';
  updateImpactAvailability();
}
function impactPlanLabel(variant) {
  const ambiguous = variant.name === 'Clear-road baseline' || state.experiment.variants.some(plan => plan.id !== variant.id && plan.name === variant.name);
  return ambiguous ? `${variant.name} (${variant.id})` : variant.name;
}
function impactOption(id, label) {
  const option = node('option', label);
  option.value = id;
  return option;
}
function setImpactReferenceOptions(report) {
  const options = state.experiment.variants.filter(plan => plan.id !== report.variant.id)
    .map(plan => impactOption(plan.id, impactPlanLabel(plan)));
  $('impact-reference').replaceChildren(impactOption('', 'Clear-road baseline'), ...options);
  $('impact-reference').value = report.reference?.id ?? '';
}
function updateImpactSelection(referenceId = inspectedImpact?.report.reference?.id ?? null) {
  if (!$('impact-dialog').open || !impactIsCurrent()) return;
  const previous = inspectedImpact.report;
  const candidateId = state.selectedVariantId;
  if (referenceId === candidateId) {
    // Choosing the current reference as candidate reverses the named pair.
    if (previous.variant.id === candidateId) { $('impact-reference').value = previous.reference?.id ?? ''; return; }
    referenceId = previous.variant.id;
  }
  if (previous.variant.id === candidateId && (previous.reference?.id ?? null) === referenceId) return;
  try {
    const report = createBrowserImpact(state.experiment, state.allResults, candidateId, referenceId);
    inspectedImpact.report = report;
    if (previous.variant.id !== candidateId) setImpactReferenceOptions(report);
    $('impact-variant').value = candidateId; impactPage = 0; renderImpact();
  } catch (error) { invalidateImpact(); $('impact-status').textContent = `Delivery comparison unavailable. ${formatInputError(error)}`; }
}
function clearImpactReturn() {
  const button = $('impact-return');
  if (document.activeElement === button) focusFirst([$('impact-button'), $('vehicle-select'), $('run-experiment')]);
  if (impactReturnListener) button.removeEventListener('click', impactReturnListener);
  impactReturnListener = null; impactReturn = null;
  button.hidden = true; button.disabled = true; $('impact-return-help').hidden = true;
}
function offerImpactReturn(context) {
  clearImpactReturn(); impactReturn = context;
  const button = $('impact-return');
  impactReturnListener = () => returnToImpact(context);
  button.addEventListener('click', impactReturnListener);
  button.hidden = false; button.disabled = false; $('impact-return-help').hidden = false;
}
function returnToImpact(context) {
  if (impactReturn !== context || $('impact-dialog').open) return;
  if (state.pending || context.experiment !== state.experiment || context.results !== state.allResults || context.variantId !== state.selectedVariantId) { clearImpactReturn(); return; }
  // Consume this one-use journey before opening; retained callbacks cannot
  // hijack a later journey, even when it uses the same input and job.
  clearImpactReturn(); abandonReplayNavigation(); inspectDeliveries(context.referenceId);
  if (!impactIsCurrent() || !$('impact-dialog').open) return;
  $('impact-filter').value = context.filter; $('impact-search').value = context.query; $('impact-sort').value = context.sort;
  impactPage = context.page; renderImpact();
  const target = [...$('impact-rows').querySelectorAll('button')].find(button => button.dataset.jobId === context.jobId && button.dataset.impactReplay === context.side);
  focusFirst([target, $('impact-search'), $('impact-dialog-title')]);
  target?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}
function replayDeliveryArrival(context, report, renderRevision, job, side) {
  // Bind actions to the visible projection, not mutable DOM attributes or IDs.
  if (!$('impact-dialog').open || !impactIsCurrent() || inspectedImpact !== context || context.report !== report || impactRenderRevision !== renderRevision || report.variant.id !== state.selectedVariantId) return;
  const atS = job[side]?.arrivalS;
  if (!Number.isFinite(atS) || atS < 0 || atS > Number($('timeline').max) || !state.disrupted.vehicles.some(vehicle => vehicle.id === job.vehicleId)) return;
  const returnContext = { experiment: state.experiment, results: state.allResults, variantId: state.selectedVariantId,
    referenceId: report.reference?.id ?? null, filter: $('impact-filter').value, query: $('impact-search').value, sort: $('impact-sort').value, page: impactPage, jobId: job.id, side };
  const reference = report.reference && {
    plan: report.reference,
    scenario: scenarioForVariant(state.experiment, report.reference.id),
    result: state.allResults.variants.find(variant => variant.id === report.reference.id).result,
  };
  abandonReplayNavigation(); setPlaying(false);
  state.selectedVehicle = job.vehicleId; $('vehicle-select').value = job.vehicleId;
  if (reference) setEditing(false);
  setView('split', reference); updateInspector(); setTime(atS);
  map.invalidateFrame(); baselineMap?.invalidateFrame();
  const source = side === 'baseline'
    ? reference ? `Reference · ${impactPlanLabel(reference.plan)}` : 'Clear-road baseline'
    : `${reference ? 'Candidate' : 'Variant'} · ${impactPlanLabel(report.variant)}`;
  $('replay-events-announcement').textContent = `Paused at ${atS} s. ${source}: arrival of ${job.id} by ${job.vehicleId} at ${job.nodeId}. Both map panes use this exact time. This selects the vehicle's replay, not a per-delivery route or closure-causation explanation.`;
  invalidateImpact(); closeDialog($('impact-dialog'), { target: $('vehicle-select') });
  offerImpactReturn(returnContext);
}
function renderImpact() {
  if (!$('impact-dialog').open || !impactIsCurrent() || inspectedImpact.report.variant.id !== state.selectedVariantId) { invalidateImpact(); return; }
  const context = inspectedImpact, report = context.report, summary = report.summary;
  const renderRevision = ++impactRenderRevision;
  $('impact-save-profile').disabled = false;
  $('impact-open-profile').disabled = false;
  $('impact-profile-status').textContent = '';
  const lostRowFocus = $('impact-rows').contains(document.activeElement);
  $('impact-download-csv').disabled = false;
  $('impact-download-summary').disabled = false;
  $('impact-export-summary-status').textContent = '';
  const candidateLabel = impactPlanLabel(report.variant), referenceLabel = report.reference ? impactPlanLabel(report.reference) : '';
  const exportSubject = report.reference ? `${referenceLabel} → ${candidateLabel}` : candidateLabel;
  if (context.evidenceReport !== report) {
    // Any plan change cancels a pending export even if the old pair is later reselected.
    context.evidenceReport = report; context.evidenceRequest = null;
    const evidenceButton = $('impact-download-evidence');
    evidenceButton.disabled = false;
    evidenceButton.setAttribute('aria-busy', 'false');
    $('impact-evidence-status').textContent = 'The recipient can verify this comparison offline or generate a decision brief with the DetourLab CLI.';
  }
  $('impact-export-status').textContent = `CSV includes all ${summary.totalJobs} deliveries for ${exportSubject}, regardless of the filter, search, order or page. Missing timings are blank, not zero. Import identifier and name columns as text in your spreadsheet.`;
  const page = pageDeliveryImpact(report, $('impact-filter').value, impactPage, { query: $('impact-search').value, sort: $('impact-sort').value });
  impactPage = page.pageIndex;
  const cohortButton = $('impact-download-cohort');
  if (!page.matchingJobs && document.activeElement === cohortButton) focusFirst([$('impact-search'), $('impact-filter'), $('impact-close')]);
  cohortButton.disabled = !page.matchingJobs;
  $('impact-cohort-status').textContent = page.matchingJobs
    ? `${page.matchingJobs} of ${page.totalJobs} deliveries match. CSV uses the displayed order across all pages.`
    : 'No matching deliveries to download.';
  $('impact-summary').textContent = `${summary.changedJobs} of ${summary.totalJobs} delivery outcomes changed; ${summary.unchangedJobs} unchanged. Status changes: ${summary.statusChangedJobs}. Arrival changes: ${summary.arrivalChangedJobs}. Same-status arrival changes: ${report.sameStatusArrivalChanges}.`;
  const transitions = summary.transitions;
  $('impact-summary').textContent += ` Deadline changes: ${transitions['on-time'].late} newly late, ${transitions.late['on-time']} back on time. Unreachable deliveries are counted separately.`;
  const names = { changed: 'Changed outcomes', status: 'Status changes', timing: 'Same-status arrival changes', later: 'Later arrivals', 'newly-unreachable': 'Newly unreachable deliveries', recovered: 'Recovered deliveries', 'newly-late': 'Newly late deliveries', 'back-on-time': 'Back on time', all: 'All deliveries' };
  const replayNote = $('impact-replay-note');
  replayNote.hidden = !report.reference;
  if (report.reference) {
    const before = report.referenceMetrics, after = report.variantMetrics, { delta } = report;
    const format = (key, unit = '') => `${before[key]} → ${after[key]} (${delta[key] > 0 ? '+' : ''}${delta[key]}${unit})`;
    const arrivals = summary.arrivals;
    $('impact-summary').textContent += ` Arrival comparison: ${arrivals.earlier} earlier, ${arrivals.unchanged} unchanged, ${arrivals.later} later, ${arrivals.notComparable} not comparable.`;
    const coverageNote = delta.completedJobs < 0 ? ' The candidate completes fewer deliveries; interpret late counts with coverage.' : '';
    $('impact-metrics').textContent = `${referenceLabel} → ${candidateLabel}: distance ${format('distanceM', ' m')}; late ${format('lateJobs')}; unreachable ${format('unreachableJobs')}; completed ${format('completedJobs')}.${coverageNote} Final outcomes, independent of replay time.`;
    $('impact-table-caption').textContent = `Reference: ${referenceLabel} → Candidate: ${candidateLabel}. ${names[page.filter]}.`;
    replayNote.textContent = 'Replay either available arrival to see the reference and candidate together at that exact time, without rerunning the experiment.';
  } else {
    $('impact-metrics').textContent = `Baseline → ${candidateLabel}: ${report.baselineMetrics.completedJobs} → ${report.variantMetrics.completedJobs} completed; ${report.baselineMetrics.unreachableJobs} → ${report.variantMetrics.unreachableJobs} unreachable. Final outcomes, independent of replay time.`;
    $('impact-table-caption').textContent = `${candidateLabel} compared with the clear-road baseline. ${names[page.filter]}.`;
    replayNote.textContent = '';
  }
  const timing = (before, after, difference) => {
    const cell = node('td');
    const time = value => value === null ? 'Not reached' : `${value} s`;
    cell.append(node('span', `${time(before)} → ${time(after)}`), node('small', difference === null ? 'Not comparable' : `Change ${difference > 0 ? '+' : ''}${difference} s`));
    return cell;
  };
  const statuses = { 'on-time': 'On time', late: 'Late', unreachable: 'Unreachable' };
  $('impact-rows').replaceChildren(...page.jobs.map(job => {
    const row = node('tr'), identity = node('th'); identity.setAttribute('scope', 'row');
    identity.append(node('strong', job.id), node('small', `${job.vehicleId} · ${job.nodeId}`), node('small', `Arrival deadline ${job.dueTimeS} s`));
    const arrival = timing(job.baseline.arrivalS, job.variant.arrivalS, job.arrivalDeltaS);
    const actions = node('div', undefined, 'impact-replay-actions');
    for (const side of ['baseline', 'variant']) {
      if (job[side].arrivalS === null) continue;
      const role = report.reference ? side === 'baseline' ? 'reference' : 'candidate' : side;
      const button = node('button', `Replay ${role} arrival`, 'button impact-replay-arrival'); button.type = 'button';
      Object.assign(button.dataset, { impactReplay: side, jobId: job.id, time: String(job[side].arrivalS) });
      button.setAttribute('aria-label', `Replay ${role} arrival of ${job.id} by ${job.vehicleId} at ${job[side].arrivalS} seconds in split view`);
      button.addEventListener('click', () => replayDeliveryArrival(context, report, renderRevision, job, side));
      actions.append(button);
    }
    if (actions.children.length) arrival.append(actions);
    row.append(identity, node('td', `${statuses[job.baseline.status]} → ${statuses[job.variant.status]}`), arrival, timing(job.baseline.completedS, job.variant.completedS, job.completedDeltaS), timing(job.baseline.delayS, job.variant.delayS, job.delayDeltaS));
    return row;
  }));
  const active = document.activeElement;
  $('impact-table-region').hidden = !page.jobs.length;
  $('impact-previous').disabled = page.pageIndex === 0;
  $('impact-next').disabled = page.pageIndex + 1 >= page.pageCount;
  const order = page.sort === 'arrival-desc' ? `Largest comparable arrival delay first (${report.reference ? 'candidate minus reference' : 'variant minus baseline'}); not comparable last. Ties keep input order. Not an overall severity ranking.` : page.sort === 'candidate-lateness-desc'
    ? 'Largest candidate deadline miss first; unreachable last. Ties keep input order. Not an overall severity ranking.'
    : 'Original input order, not severity ranking.';
  const searchCounts = page.query ? ` ${page.filteredJobs} satisfy the filter; ${page.filteredJobs - page.matchingJobs} excluded by search.` : '';
  const counts = `${page.matchingJobs} matching of ${page.totalJobs} total deliveries. ${page.totalJobs - page.matchingJobs} excluded by filter or search.${searchCounts} ${order}`;
  const empty = !page.totalJobs ? 'This experiment has no deliveries.' : page.query ? 'No deliveries match this search and filter. Clear the search or choose All deliveries.' : page.filter === 'back-on-time' ? 'No deliveries went from late to on time. Choose All deliveries to inspect other outcomes.' : `No ${names[page.filter].toLowerCase()}. Choose All deliveries to inspect unchanged outcomes too.`;
  $('impact-status').textContent = page.jobs.length ? `Showing ${page.from}–${page.to}; page ${page.pageIndex + 1} of ${page.pageCount}. ${counts}` : `${empty} ${counts}`;
  if (lostRowFocus) focusFirst([$('impact-search'), $('impact-filter'), $('impact-close')]);
  if ([ $('impact-previous'), $('impact-next') ].includes(active) && active.disabled || active === $('impact-table-region') && !page.jobs.length) focusFirst([$('impact-previous'), $('impact-next'), $('impact-filter'), $('impact-close')]);
}
function inspectDeliveries(referenceId = null) {
  if (state.pending || !state.allResults || $('impact-dialog').open) return;
  clearImpactReturn();
  try {
    const report = createBrowserImpact(state.experiment, state.allResults, state.selectedVariantId, referenceId);
    inspectedImpact = { experiment: state.experiment, results: state.allResults, report }; impactPage = 0;
    $('impact-variant').replaceChildren(...state.experiment.variants.map(variant => impactOption(variant.id, impactPlanLabel(variant))));
    setImpactReferenceOptions(report);
    $('impact-variant').value = state.selectedVariantId; $('impact-filter').value = 'changed';
    $('impact-search').value = ''; $('impact-sort').value = 'input';
    for (const id of ['impact-reference', 'impact-variant', 'impact-filter', 'impact-search', 'impact-sort']) $(id).disabled = false;
    setPlaying(false); openDialog($('impact-dialog'), $('impact-button'), $('impact-dialog-title')); renderImpact();
  } catch (error) { invalidateImpact(); toast(`Delivery comparison unavailable. ${formatInputError(error)}`, true); }
}
function downloadImpactCsv() {
  if (!$('impact-dialog').open || !impactIsCurrent() || inspectedImpact.report.variant.id !== state.selectedVariantId) { invalidateImpact(); return; }
  let url;
  try {
    const report = inspectedImpact.report;
    const csv = renderJobImpactCsv(report, { experimentId: state.experiment.id });
    url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = node('a'); link.href = url; link.download = report.reference ? 'detourlab-variant-comparison.csv' : 'detourlab-delivery-impact.csv';
    link.click();
    const downloadUrl = url; setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    const label = `${report.reference ? impactPlanLabel(report.reference) + ' → ' : ''}${impactPlanLabel(report.variant)}`;
    $('impact-export-status').textContent = `CSV download requested: all ${report.summary.totalJobs} deliveries for ${label}. Filters, search, ordering and pagination do not limit the file. Import identifier and name columns as text.`;
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    $('impact-export-status').textContent = `CSV could not be prepared. ${formatInputError(error)} No complete download was requested; try again or export the experiment for the CLI.`;
  }
}
function downloadImpactCohort() {
  if (!$('impact-dialog').open || !impactIsCurrent()) return;
  const report = inspectedImpact.report;
  if (report.variant.id !== state.selectedVariantId) return;
  let url;
  try {
    const selection = selectDeliveryImpact(report, $('impact-filter').value,
      { query: $('impact-search').value, sort: $('impact-sort').value });
    if (!selection.matchingJobs) return;
    const csv = renderJobImpactCohortCsv(report, { experimentId: state.experiment.id, selection });
    url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = node('a'); link.href = url; link.download = 'detourlab-matching-deliveries.csv'; link.click();
    const downloadUrl = url; setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    $('impact-cohort-status').textContent = `Matching CSV download requested: ${selection.matchingJobs} of ${selection.totalJobs} deliveries in the selected order.`;
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    $('impact-cohort-status').textContent = `Matching CSV could not be prepared. ${formatInputError(error)} No download was requested.`;
  }
}
function beginImpactProfileRequest(status) {
  if (!$('impact-dialog').open || !impactIsCurrent()) return null;
  const context = inspectedImpact, report = context.report, renderRevision = impactRenderRevision;
  const request = ++impactProfileRequest;
  $('impact-profile-status').textContent = status;
  const isCurrent = () => $('impact-dialog').open && impactIsCurrent() && inspectedImpact === context &&
    context.report === report && impactRenderRevision === renderRevision && impactProfileRequest === request;
  return { context, report, isCurrent };
}

async function saveImpactProfile() {
  const pending = beginImpactProfileRequest('Preparing the review profile…');
  if (!pending) return;
  const { context, report, isCurrent } = pending;
  const selection = { referenceId: report.reference?.id ?? null, candidateId: report.variant.id, filter: $('impact-filter').value,
    query: $('impact-search').value, sort: $('impact-sort').value };
  let url;
  try {
    const fingerprint = await fingerprintReviewExperiment(context.experiment);
    if (!isCurrent()) return;
    const profile = renderReviewProfile(selection, fingerprint);
    url = URL.createObjectURL(new Blob([profile], { type: 'application/json;charset=utf-8' }));
    const link = node('a'); link.href = url; link.download = 'detourlab-review-profile.json'; link.click();
    const downloadUrl = url; setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    $('impact-profile-status').textContent = 'Review profile download requested. It includes the typed search, but no experiment input or outcomes.';
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    if (isCurrent()) $('impact-profile-status').textContent = `Profile could not be saved. ${formatInputError(error)}`;
  }
}

async function openImpactProfile(event) {
  const file = event.target.files?.[0]; event.target.value = '';
  if (!file) return;
  const pending = beginImpactProfileRequest('Reading the review profile…');
  if (!pending) return;
  const { context, isCurrent } = pending;
  try {
    if (file.size > REVIEW_PROFILE_MAX_BYTES) throw new Error('Review profile exceeds 2 KiB.');
    const bytes = await file.arrayBuffer();
    if (!isCurrent()) return;
    const profile = parseReviewProfile(bytes);
    const fingerprint = await fingerprintReviewExperiment(context.experiment);
    if (!isCurrent()) return;
    if (profile.experimentSha256 !== fingerprint) throw new Error('Run the exact experiment that was used to save this profile.');
    const requiredPlans = profile.referenceId === null ? [profile.candidateId] : [profile.referenceId, profile.candidateId];
    if (!requiredPlans.every(id => context.experiment.variants.some(plan => plan.id === id))) {
      throw new Error('A saved plan is not present in the completed experiment.');
    }
    if (profile.candidateId !== state.selectedVariantId) selectVariant(profile.candidateId);
    updateImpactSelection(profile.referenceId);
    if (!impactIsCurrent()) return;
    $('impact-reference').value = profile.referenceId ?? '';
    $('impact-filter').value = profile.filter; $('impact-search').value = profile.query; $('impact-sort').value = profile.sort;
    impactPage = 0; renderImpact();
    $('impact-profile-status').textContent = 'Review profile restored from page one. No experiment was replaced or rerun.';
  } catch (error) {
    if (isCurrent()) $('impact-profile-status').textContent = `Profile rejected. ${formatInputError(error)} Current view preserved.`;
  }
}
function downloadImpactSummary() {
  if (!$('impact-dialog').open || !impactIsCurrent() || inspectedImpact.report.variant.id !== state.selectedVariantId) return;
  const report = inspectedImpact.report;
  let url;
  try {
    const summary = renderImpactSummary(report);
    url = URL.createObjectURL(new Blob([summary], { type: 'text/plain;charset=utf-8' }));
    const link = node('a'); link.href = url; link.download = 'detourlab-comparison-totals.txt'; link.click();
    const downloadUrl = url; setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    $('impact-export-summary-status').textContent = `Totals download requested for all ${report.summary.totalJobs} deliveries. No identifiers or delivery rows included.`;
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    $('impact-export-summary-status').textContent = `Totals could not be prepared. ${formatInputError(error)}`;
  }
}
async function downloadImpactEvidence() {
  if (!$('impact-dialog').open || !impactIsCurrent()) return;
  const context = inspectedImpact, report = context.report;
  if (report.variant.id !== state.selectedVariantId || context.evidenceRequest) return;
  const request = {};
  const stillCurrent = () => $('impact-dialog').open && impactIsCurrent() && inspectedImpact === context &&
    context.report === report && context.evidenceRequest === request && report.variant.id === state.selectedVariantId;
  context.evidenceRequest = request;
  const button = $('impact-download-evidence');
  button.setAttribute('aria-busy', 'true');
  $('impact-evidence-status').textContent = 'Preparing comparison evidence…';
  let url;
  try {
    const json = await createBrowserComparisonEvidence(context.experiment, report);
    if (!stillCurrent()) return;
    url = URL.createObjectURL(new Blob([json], { type: 'application/json;charset=utf-8' }));
    const link = node('a'); link.href = url; link.download = 'detourlab-comparison-evidence.json';
    link.click();
    const downloadUrl = url; setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    $('impact-evidence-status').textContent = `Evidence download requested: ${report.reference ? impactPlanLabel(report.reference) : 'Clear-road baseline'} → ${impactPlanLabel(report.variant)}. Contains the entire experiment and all ${report.summary.totalJobs} delivery rows for this pair.`;
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    if (stillCurrent()) $('impact-evidence-status').textContent = `Evidence could not be prepared. ${formatInputError(error)} No download was requested.`;
  } finally {
    if (stillCurrent()) {
      context.evidenceRequest = null;
      button.setAttribute('aria-busy', 'false');
    }
  }
}
$('impact-save-profile').addEventListener('click', saveImpactProfile);
$('impact-open-profile').addEventListener('click', () => {
  if ($('impact-dialog').open && impactIsCurrent()) $('impact-profile-input').click();
});
$('impact-profile-input').addEventListener('change', openImpactProfile);
$('impact-download-csv').addEventListener('click', downloadImpactCsv);
$('impact-download-cohort').addEventListener('click', downloadImpactCohort);
$('impact-download-evidence').addEventListener('click', downloadImpactEvidence);
$('impact-download-summary').addEventListener('click', downloadImpactSummary);
$('impact-button').addEventListener('click', () => inspectDeliveries());
$('impact-reference').addEventListener('change', () => updateImpactSelection($('impact-reference').value || null));
$('impact-variant').addEventListener('change', () => { if (impactIsCurrent() && $('impact-dialog').open) selectVariant($('impact-variant').value); });
$('impact-filter').addEventListener('change', () => { impactPage = 0; renderImpact(); });
$('impact-search').addEventListener('input', () => { impactPage = 0; renderImpact(); });
$('impact-sort').addEventListener('change', () => { impactPage = 0; renderImpact(); });
$('impact-previous').addEventListener('click', () => { impactPage -= 1; renderImpact(); });
$('impact-next').addEventListener('click', () => { impactPage += 1; renderImpact(); });
$('impact-close').addEventListener('click', () => { invalidateImpact(); closeDialog($('impact-dialog')); });
$('impact-dialog').addEventListener('cancel', invalidateImpact);

for (const name of ['input', 'change']) $('closure-time').addEventListener(name, (event) => { $('closure-time-label').textContent = clock(event.target.value); updateRoadDetails(); });
// A temporary study owns its own Worker and never adopts generated variants.
const cutoffPolicyLabels = {
  extraDistancePct: 'extra distance (%)', extraLateJobs: 'extra late deliveries',
  unreachableJobs: 'unreachable deliveries', newlyLateJobs: 'newly late deliveries', maxArrivalSlipS: 'arrival slip (seconds)',
};
function updateCutoffAvailability() {
  const button = $('cutoff-button');
  const disabled = state.pending || !state.experiment.variants.some(variant => variant.closures.length);
  if (disabled && document.activeElement === button) focusFirst([$('run-experiment')]);
  button.disabled = disabled;
}
function cutoffIsCurrent() { return cutoffSource === state.experiment && Boolean(cutoffSource) && !$('cutoff-fields').disabled && $('cutoff-dialog').open && !state.pending; }
function stopCutoff(message = '', stale = false) {
  cutoffRevision += 1; clearTimeout(cutoffTimeout); cutoffWorker?.terminate(); cutoffWorker = null; completedCutoff = null;
  const active = document.activeElement;
  if ($('cutoff-dialog').open && (active === $('cutoff-cancel') || $('cutoff-results').contains(active) || stale && $('cutoff-fields').contains(active))) {
    focusFirst(stale ? [$('cutoff-close')] : [$('cutoff-run'), $('cutoff-close')]);
  }
  $('cutoff-fields').disabled = stale;
  $('cutoff-cancel').hidden = true; $('cutoff-export').disabled = true;
  $('cutoff-results').hidden = true; $('cutoff-rows').replaceChildren();
  $('cutoff-status').textContent = message; $('cutoff-status').classList.remove('error');
  $('cutoff-results').setAttribute('aria-busy', 'false');
  if (stale) cutoffSource = null;
}
function invalidateCutoff() {
  if (cutoffSource || cutoffWorker || completedCutoff) stopCutoff('Workspace changed. Close and reopen this study to use the current schedules. No old results are shown.', true);
  updateCutoffAvailability();
}
function cutoffRoadSummary(closure, edgeNames = new Map(cutoffSource.baseScenario.edges.map(edge => [edge.id, edge.roadName]))) {
  const names = [...new Set(closure.edgeIds.map(id => edgeNames.get(id)))];
  return names.slice(0, 2).map(name => name.length > 60 ? `${name.slice(0, 60)}…` : name).join(', ') + (names.length > 2 ? ` + ${names.length - 2} more roads` : '');
}
function updateCutoffClosures() {
  const selected = cutoffSource?.variants.find(variant => variant.id === $('cutoff-variant').value);
  const edgeNames = new Map(cutoffSource.baseScenario.edges.map(edge => [edge.id, edge.roadName]));
  $('cutoff-closure').replaceChildren(...(selected?.closures ?? []).map(closure => {
    const option = node('option', `${cutoffRoadSummary(closure, edgeNames)} · ${closure.id} · currently ${closure.atS} s`); option.value = closure.id; return option;
  }));
  $('cutoff-closure').disabled = !selected?.closures.length;
  updateCutoffSourceDetail();
}
function updateCutoffSourceDetail() {
  const selected = cutoffSource?.variants.find(variant => variant.id === $('cutoff-variant').value);
  const closure = selected?.closures.find(item => item.id === $('cutoff-closure').value);
  $('cutoff-run').disabled = !closure;
  $('cutoff-source-detail').textContent = closure
    ? `${selected.name}: ${cutoffRoadSummary(closure)} · “${closure.id}” currently starts at ${closure.atS} s and covers ${closure.edgeIds.length} directed edges. ${selected.closures.length - 1} other closure events stay unchanged. All candidates compare against clear roads, not this original schedule.`
    : 'This variant has no closure to vary. Choose a source variant with an existing closure, or close this study and add one in the workspace.';
}
function openCutoffStudy() {
  if ($('cutoff-dialog').open || state.pending || !state.experiment.variants.some(variant => variant.closures.length)) return;
  setPlaying(false); stopCutoff(); cutoffSource = state.experiment;
  $('cutoff-fields').disabled = false;
  $('cutoff-variant').replaceChildren(...cutoffSource.variants.map(variant => { const option = node('option', variant.name); option.value = variant.id; return option; }));
  $('cutoff-variant').value = state.selectedVariantId;
  $('cutoff-times').value = '';
  for (const metric of Object.keys(cutoffPolicyLabels)) $(`cutoff-${metric}`).value = '';
  for (const control of [$('cutoff-times'), ...Object.keys(cutoffPolicyLabels).map(metric => $(`cutoff-${metric}`))]) control.setAttribute('aria-invalid', 'false');
  $('cutoff-policy').open = false;
  updateCutoffClosures();
  $('cutoff-status').textContent = 'Choose your sample times, then run. No workspace variants will be replaced.';
  openDialog($('cutoff-dialog'), $('cutoff-button'), $('cutoff-dialog-title'));
}
function cutoffInputError(control, message) { if (control.closest('details')) $('cutoff-policy').open = true; control.setAttribute('aria-invalid', 'true'); focusFirst([control]); throw new Error(message); }
function readCutoffInputs() {
  const control = $('cutoff-times'), text = control.value.trim();
  const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
  const values = text.split(',').map(value => value.trim());
  control.setAttribute('aria-invalid', 'false');
  if (text.length > 200 || values.length < 2 || values.length > EXPERIMENT_LIMITS.maxVariants || values.some(value => !decimal.test(value))) {
    cutoffInputError(control, 'Enter 2–6 comma-separated closure start times, for example 10, 11.');
  }
  let times;
  try { times = normalizeCutoffTimes(values.map(Number)); }
  catch (error) { cutoffInputError(control, formatInputError(error)); }
  const policy = {};
  for (const [metric, label] of Object.entries(cutoffPolicyLabels)) {
    const input = $(`cutoff-${metric}`), value = input.value.trim(); input.setAttribute('aria-invalid', 'false');
    if (input.validity?.badInput || value && (!decimal.test(value) || !Number.isFinite(Number(value)) || Number(value) < 0)) cutoffInputError(input, `Enter a finite nonnegative maximum for ${label}, or leave it blank.`);
    if (value) policy[metric] = Number(value);
  }
  return { times, policy: normalizePolicy(policy) };
}
function finishCutoffRun() {
  clearTimeout(cutoffTimeout); cutoffWorker?.terminate(); cutoffWorker = null;
  if (document.activeElement === $('cutoff-cancel')) focusFirst([$('cutoff-run'), $('cutoff-close')]);
  $('cutoff-cancel').hidden = true; $('cutoff-results').setAttribute('aria-busy', 'false');
}
function renderCutoffResults(study, report, sourceName, closureId) {
  const metrics = report.baseline;
  $('cutoff-baseline').textContent = `Clear-road baseline: ${distanceText(metrics.distanceM)} · ${metrics.lateJobs} late · ${metrics.completedJobs}/${metrics.totalJobs} completed · ${metrics.unreachableJobs} unreachable.`;
  const policies = Object.entries(report.thresholds);
  $('cutoff-policy-summary').textContent = policies.length
    ? `Supplied limits: ${policies.map(([metric, limit]) => `${cutoffPolicyLabels[metric]} ≤ ${limit}`).join('; ')}. Unlisted limits are not evaluated.`
    : 'Acceptance not evaluated: no policy limits were supplied. Not evaluated does not mean passed.';
  $('cutoff-caption').textContent = `Source: ${sourceName} · varied closure: ${closureId}. ${report.candidates.length} sampled start times; all other closure events preserved.`;
  $('cutoff-rows').replaceChildren(...report.candidates.map(candidate => {
    const row = node('tr'), time = node('th', `${candidate.cutoffS} s`); time.setAttribute('scope', 'row');
    const distance = node('td', distanceText(candidate.metrics.distanceM)); distance.append(node('small', `${candidate.delta.extraDistancePct > 0 ? '+' : ''}${candidate.delta.extraDistancePct}% vs clear roads`));
    const late = node('td', String(candidate.metrics.lateJobs)); late.append(node('small', `${candidate.delta.extraLateJobs > 0 ? '+' : ''}${candidate.delta.extraLateJobs} vs clear roads`));
    const coverage = node('td', `${candidate.metrics.completedJobs}/${candidate.metrics.totalJobs} completed`); coverage.append(node('small', `${candidate.metrics.unreachableJobs} unreachable`));
    const verdict = node('td', candidate.verdict === 'not-evaluated' ? 'Not evaluated' : candidate.verdict === 'passed' ? 'Passed supplied limits' : 'Failed supplied limits', `cutoff-${candidate.verdict}`);
    for (const violation of candidate.violations) verdict.append(node('small', violation.reason === 'no-comparable-jobs' ? `${cutoffPolicyLabels[violation.metric]}: no comparable arrivals; requested limit cannot pass.` : `${cutoffPolicyLabels[violation.metric]}: ${violation.actual} > ${violation.limit}`));
    if (candidate.jobComparison) verdict.append(node('small', `${candidate.jobComparison.comparableJobs} comparable arrivals; ${candidate.jobComparison.uncomparableJobs} not comparable.`));
    row.append(time, distance, late, coverage, verdict); return row;
  }));
  $('cutoff-warning').textContent = report.warnings.length ? 'Some sampled schedules leave deliveries unreachable. Skipped work can reduce distance or lateness; these are not equal-service improvements. Compare completed and unreachable counts.' : 'All sampled schedules have zero unreachable deliveries. This does not establish unchanged routes, overall superiority or operational safety.';
  completedCutoff = { experiment: study, source: cutoffSource };
  $('cutoff-results').hidden = false; $('cutoff-export').disabled = false;
  $('cutoff-status').textContent = `${report.candidates.length} sampled times completed. ${policies.length ? `${report.candidates.filter(candidate => candidate.verdict === 'passed').length} passed the supplied limits; ${report.candidates.filter(candidate => candidate.verdict === 'failed').length} failed.` : 'Acceptance not evaluated.'} Workspace unchanged.`;
}
function runCutoffStudy() {
  if (!cutoffIsCurrent() || $('cutoff-run').disabled) return;
  stopCutoff();
  let study, policy;
  const variantId = $('cutoff-variant').value, closureId = $('cutoff-closure').value;
  try { const inputs = readCutoffInputs(); policy = inputs.policy; study = createCutoffExperiment(cutoffSource, variantId, closureId, inputs.times); }
  catch (error) { $('cutoff-status').textContent = `Study not run. ${formatInputError(error)}`; $('cutoff-status').classList.add('error'); return; }
  const id = ++cutoffRevision, source = cutoffSource;
  let currentWorker;
  const fail = error => { stopCutoff(`Study failed. No partial results shown. ${formatInputError(error)}`); $('cutoff-status').classList.add('error'); };
  try { currentWorker = new Worker(new URL('./simulation-worker.js', import.meta.url), { type: 'module' }); }
  catch (error) { fail(error); return; }
  cutoffWorker = currentWorker;
  const current = () => id === cutoffRevision && cutoffWorker === currentWorker && source === cutoffSource && cutoffIsCurrent();
  $('cutoff-status').textContent = `Running one clear-road baseline and ${study.variants.length} sampled schedules… Edit any study input or Cancel to stop this run.`;
  $('cutoff-cancel').hidden = false; $('cutoff-results').setAttribute('aria-busy', 'true');
  currentWorker.onmessage = ({ data }) => {
    if (!current() || data.id !== id) return;
    if (data.error) { fail(new Error(data.error)); return; }
    try {
      const report = summarizeCutoffResults(study, closureId, { baseline: data.baseline, variants: data.variants }, policy);
      finishCutoffRun(); renderCutoffResults(study, report, source.variants.find(variant => variant.id === variantId).name, closureId);
    } catch (error) { fail(error); }
  };
  currentWorker.onerror = event => { if (current()) fail(new Error(event.message || 'Simulation worker failed. Try again.')); };
  try { currentWorker.postMessage({ id, experiment: study }); }
  catch (error) { fail(error); return; }
  cutoffTimeout = setTimeout(() => { if (current()) fail(new Error('Calculation stopped after the 30-second safety limit. Use fewer samples or a smaller source experiment.')); }, 30000);
}
$('cutoff-button').addEventListener('click', openCutoffStudy);
$('cutoff-run').addEventListener('click', runCutoffStudy);
$('cutoff-cancel').addEventListener('click', () => { if (cutoffWorker && cutoffIsCurrent()) stopCutoff('Study run canceled. Inputs and workspace preserved; no partial results shown.'); });
$('cutoff-close').addEventListener('click', () => { stopCutoff(); cutoffSource = null; closeDialog($('cutoff-dialog')); });
$('cutoff-dialog').addEventListener('cancel', () => { stopCutoff(); cutoffSource = null; });
$('cutoff-variant').addEventListener('change', () => { if (cutoffIsCurrent()) { stopCutoff('Source changed. Run again to compare these schedules.'); updateCutoffClosures(); } });
$('cutoff-closure').addEventListener('change', () => { if (cutoffIsCurrent()) { stopCutoff('Closure changed. Run again to compare these schedules.'); updateCutoffSourceDetail(); } });
for (const id of ['cutoff-times', ...Object.keys(cutoffPolicyLabels).map(metric => `cutoff-${metric}`)]) {
  $(id).addEventListener('input', () => { if (cutoffIsCurrent()) { $(id).setAttribute('aria-invalid', 'false'); stopCutoff('Inputs changed. Run again for current results.'); } });
}
$('cutoff-export').addEventListener('click', () => {
  if (!completedCutoff || !cutoffIsCurrent() || completedCutoff.source !== state.experiment) return;
  try {
    const serialized = exportExperiment(completedCutoff.experiment);
    const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' })), link = node('a');
    link.href = url; link.download = 'detourlab-closure-time-study.experiment.json';
    try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    $('cutoff-status').textContent = 'Sampled experiment download requested. It includes schedules only, not policy limits or results. Your workspace is unchanged.';
  } catch (error) { $('cutoff-status').textContent = `Download could not be prepared. ${formatInputError(error)} Your study and workspace are unchanged.`; }
});

$('road-search').addEventListener('input', () => filterRoads());
$('clear-road-search').addEventListener('click', () => { $('road-search').value = ''; filterRoads(); });
$('road-select').addEventListener('change', updateRoadDetails);
$('road-direction').addEventListener('change', updateRoadDetails);
$('toggle-road').addEventListener('click', () => { const edge = selectedRoad(); if (edge) toggleRoad(edge.id); });
$('edit-roads').setAttribute('aria-pressed', 'false');
$('edit-roads').addEventListener('click', () => { if (namedReplay) setView('split'); setEditing(!state.editing); });
for (const view of ['disruption', 'baseline', 'compare', 'split']) $('view-' + view).addEventListener('click', () => {
  if (view !== 'split' || !namedReplay) setView(view);
});
$('exit-named-replay').addEventListener('click', () => {
  if (!namedReplay) return;
  abandonReplayNavigation(); setView('split'); focusFirst([$('view-split')]);
});
$('vehicle-select').addEventListener('change', (event) => { state.selectedVehicle = event.target.value; updateInspector(); });
$('play-button').addEventListener('click', () => { if (state.time >= Number($('timeline').max)) setTime(0); setPlaying(!state.playing); });
$('timeline').addEventListener('input', (event) => { setPlaying(false); setTime(event.target.value); });
$('speed').addEventListener('change', (event) => { state.speed = Number(event.target.value); });
$('replay-button').addEventListener('click', () => { setPlaying(false); setTime(0); });
$('zoom-in').addEventListener('click', () => { state.zoom = Math.min(2.5, state.zoom * 1.2); map.invalidate(); });
$('zoom-out').addEventListener('click', () => { state.zoom = Math.max(.65, state.zoom / 1.2); map.invalidate(); });
$('zoom-reset').addEventListener('click', () => { state.zoom = 1; map.invalidate(); });
$('reset-button').addEventListener('click', () => { if (state.lessonActive) { resetLesson(); focusFirst([$('lesson-clear'), $('return-experiment')]); toast('Lesson reset. Your previous experiment is still kept in memory.'); return; } setEditing(false); setView('disruption'); $('closure-time').value = '300'; loadExperiment(createInitialExperiment()); toast('Original experiment restored: seed 42, Market Bridge closure.'); });
$('export-button').addEventListener('click', () => { const serialized = exportExperiment(state.experiment); const blob = new Blob([serialized], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = node('a'); link.href = url; link.download = `detourlab-experiment-${state.experiment.id}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); toast('All variants exported. Reproduce them with the experiment CLI.'); });
function updateReplayAvailability() {
  const save = $('save-replay'), open = $('open-replay');
  const disabled = state.lessonActive || state.pending || !state.allResults || Boolean(namedReplay);
  const help = namedReplay ? 'Replay bookmarks save a clear-road comparison only. Restore clear-road replay to save a bookmark at this time.' : 'Portable JSON: experiment input + view, no results or URLs. Opening recomputes and restores paused. Return from the lesson to save or open.';
  if ($('replay-help').textContent !== help) $('replay-help').textContent = help;
  if ((disabled && document.activeElement === save) || (state.lessonActive && document.activeElement === open)) focusFirst([$('run-experiment'), $('return-experiment')]);
  save.disabled = disabled; open.disabled = state.lessonActive;
}
function abandonReplayNavigation() {
  replayNavigation += 1;
  if (pendingReplay) $('replay-status').textContent = 'Replay input loaded. Your newer navigation is kept; saved perspective was not restored.';
  pendingReplay = null;
}
function restoreReplay(workerRevision) {
  const pending = pendingReplay; pendingReplay = null;
  if (!pending || pending.revision !== workerRevision || pending.experiment !== state.experiment || pending.importRevision !== importRevision || pending.navigation !== replayNavigation) return;
  const p = pending.perspective, maximum = Number($('timeline').max);
  setPlaying(false); setView(p.view); state.zoom = p.zoom; state.selectedVehicle = p.vehicleId;
  $('vehicle-select').value = p.vehicleId ?? '';
  setTime(Math.min(p.timeS, maximum));
  if (p.vehicleId !== null) updateInspector();
  else {
    $('vehicle-name').textContent = 'No vehicle selected'; $('vehicle-status').textContent = 'Select a vehicle to inspect its route.';
    for (const id of ['route-baseline-distance', 'route-scenario-distance', 'route-baseline-time', 'route-scenario-time']) $(id).textContent = '—';
    $('route-reason').textContent = 'Select a vehicle in either map or the vehicle selector.'; $('route-path').textContent = ''; $('route-path').hidden = true;
    $('job-list').replaceChildren(); $('job-count').textContent = '';
    updateReplayEvents();
  }
  map.invalidate(); baselineMap?.invalidate();
  $('replay-status').textContent = `Replay loaded and recomputed; paused at ${state.time} s, ${p.view} view, zoom ${p.zoom}, vehicle ${p.vehicleId ?? 'none'}.` + (p.timeS > maximum ? ` Saved time ${p.timeS} s exceeds this run; clamped to ${maximum} s.` : '');
}
$('save-replay').addEventListener('click', () => {
  if (state.lessonActive || state.pending || !state.allResults || namedReplay) return;
  try {
    const serialized = exportReplayBookmark(state.experiment, { variantId: state.selectedVariantId, vehicleId: state.selectedVehicle, timeS: state.time, view: state.view, zoom: state.zoom });
    const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' })), link = node('a');
    link.href = url; link.download = 'detourlab.replay.json';
    try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
    $('replay-status').textContent = `Replay download requested at ${state.time} s. Contains experiment input and perspective, not results; opens paused after recomputing.`;
  } catch (error) { $('replay-status').textContent = `Replay could not be saved. ${formatInputError(error)}`; }
});
$('open-replay').addEventListener('click', () => { if (!state.lessonActive) $('replay-input').click(); });
$('replay-input').addEventListener('change', async event => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file || state.lessonActive) return;
  const id = ++importRevision, navigation = replayNavigation; pendingReplay = null;
  try {
    if (file.size > FILE_INPUT_MAX_BYTES) throw new Error('File must be at most 2 MiB.');
    const bytes = await file.arrayBuffer();
    if (id !== importRevision || state.lessonActive) return;
    const bookmark = parseReplayBookmark(decodeFileInput(bytes));
    if (navigation !== replayNavigation) { $('replay-status').textContent = 'Replay opening canceled because you navigated while the file was being read.'; return; }
    loadExperiment(bookmark.experiment, { selectedVariantId: bookmark.perspective.variantId, time: 0, editing: false });
    if (state.pending) pendingReplay = { perspective: bookmark.perspective, experiment: state.experiment, revision, importRevision, navigation };
    $('replay-status').textContent = state.pending ? 'Replay input loaded. Recomputing before restoring the saved perspective, paused.' : 'Replay input loaded, but computation could not start. Run again to retry; saved perspective was not restored.';
  } catch (error) { if (id === importRevision) $('replay-status').textContent = `Replay rejected. ${formatInputError(error)} Current experiment preserved.`; }
});
// User navigation must win over a delayed file read or pending replay restore.
for (const id of ['edit-roads', 'view-disruption', 'view-baseline', 'view-compare', 'view-split', 'play-button', 'replay-button', 'zoom-in', 'zoom-out', 'zoom-reset']) $(id).addEventListener('click', abandonReplayNavigation);
for (const id of ['vehicle-select', 'speed']) $(id).addEventListener('change', abandonReplayNavigation);
$('timeline').addEventListener('input', abandonReplayNavigation);
$('import-button').addEventListener('click', () => { if (!state.lessonActive) $('import-input').click(); });
$('import-input').addEventListener('change', async (event) => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file || state.lessonActive) return;
  const id = ++importRevision;
  try {
    if (file.size > FILE_INPUT_MAX_BYTES) throw new Error('File must be at most 2 MiB.');
    const bytes = await file.arrayBuffer();
    // Newer selections, lesson transitions and Reset supersede asynchronous file reads.
    if (id !== importRevision || state.lessonActive) return;
    const experiment = parseExperiment(decodeFileInput(bytes)); loadExperiment(experiment);
    toast(`Loaded “${experiment.name}”. Comparing ${experiment.variants.length} independent variants.`);
  } catch (error) {
    if (id === importRevision) toast(`Import rejected. ${formatInputError(error)}`, true);
  }
});
$('undo-edit').addEventListener('click', () => restoreEdit('undo'));
$('redo-edit').addEventListener('click', () => restoreEdit('redo'));
$('variant-select').addEventListener('change', event => selectVariant(event.target.value));
$('rename-variant').addEventListener('click', () => {
  const name = $('variant-name').value.trim();
  if (!name || name.length > EXPERIMENT_LIMITS.nameLength) { toast('Give the variant a short nonempty name.', true); return; }
  changedExperiment({ ...state.experiment, variants: state.experiment.variants.map(variant => variant.id === state.selectedVariantId ? { ...variant, name } : variant) }, state.selectedVariantId, 'Rename variant');
});
$('duplicate-variant').addEventListener('click', () => {
  if (state.experiment.variants.length >= EXPERIMENT_LIMITS.maxVariants) return;
  let id = 'variant-1', number = 1; while (state.experiment.variants.some(variant => variant.id === id)) id = `variant-${++number}`;
  const source = activeVariant(); const variant = { id, name: `${source.name.slice(0, 70)} copy`, closures: structuredClone(source.closures) };
  changedExperiment({ ...state.experiment, variants: [...state.experiment.variants, variant] }, id, 'Duplicate variant');
});
$('delete-variant').addEventListener('click', () => {
  if (state.experiment.variants.length <= EXPERIMENT_LIMITS.minVariants) return;
  const variants = state.experiment.variants.filter(variant => variant.id !== state.selectedVariantId); changedExperiment({ ...state.experiment, variants }, variants[0].id, 'Remove variant');
});
$('cancel-run').addEventListener('click', () => { importRevision += 1; cancelComputation(); });
$('run-experiment').addEventListener('click', () => { importRevision += 1; compute(); });
for (const id of ['try-example-button', 'quick-example-button', 'guide-example-button']) $(id).addEventListener('click', () => showLessonConfirmation($(id)));
$('lesson-start').addEventListener('click', startLesson);
$('lesson-cancel').addEventListener('click', () => closeDialog($('lesson-dialog')));
for (const id of ['guide-dialog', 'lesson-dialog', 'review-dialog', 'impact-dialog', 'cutoff-dialog']) {
  const dialog = $(id);
  dialog.addEventListener('keydown', event => containDialogTab(event, dialog));
  dialog.addEventListener('close', () => restoreDialogFocus(dialog));
}
$('return-experiment').addEventListener('click', returnToExperiment);
for (const step of lessonSteps) $('lesson-' + step.id).addEventListener('click', () => {
  if (!state.lessonActive || state.lessonModified || !state.experiment.variants.some(variant => variant.id === step.id)) return;
  setPlaying(false); selectVariant(step.id); setView('compare'); setTime(step.time);
});
for (const id of ['guide-button', 'assumptions-button']) $(id).addEventListener('click', () => { setPlaying(false); openDialog($('guide-dialog'), $(id), $('guide-dialog-title')); });
$('guide-close').addEventListener('click', () => closeDialog($('guide-dialog')));
$('guide-dialog').addEventListener('click', (event) => { if (event.target === $('guide-dialog')) { const bounds = event.target.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog(event.target); } });
window.addEventListener('keydown', (event) => { if (event.code === 'Space' && !['INPUT','BUTTON','SELECT','TEXTAREA'].includes(document.activeElement.tagName) && !$('guide-dialog').open && !$('lesson-dialog').open && !$('review-dialog').open && !$('impact-dialog').open && !$('cutoff-dialog').open) { event.preventDefault(); $('play-button').click(); } });
document.addEventListener('visibilitychange', () => { if (document.hidden) setPlaying(false); });
let previous = performance.now();
function frame(now) { const delta = Math.min((now - previous) / 1000, .1); previous = now; if (state.playing && !state.pending) { setTime(state.time + delta * state.speed); if (state.time >= Number($('timeline').max)) setPlaying(false); } map.render(now); if (state.view === 'split') baselineMap?.render(now); requestAnimationFrame(frame); }
makeRoads(); updateControls(); compute(); requestAnimationFrame(frame);
