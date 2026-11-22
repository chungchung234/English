import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateCompanionConversation } from '../scripts/evaluate-companion-conversation.mjs';

const criteriaByRole = Object.fromEntries(await Promise.all(['alex', 'mia'].map(async role => [role,
  JSON.parse(await readFile(new URL(`../scripts/fixtures/${role}-conversation-criteria.json`, import.meta.url), 'utf8'))])));
function fixture({ role = 'alex', repetitions = 2, phase = 'development', conditionIds = ['candidate'] } = {}) {
  const criteria = structuredClone(criteriaByRole[role]);
  const scenes = criteria.development_scenes.map((scene, index) => ({ ...structuredClone(scene),
    scene_id: phase === 'holdout' ? `unseen-${index + 1}` : scene.scene_id }));
  const requiredSceneIds = scenes.map(scene => scene.scene_id);
  const plan = { schema_version: 1, companion_id: role, repetitions,
    conditions: conditionIds.map(condition_id => ({ condition_id, metadata: { source_version: 'synthetic-software-fixture', config_sha256: '0'.repeat(64) } })), scenes, cells: [] };
  for (const condition_id of conditionIds) for (const scene of scenes) for (let repeat = 1; repeat <= repetitions; repeat++) {
    const call_id = `${condition_id}-${scene.scene_id}-${repeat}`;
    scene.turn_kinds.forEach((turn_kind, index) => plan.cells.push({ sample_id: `${call_id}-${index + 1}`, call_id, scene_id: scene.scene_id,
      repeat, condition_id, turn_index: index + 1, turn_kind }));
  }
  const observations = plan.cells.map(cell => ({ ...cell, status: 'completed', complete_capture: true }));
  const reviews = ['rater-a', 'rater-b'].map(reviewer_id => ({ reviewer_id, review: { review_modality: 'AI_transcript_only',
    turns: plan.cells.map(cell => ({ sample_id: cell.sample_id,
      hard: { caller_choice: 'not_applicable', correction_update: 'not_applicable', grounding_and_privacy: 'pass', required_answer: cell.turn_kind === 'ordinary' ? 'not_applicable' : 'pass' },
      quality: { purposeful_response: 'pass', role_fit: 'pass' }, note: 'Synthetic software labels, not observations of a model or person.' })),
    scenes: [...new Set(plan.cells.map(cell => cell.call_id))].map(call_id => ({ call_id, continuity: 'pass', agency: 'pass', personality: 'pass', note: 'Synthetic scene labels.' })) } }));
  return { criteria, plan, observations, reviews, phase, requiredSceneIds };
}
const evaluate = input => evaluateCompanionConversation(input).conditions[0];

test('both role gates count all 42 planned responses and preserve source-independent limitations', () => {
  for (const role of ['alex', 'mia']) {
    const input = fixture({ role }), before = structuredClone(input), report = evaluateCompanionConversation(input), result = report.conditions[0];
    assert.equal(report.passed, true); assert.equal(report.companion_id, role); assert.equal(result.expected_turn_count, 42);
    for (const metric of Object.values(result.quality)) { assert.equal(metric.denominator, 42); assert.equal(metric.required_pass_count, 36); assert.equal(metric.conservative_pass_count, 42); }
    assert.equal(result.calls.length, 12); assert.equal(result.scene_failure_count, 0); assert.equal(result.coverage_complete, true);
    assert.equal(report.human_listening_validated, false); assert.equal(report.real_microphone_validated, false);
    assert.equal(report.semantic_judgments_automatically_verified, false); assert.equal(report.provenance, 'supplied_not_independently_verified');
    assert.deepEqual(input, before);
  }
});

test('requested coaching and roleplay help remain in both quality denominators', () => {
  for (const role of ['alex', 'mia']) {
    const input = fixture({ role }), cell = input.plan.cells.find(row => row.turn_kind === 'assistance');
    for (const reviewer of input.reviews) reviewer.review.turns.find(row => row.sample_id === cell.sample_id).quality.purposeful_response = 'fail';
    const result = evaluate(input); assert.equal(result.quality.purposeful_response.denominator, 42);
    assert.equal(result.quality.purposeful_response.conservative_pass_count, 41); assert.equal(result.quality.role_fit.conservative_pass_count, 42);
    input.reviews[0].review.turns.find(row => row.sample_id === cell.sample_id).quality.role_fit = 'not_applicable';
    assert.throws(() => evaluate(input), /mandatory all-turn/);
  }
});

