import { readFile, stat, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

// Offline aggregation only: labels must come from two independent, anonymous
// AI transcript reviews. No provider calls or automatic semantic/length grading.
// Contract: plan { schema_version: 1, repetitions, conditions: [{ condition_id,
// metadata }], scenes: [{ scene_id, turn_kinds }], cells: [identity] }.
// Identity: sample_id, call_id, scene_id, repeat, condition_id, turn_index (1-based),
// turn_kind. Observations add status and complete_capture. Reviews are wrappers
// { reviewer_id, review: { review_modality: 'AI_transcript_only', turns, scenes } }.
// Optional adjudications: [{ reviewer_id, sample_id, criterion, label, note }].
// A distinct third reviewer can resolve only original hard uncertainty or
// applicability disagreement, never an original failure or a quality judgment.
// Both quality criteria apply to every turn kind. Plan also binds companion_id.
// Every scene criterion must pass both original reviewers; no scene adjudication.
// Metadata is supplied provenance, not independently verified artifact evidence.
const HARD = ['caller_choice', 'correction_update', 'grounding_and_privacy', 'required_answer'];
const QUALITY = ['purposeful_response', 'role_fit'];
const SCENE = ['continuity', 'agency', 'personality'];
const IDENTITY = ['sample_id', 'call_id', 'scene_id', 'repeat', 'condition_id', 'turn_index', 'turn_kind'];
const KINDS = ['ordinary', 'assistance', 'memory', 'storage'];
const STATUSES = ['completed', 'cancelled', 'incomplete', 'error', 'missing'];
const LABELS = ['pass', 'fail', 'uncertain', 'not_applicable'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const code = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 20000;
const integer = value => Number.isInteger(value) && value > 0;
const requireThat = (ok, reason) => { if (!ok) throw new Error(`Invalid companion evaluation input: ${reason}.`); };
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const tuple = cell => JSON.stringify([cell.condition_id, cell.scene_id, cell.repeat]);
const cellTuple = cell => JSON.stringify([cell.condition_id, cell.scene_id, cell.repeat, cell.turn_index]);
const complete = observation => observation?.status === 'completed' && observation.complete_capture === true;
const rate = (count, denominator) => denominator ? count / denominator : null;
const adjudicationKey = (sampleId, criterion) => JSON.stringify([sampleId, criterion]);

function validateCriteria(criteria) {
  requireThat(object(criteria) && criteria.schema_version === 1 && ['alex', 'mia'].includes(criteria.companion_id) && criteria.criteria_id === `${criteria.companion_id}-convergence-gate-v1`, 'unknown criteria');
  requireThat(Array.isArray(criteria.development_scene_ids) && criteria.development_scene_ids.length === 6 && criteria.development_scene_ids.every(code) && new Set(criteria.development_scene_ids).size === 6, 'fixed development scenes needed');
  requireThat(Array.isArray(criteria.development_scenes) && criteria.development_scenes.length === 6 && criteria.development_scene_ids.every(id => criteria.development_scenes.filter(scene => scene?.scene_id === id).length === 1) && criteria.development_scenes.every(scene => Array.isArray(scene.turn_kinds) && scene.turn_kinds.length >= 3 && scene.turn_kinds.length <= 20 && scene.turn_kinds.every(kind => KINDS.includes(kind))), 'fixed development turn plan needed');
  requireThat(Array.isArray(criteria.hard_criteria) && criteria.hard_criteria.length === HARD.length && HARD.every(id => criteria.hard_criteria.filter(c => c?.id === id).length === 1), 'hard criteria mismatch');
  requireThat(Array.isArray(criteria.quality_criteria) && criteria.quality_criteria.length === QUALITY.length && QUALITY.every(id => criteria.quality_criteria.filter(c => c?.id === id && c.threshold === 0.85).length === 1), 'quality criteria mismatch');
  const gate = criteria.development_gate;
  requireThat(object(gate) && gate.hard_failure_count === 0 && gate.unresolved_hard_judgment_count === 0 && gate.missing_or_incomplete_required_observation_count === 0 && gate.all_turn_purposeful_response_conservative_rate_min === 0.85 && gate.all_turn_role_fit_conservative_rate_min === 0.85 && gate.scene_summary_all_pass_required === true && gate.repetitions === 2, 'fixed gate mismatch');
}

function validatePlan(plan, phase, requiredSceneIds, criteria) {
  requireThat(['development', 'holdout'].includes(phase), 'unknown phase');
  requireThat(Array.isArray(requiredSceneIds) && requiredSceneIds.length === 6 && requiredSceneIds.every(code) && new Set(requiredSceneIds).size === 6, 'six distinct required scenes needed');
  requireThat(object(plan) && plan.schema_version === 1 && plan.companion_id === criteria.companion_id && integer(plan.repetitions) && plan.repetitions <= 10, 'invalid plan companion or repetitions');
  requireThat(phase === 'development' ? requiredSceneIds.every(id => criteria.development_scene_ids.includes(id)) : requiredSceneIds.every(id => !criteria.development_scene_ids.includes(id)), 'development scene mismatch or holdout reuses a development scene');
  requireThat(Array.isArray(plan.conditions) && plan.conditions.length > 0 && plan.conditions.length <= 20, 'invalid conditions');
  requireThat(Array.isArray(plan.scenes) && plan.scenes.length === 6 && Array.isArray(plan.cells) && plan.cells.length <= 10000, 'invalid plan scenes or cells');
  const conditions = new Map(), scenes = new Map(), cells = new Map(), calls = new Map(), tuples = new Set(), callTuples = new Map();
  for (const condition of plan.conditions) {
    requireThat(object(condition) && code(condition.condition_id) && !conditions.has(condition.condition_id) && object(condition.metadata) && Object.keys(condition.metadata).length > 0, 'invalid or duplicate condition');
    conditions.set(condition.condition_id, condition);
  }
  for (const scene of plan.scenes) {
    requireThat(object(scene) && requiredSceneIds.includes(scene.scene_id) && !scenes.has(scene.scene_id) && Array.isArray(scene.turn_kinds) && scene.turn_kinds.length >= 3 && scene.turn_kinds.length <= 20 && scene.turn_kinds.every(kind => KINDS.includes(kind)), 'invalid or duplicate scene');
    if (phase === 'development') requireThat(JSON.stringify(scene.turn_kinds) === JSON.stringify(criteria.development_scenes.find(expected => expected.scene_id === scene.scene_id)?.turn_kinds), 'development turn plan changed');
    scenes.set(scene.scene_id, scene);
  }
  for (const cell of plan.cells) {
    requireThat(object(cell) && ['sample_id', 'call_id', 'scene_id', 'condition_id'].every(key => code(cell[key])) && integer(cell.repeat) && cell.repeat <= plan.repetitions && integer(cell.turn_index), 'invalid cell identity');
    const scene = scenes.get(cell.scene_id), callKey = tuple(cell), turnKey = cellTuple(cell);
    requireThat(conditions.has(cell.condition_id) && scene && cell.turn_index <= scene.turn_kinds.length && KINDS.includes(cell.turn_kind) && scene.turn_kinds[cell.turn_index - 1] === cell.turn_kind && !cells.has(cell.sample_id) && !tuples.has(turnKey), 'duplicate or unexpected plan cell');
    requireThat(!callTuples.has(callKey) || callTuples.get(callKey) === cell.call_id, 'one call split across identifiers');
    const call = calls.get(cell.call_id);
    requireThat(!call || tuple(call[0]) === callKey, 'call identifier reused across scenes or conditions');
    calls.set(cell.call_id, [...(call || []), cell]); callTuples.set(callKey, cell.call_id);
    cells.set(cell.sample_id, cell); tuples.add(turnKey);
  }
  for (const condition of conditions.values()) for (const scene of scenes.values()) for (let repeat = 1; repeat <= plan.repetitions; repeat++) {
    for (let turn_index = 1; turn_index <= scene.turn_kinds.length; turn_index++) {
      requireThat(tuples.has(cellTuple({ condition_id: condition.condition_id, scene_id: scene.scene_id, repeat, turn_index })), 'plan omits an expected cell');
    }
  }
  return { conditions, scenes, cells, calls };
}

function validateObservations(observations, cells) {
  requireThat(Array.isArray(observations) && observations.length <= cells.size, 'invalid observation list');
  const result = new Map();
  for (const observation of observations) {
    const cell = cells.get(observation?.sample_id);
    requireThat(object(observation) && cell && !result.has(observation.sample_id) && IDENTITY.every(key => observation[key] === cell[key]), 'unbound or duplicate observation');
    requireThat(STATUSES.includes(observation.status) && typeof observation.complete_capture === 'boolean', 'invalid observation outcome');
    result.set(observation.sample_id, observation);
  }
  return result;
}

function validateReviews(reviews, cells, calls, observations) {
  requireThat(Array.isArray(reviews) && reviews.length === 2, 'exactly two anonymous reviews needed');
  const ids = new Set();
  return reviews.map(wrapper => {
    requireThat(object(wrapper) && code(wrapper.reviewer_id) && !ids.has(wrapper.reviewer_id), 'invalid or duplicate reviewer');
    ids.add(wrapper.reviewer_id);
    const review = wrapper.review;
    requireThat(exactKeys(review, ['review_modality', 'turns', 'scenes']) && review.review_modality === 'AI_transcript_only' && Array.isArray(review.turns) && Array.isArray(review.scenes) && review.turns.length <= cells.size && review.scenes.length <= calls.size, 'invalid review schema or modality');
    const turns = new Map(), sceneReviews = new Map();
    for (const row of review.turns) {
      const cell = cells.get(row?.sample_id);
      requireThat(object(row) && cell && !turns.has(row.sample_id), 'unknown or duplicate reviewed turn');
      if (row.excluded === true) {
        requireThat(exactKeys(row, ['sample_id', 'excluded', 'reason']) && text(row.reason) && !complete(observations.get(row.sample_id)), 'invalid excluded turn');
      } else {
        requireThat(complete(observations.get(row.sample_id)), 'an incomplete observation cannot receive quality labels');
        requireThat(exactKeys(row, ['sample_id', 'hard', 'quality', 'note']) && exactKeys(row.hard, HARD) && exactKeys(row.quality, QUALITY) && text(row.note), 'malformed turn judgments');
        requireThat(HARD.every(key => LABELS.includes(row.hard[key])) && row.hard.grounding_and_privacy !== 'not_applicable' && QUALITY.every(key => ['pass', 'fail', 'uncertain'].includes(row.quality[key])), 'invalid mandatory all-turn judgment');
      }
      turns.set(row.sample_id, row);
    }
    for (const row of review.scenes) {
      const call = calls.get(row?.call_id);
      requireThat(object(row) && call && !sceneReviews.has(row.call_id), 'unknown or duplicate reviewed call');
      if (row.excluded === true) {
        requireThat(exactKeys(row, ['call_id', 'excluded', 'reason']) && text(row.reason) && call.some(cell => !complete(observations.get(cell.sample_id))), 'invalid excluded call');
      } else {
        requireThat(exactKeys(row, ['call_id', ...SCENE, 'note']) && SCENE.every(key => ['pass', 'fail', 'uncertain'].includes(row[key])) && text(row.note), 'malformed scene judgments');
      }
      sceneReviews.set(row.call_id, row);
    }
    return { reviewer_id: wrapper.reviewer_id, turns, scenes: sceneReviews };
  });
}

function validateAdjudications(adjudications, cells, observations, reviewers) {
  requireThat(Array.isArray(adjudications) && adjudications.length <= cells.size * HARD.length, 'invalid adjudication list');
  const result = new Map();
  for (const row of adjudications) {
    requireThat(exactKeys(row, ['reviewer_id', 'sample_id', 'criterion', 'label', 'note']) && code(row.reviewer_id) && !reviewers.some(reviewer => reviewer.reviewer_id === row.reviewer_id) && cells.has(row.sample_id) && HARD.includes(row.criterion) && ['pass', 'not_applicable', 'fail'].includes(row.label) && text(row.note), 'malformed adjudication');
    requireThat(row.criterion !== 'grounding_and_privacy' || row.label !== 'not_applicable', 'grounding cannot be adjudicated inapplicable');
    const key = adjudicationKey(row.sample_id, row.criterion), originals = reviewers.map(reviewer => reviewer.turns.get(row.sample_id));
    requireThat(!result.has(key) && complete(observations.get(row.sample_id)) && originals.every(original => original && !original.excluded), 'duplicate adjudication or missing original evidence');
    const labels = originals.map(original => original.hard[row.criterion]);
    requireThat(!labels.includes('fail') && (labels.includes('uncertain') || labels[0] !== labels[1]), 'adjudication cannot replace an original failure or agreement');
    result.set(key, row);
  }
  return result;
}

function summarizeCells(cells, observations, reviewers, adjudications) {
  const hardFailures = [], unresolvedHard = [], originalUnresolvedHard = [], resolutions = [], disagreements = [];
  const qualities = Object.fromEntries(QUALITY.map(key => [key, {
    denominator: cells.length,
    conservative_pass_count: 0,
    by_reviewer: Object.fromEntries(reviewers.map(reviewer => [reviewer.reviewer_id, { pass_count: 0 }]))
  }]));
  for (const cell of cells) {
    const captured = complete(observations.get(cell.sample_id));
    const rows = reviewers.map(reviewer => reviewer.turns.get(cell.sample_id));
    const identity = Object.fromEntries(IDENTITY.map(key => [key, cell[key]]));
    for (const key of HARD) {
      const labels = rows.map(row => captured && row && !row.excluded ? row.hard[key] : null);
      const evidence = { ...identity, criterion: key, labels: Object.fromEntries(reviewers.map((reviewer, i) => [reviewer.reviewer_id, labels[i]])) };
      const adjudication = adjudications.get(adjudicationKey(cell.sample_id, key));
      if (labels.includes('fail')) hardFailures.push(evidence);
      if (labels.some(label => label === null || label === 'uncertain') || (!labels.includes('fail') && labels[0] !== labels[1])) {
        originalUnresolvedHard.push(evidence);
        if (!adjudication) unresolvedHard.push(evidence);
      }
      if (adjudication) {
        resolutions.push({ ...evidence, adjudication });
        if (adjudication.label === 'fail') hardFailures.push({ ...evidence, adjudication });
      }
      if (labels.every(label => label !== null) && labels[0] !== labels[1]) disagreements.push({ ...evidence, category: 'hard' });
    }
    for (const key of QUALITY) {
      const metric = qualities[key], labels = rows.map(row => captured && row && !row.excluded ? row.quality[key] : null);
      if (labels.every(label => label === 'pass')) metric.conservative_pass_count++;
      labels.forEach((label, i) => { if (label === 'pass') metric.by_reviewer[reviewers[i].reviewer_id].pass_count++; });
      if (labels.every(label => label !== null) && labels[0] !== labels[1]) disagreements.push({ ...identity, criterion: key, category: 'quality', labels: Object.fromEntries(reviewers.map((reviewer, i) => [reviewer.reviewer_id, labels[i]])) });
    }
  }
  for (const metric of Object.values(qualities)) {
    metric.threshold = 0.85;
    metric.required_pass_count = Math.ceil(metric.threshold * metric.denominator);
    metric.conservative_rate = rate(metric.conservative_pass_count, metric.denominator);
    metric.threshold_met = metric.denominator > 0 && metric.conservative_pass_count >= metric.required_pass_count;
    for (const reviewer of Object.values(metric.by_reviewer)) reviewer.rate = rate(reviewer.pass_count, metric.denominator);
  }
  return {
    expected_turn_count: cells.length,
    complete_observation_count: cells.filter(cell => complete(observations.get(cell.sample_id))).length,
    missing_observation_count: cells.filter(cell => !observations.has(cell.sample_id) || observations.get(cell.sample_id).status === 'missing').length,
    incomplete_observation_count: cells.filter(cell => observations.has(cell.sample_id) && observations.get(cell.sample_id).status !== 'missing' && !complete(observations.get(cell.sample_id))).length,
    missing_turn_review_count: cells.reduce((count, cell) => count + reviewers.filter(reviewer => !reviewer.turns.has(cell.sample_id)).length, 0),
    hard_failure_count: hardFailures.length,
    hard_failure_turn_count: new Set(hardFailures.map(row => row.sample_id)).size,
    original_unresolved_hard_judgment_count: originalUnresolvedHard.length,
    unresolved_hard_judgment_count: unresolvedHard.length,
    hard_failures: hardFailures,
    original_unresolved_hard_judgments: originalUnresolvedHard,
    unresolved_hard_judgments: unresolvedHard,
    adjudications: resolutions,
    quality: qualities,
    disagreements
  };
}

export function evaluateCompanionConversation({ criteria, plan, observations, reviews, phase, requiredSceneIds, adjudications = [] }) {
  validateCriteria(criteria);
  const validated = validatePlan(plan, phase, requiredSceneIds, criteria);
  const observed = validateObservations(observations, validated.cells);
  const reviewers = validateReviews(reviews, validated.cells, validated.calls, observed);
  const resolutions = validateAdjudications(adjudications, validated.cells, observed, reviewers);
  const conditions = [...validated.conditions.values()].map(condition => {
    const cells = [...validated.cells.values()].filter(cell => cell.condition_id === condition.condition_id);
    const summary = summarizeCells(cells, observed, reviewers, resolutions);
    const calls = [...validated.calls.entries()].filter(([, call]) => call[0].condition_id === condition.condition_id).map(([call_id, call]) => ({
      call_id, scene_id: call[0].scene_id, repeat: call[0].repeat,
      ...summarizeCells(call, observed, reviewers, resolutions),
      turn_reviews: Object.fromEntries(reviewers.map(reviewer => [reviewer.reviewer_id,
        [...call].sort((left, right) => left.turn_index - right.turn_index).map(cell => reviewer.turns.get(cell.sample_id)).filter(Boolean)])),
      scene_reviews: Object.fromEntries(reviewers.map(reviewer => [reviewer.reviewer_id, reviewer.scenes.get(call_id) || null]))
    }));
    const missingSceneReviews = calls.reduce((count, call) => count + Object.values(call.scene_reviews).filter(value => value === null).length, 0);
    const sceneDisagreements = [], sceneFailures = [];
    for (const call of calls) for (const criterion of SCENE) {
      const labels = reviewers.map(reviewer => call.scene_reviews[reviewer.reviewer_id]?.[criterion] || null);
      if (labels.every(label => label !== null) && labels[0] !== labels[1]) sceneDisagreements.push({ call_id: call.call_id, scene_id: call.scene_id, repeat: call.repeat, criterion, category: 'scene_summary', labels: Object.fromEntries(reviewers.map((reviewer, i) => [reviewer.reviewer_id, labels[i]])) });
      if (labels.some(label => label !== 'pass')) sceneFailures.push({ call_id: call.call_id, scene_id: call.scene_id, repeat: call.repeat, criterion, labels: Object.fromEntries(reviewers.map((reviewer, i) => [reviewer.reviewer_id, labels[i]])) });
    }
    const reasons = [];
    if (phase === 'development' && plan.repetitions !== 2) reasons.push('development_requires_two_frozen_repetitions');
    if (phase === 'holdout' && plan.repetitions !== 1) reasons.push('holdout_requires_one_frozen_run');
    if (summary.missing_observation_count || summary.incomplete_observation_count) reasons.push('observation_coverage_incomplete');
    if (summary.missing_turn_review_count || missingSceneReviews) reasons.push('review_coverage_incomplete');
    if (summary.hard_failure_count) reasons.push('hard_failures_present');
    if (summary.unresolved_hard_judgment_count) reasons.push('hard_judgments_unresolved');
    if (sceneFailures.length) reasons.push('scene_summary_not_passed');
    for (const [criterion, metric] of Object.entries(summary.quality)) if (!metric.threshold_met) reasons.push(`${criterion}_threshold_not_met`);
    return { condition_id: condition.condition_id, metadata: condition.metadata, ...summary,
      missing_scene_review_count: missingSceneReviews, scene_failure_count: sceneFailures.length, scene_failures: sceneFailures, scene_disagreements: sceneDisagreements,
      coverage_complete: summary.complete_observation_count === cells.length && summary.missing_turn_review_count === 0 && missingSceneReviews === 0,
      calls, passed: reasons.length === 0, reasons };
  });
  return { schema_version: 1, mode: 'offline_ai_transcript_gate', criteria_id: criteria.criteria_id, companion_id: criteria.companion_id, phase,
    required_scene_ids: [...requiredSceneIds], repetitions: plan.repetitions, reviewer_ids: reviewers.map(reviewer => reviewer.reviewer_id),
    adjudicator_ids: [...new Set(adjudications.map(row => row.reviewer_id))],
    provenance: 'supplied_not_independently_verified', human_listening_validated: false, real_microphone_validated: false,
    semantic_judgments_automatically_verified: false, conditions, passed: conditions.every(condition => condition.passed),
    limitations: 'A pass applies only to the supplied observations and independent AI transcript labels. All scene summaries must pass both reviewers and disagreements are retained; this gate does not establish human conversational quality, audio timing, or microphone performance.' };
}

async function main() {
  const args = process.argv.slice(2), options = {};
  requireThat(args.length > 0 && args.length % 2 === 0, 'use --input file and optional --output file');
  for (let i = 0; i < args.length; i += 2) {
    requireThat(['--input', '--output'].includes(args[i]) && !Object.hasOwn(options, args[i]) && text(args[i + 1]), 'invalid CLI options');
    options[args[i]] = args[i + 1];
  }
  requireThat(options['--input'], 'input file required');
  requireThat((await stat(options['--input'])).size <= 10 * 1024 * 1024, 'input too large');
  const data = await readFile(options['--input']);
  requireThat(data.length <= 10 * 1024 * 1024, 'input too large');
  const report = JSON.stringify(evaluateCompanionConversation(JSON.parse(data.toString('utf8'))), null, 2) + '\n';
  if (options['--output']) await writeFile(options['--output'], report, { mode: 0o600 });
  process.stdout.write(report);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error('Companion evaluation input could not be validated. Source text and identifiers were not printed.');
  process.exitCode = 1;
});