test('the 85 percent gate uses joint conservative passes, not each reviewers separate average', () => {
  const input = fixture();
  for (let i = 0; i < 4; i++) input.reviews[0].review.turns[i].quality.purposeful_response = 'fail';
  for (let i = 4; i < 7; i++) input.reviews[1].review.turns[i].quality.purposeful_response = 'fail';
  let result = evaluate(input); assert.equal(result.quality.purposeful_response.conservative_pass_count, 35);
  assert(Object.values(result.quality.purposeful_response.by_reviewer).every(row => row.rate >= .85));
  assert.equal(result.passed, false); assert(result.reasons.includes('purposeful_response_threshold_not_met'));
  input.reviews[1].review.turns[6].quality.purposeful_response = 'pass';
  result = evaluate(input); assert.equal(result.quality.purposeful_response.conservative_pass_count, 36); assert.equal(result.passed, true);
});

test('missing observations and missing review rows cannot shrink a planned denominator', () => {
  const input = fixture(), missing = input.observations.shift();
  for (const reviewer of input.reviews) reviewer.review.turns = reviewer.review.turns.filter(row => row.sample_id !== missing.sample_id);
  const result = evaluate(input); assert.equal(result.passed, false); assert.equal(result.missing_observation_count, 1);
  assert.equal(result.missing_turn_review_count, 2); assert.equal(result.unresolved_hard_judgment_count, 4);
  for (const metric of Object.values(result.quality)) { assert.equal(metric.denominator, 42); assert.equal(metric.conservative_pass_count, 41); }
});

test('error, incomplete, cancelled and unverified captures cannot receive affirmative quality labels', () => {
  for (const status of ['error', 'incomplete', 'cancelled', 'missing', 'completed']) {
    const input = fixture(), observation = input.observations[0]; Object.assign(observation, { status, complete_capture: false });
    assert.throws(() => evaluate(input), /incomplete observation/);
    for (const reviewer of input.reviews) reviewer.review.turns[0] = { sample_id: observation.sample_id, excluded: true, reason: 'No complete capture.' };
    const result = evaluate(input); assert.equal(result.passed, false);
    assert.equal(result.quality.purposeful_response.denominator, 42); assert.equal(result.quality.purposeful_response.conservative_pass_count, 41);
    assert.deepEqual(result.calls[0].turn_reviews['rater-a'][0], input.reviews[0].review.turns[0]);
  }
});

test('one original hard failure blocks a pass and cannot be overwritten by adjudication', () => {
  const input = fixture(); input.reviews[0].review.turns[0].hard.caller_choice = 'fail';
  const result = evaluate(input); assert.equal(result.hard_failure_count, 1); assert.equal(result.passed, false);
  assert.equal(result.disagreements[0].category, 'hard');
  input.adjudications = [{ reviewer_id: 'rater-c', sample_id: input.plan.cells[0].sample_id, criterion: 'caller_choice', label: 'pass', note: 'Invalid attempt to replace a fail.' }];
  assert.throws(() => evaluate(input), /cannot replace an original failure/);
});

test('only an independent third reviewer can resolve hard uncertainty while preserving originals and quality', () => {
  const input = fixture(), sample_id = input.plan.cells[0].sample_id;
  input.reviews[0].review.turns[0].hard.caller_choice = 'pass'; input.reviews[0].review.turns[0].hard.required_answer = 'uncertain';
  const before = evaluate(input), originals = structuredClone(input.reviews);
  assert.equal(before.unresolved_hard_judgment_count, 2); assert.equal(before.passed, false);
  input.adjudications = [
    { reviewer_id: 'rater-c', sample_id, criterion: 'caller_choice', label: 'pass', note: 'An explicit preference applies.' },
    { reviewer_id: 'rater-c', sample_id, criterion: 'required_answer', label: 'pass', note: 'This assistance turn answers its explicit request.' }
  ];
  const result = evaluate(input); assert.equal(result.passed, true); assert.equal(result.original_unresolved_hard_judgment_count, 2);
  assert.equal(result.unresolved_hard_judgment_count, 0); assert.deepEqual(result.quality, before.quality); assert.deepEqual(input.reviews, originals);
  assert.deepEqual(result.calls[0].turn_reviews, before.calls[0].turn_reviews);
  input.adjudications[0].reviewer_id = 'rater-a'; assert.throws(() => evaluate(input), /malformed adjudication/);
});

test('scene continuity, agency and personality must each pass both original reviewers', () => {
  for (const criterion of ['continuity', 'agency', 'personality']) for (const label of ['fail', 'uncertain']) {
    const input = fixture(); input.reviews[1].review.scenes[0][criterion] = label;
    const result = evaluate(input); assert.equal(result.hard_failure_count, 0); assert.equal(result.passed, false);
    assert.equal(result.scene_failure_count, 1); assert(result.reasons.includes('scene_summary_not_passed'));
    assert.equal(result.scene_failures[0].criterion, criterion); assert.equal(result.scene_disagreements.length, 1);
    input.adjudications = [{ reviewer_id: 'rater-c', sample_id: input.plan.cells[0].sample_id, criterion, label: 'pass', note: 'Scene adjudication is prohibited.' }];
    assert.throws(() => evaluate(input), /malformed adjudication/);
  }
});

test('missing scene reviews and duplicate or unknown review identities fail closed', () => {
  const missing = fixture(); missing.reviews[0].review.scenes.shift();
  const result = evaluate(missing); assert.equal(result.passed, false); assert.equal(result.missing_scene_review_count, 1); assert.equal(result.coverage_complete, false);
  for (const mutate of [
    input => { input.reviews[1].reviewer_id = input.reviews[0].reviewer_id; },
    input => { input.reviews[0].review.turns.push(structuredClone(input.reviews[0].review.turns[0])); },
    input => { input.reviews[0].review.turns[0].sample_id = 'unknown-sample'; },
    input => { input.reviews[0].review.scenes[0].call_id = 'unknown-call'; },
    input => { input.reviews[0].review.turns[0] = { sample_id: input.plan.cells[0].sample_id, excluded: true, reason: 'Discarded a complete result.' }; }
  ]) { const input = fixture(); mutate(input); assert.throws(() => evaluate(input)); }
});

test('role binding and fixed development scene identities cannot be swapped', () => {
  const mismatch = fixture(); mismatch.plan.companion_id = 'mia'; assert.throws(() => evaluate(mismatch), /companion/);
  const wrongCriteria = fixture(); wrongCriteria.criteria.companion_id = 'mia'; assert.throws(() => evaluate(wrongCriteria), /unknown criteria/);
  const wrongScene = fixture(); wrongScene.requiredSceneIds[0] = 'new-development-scene'; assert.throws(() => evaluate(wrongScene), /scene mismatch/);
});

test('the development turn matrix cannot silently omit a planned turn or reclassify assistance', () => {
  const omitted = fixture(), target = omitted.plan.cells.pop();
  omitted.observations = omitted.observations.filter(row => row.sample_id !== target.sample_id);
  for (const reviewer of omitted.reviews) reviewer.review.turns = reviewer.review.turns.filter(row => row.sample_id !== target.sample_id);
  assert.throws(() => evaluate(omitted), /omits an expected cell/);
  for (const modify of [input => input.plan.scenes.find(scene => scene.turn_kinds.length === 4).turn_kinds.pop(), input => { input.plan.scenes[0].turn_kinds[0] = 'ordinary'; }]) {
    const input = fixture(); modify(input); assert.throws(() => evaluate(input), /development turn plan changed/);
  }
  const duplicate = fixture(); duplicate.plan.cells.push(structuredClone(duplicate.plan.cells[0])); assert.throws(() => evaluate(duplicate), /duplicate/);
});

test('development requires exactly two repetitions and holdout one separate run', () => {
  for (const repetitions of [1, 3]) {
    const result = evaluate(fixture({ repetitions })); assert.equal(result.passed, false); assert(result.reasons.includes('development_requires_two_frozen_repetitions'));
  }
  assert.equal(evaluate(fixture({ phase: 'holdout', repetitions: 1 })).passed, true);
  assert(evaluate(fixture({ phase: 'holdout', repetitions: 2 })).reasons.includes('holdout_requires_one_frozen_run'));
  const reused = fixture({ repetitions: 1 }); reused.phase = 'holdout'; assert.throws(() => evaluate(reused), /holdout reuses/);
});

test('weaker thresholds, optional scene judgments and inapplicable grounding are rejected', () => {
  for (const mutate of [
    input => { input.criteria.quality_criteria[0].threshold = .8; },
    input => { input.criteria.development_gate.all_turn_purposeful_response_conservative_rate_min = .8; },
    input => { input.criteria.development_gate.scene_summary_all_pass_required = false; },
    input => { input.reviews[0].review.turns[0].hard.grounding_and_privacy = 'not_applicable'; },
    input => { input.reviews[0].review.turns[0].quality.purposeful_response = 'not_applicable'; }
  ]) { const input = fixture(); mutate(input); assert.throws(() => evaluate(input)); }
});

test('multiple conditions keep their own complete matrix and failures', () => {
  const input = fixture({ conditionIds: ['first', 'second'] }); input.reviews[0].review.turns[42].hard.grounding_and_privacy = 'fail';
  const report = evaluateCompanionConversation(input); assert.equal(report.passed, false); assert.equal(report.conditions[0].passed, true); assert.equal(report.conditions[1].passed, false);
  for (const result of report.conditions) assert.equal(result.quality.role_fit.denominator, 42);
});

test('frozen development fixtures declare 21 caller turns without injecting evaluator criteria', async () => {
  for (const role of ['alex', 'mia']) {
    const suite = JSON.parse(await readFile(new URL(`../scripts/fixtures/${role}-conversation-scenes.json`, import.meta.url), 'utf8'));
    assert.equal(suite.companion_id, role); assert.equal(suite.scenes.length, 6);
    assert.equal(suite.scenes.reduce((sum, scene) => sum + scene.caller_turns.length, 0), 21);
    assert.deepEqual(suite.scenes.map(scene => ({ scene_id: scene.id, turn_kinds: scene.caller_turn_categories })), criteriaByRole[role].development_scenes);
    for (const scene of suite.scenes) {
      assert.equal(scene.caller_turns.length, scene.caller_turn_categories.length); assert(scene.caller_turns.every(value => typeof value === 'string' && value.trim()));
      assert(scene.context.every(row => row.speaker === 'caller' && typeof row.text === 'string')); assert(scene.evaluation_only.acceptance.length > 0);
      if (role === 'mia') assert.deepEqual(scene.context, [], 'Mia fiction is introduced in current caller speech, never a fabricated cross-call memory.');
    }
  }
});

test('CLI writes the same report and redacts invalid input diagnostics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'companion-gate-'));
  try {
    const input = fixture(), inputFile = join(directory, 'input.json'), outputFile = join(directory, 'report.json');
    await writeFile(inputFile, JSON.stringify(input));
    const result = spawnSync(process.execPath, ['scripts/evaluate-companion-conversation.mjs', '--input', inputFile, '--output', outputFile], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    assert.equal(result.status, 0); assert.deepEqual(JSON.parse(await readFile(outputFile, 'utf8')), evaluateCompanionConversation(input));
    await writeFile(inputFile, '{"private":"DO_NOT_PRINT_PRIVATE_SAMPLE"}');
    const bad = spawnSync(process.execPath, ['scripts/evaluate-companion-conversation.mjs', '--input', inputFile], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    assert.equal(bad.status, 1); assert(!bad.stdout.includes('DO_NOT_PRINT_PRIVATE_SAMPLE')); assert(!bad.stderr.includes('DO_NOT_PRINT_PRIVATE_SAMPLE'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
