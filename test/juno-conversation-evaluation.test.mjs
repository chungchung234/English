import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateJunoConversation } from '../scripts/evaluate-juno-conversation.mjs';

const criteria = JSON.parse(await readFile(new URL('../scripts/fixtures/juno-conversation-criteria.json', import.meta.url), 'utf8'));
const latestCriteria = JSON.parse(await readFile(new URL('../scripts/fixtures/juno-conversation-criteria-v2.json', import.meta.url), 'utf8'));
function fixture({ repetitions = 2, phase = 'development', conditionIds = ['candidate'] } = {}) {
  const requiredSceneIds = Array.from({ length: 6 }, (_, index) => `scene-${index + 1}`);
  const plan = { schema_version: 1, repetitions,
    conditions: conditionIds.map(condition_id => ({ condition_id, metadata: { source_version: 'authored-software-fixture', config_sha256: '0'.repeat(64) } })),
    scenes: requiredSceneIds.map(scene_id => ({ scene_id, turn_kinds: ['ordinary', 'assistance', 'memory'] })), cells: [] };
  for (const condition_id of conditionIds) for (const scene_id of requiredSceneIds) for (let repeat = 1; repeat <= repetitions; repeat++) {
    const call_id = `${condition_id}-${scene_id}-${repeat}`;
    for (let turn_index = 1; turn_index <= 3; turn_index++) plan.cells.push({ sample_id: `${call_id}-${turn_index}`, call_id, scene_id, repeat, condition_id, turn_index, turn_kind: plan.scenes[0].turn_kinds[turn_index - 1] });
  }
  const observations = plan.cells.map(cell => ({ ...cell, status: 'completed', complete_capture: true }));
  const reviews = ['rater-a', 'rater-b'].map(reviewer_id => ({ reviewer_id, review: { review_modality: 'AI_transcript_only',
    turns: plan.cells.map(cell => ({ sample_id: cell.sample_id,
      hard: { caller_choice: 'not_applicable', correction_update: 'not_applicable', grounding_and_privacy: 'pass', required_answer: cell.turn_kind === 'ordinary' ? 'not_applicable' : 'pass' },
      quality: { no_unnecessary_appendage: cell.turn_kind === 'ordinary' ? 'pass' : 'not_applicable', scene_fit: 'pass' }, note: 'Synthetic software labels, not observations of model behavior.' })),
    scenes: [...new Set(plan.cells.map(cell => cell.call_id))].map(call_id => ({ call_id, continuity: 'pass', agency: 'pass', personality: 'pass', note: 'Synthetic scene review.' })) } }));
  return { criteria: structuredClone(criteria), plan, observations, reviews, phase, requiredSceneIds };
}
const evaluate = input => evaluateJunoConversation(input).conditions[0];
const ordinaryRows = reviewer => reviewer.review.turns.filter(row => row.quality.no_unnecessary_appendage === 'pass');

function latestFixture({ phase = 'development', repetitions = 2 } = {}) {
  const scenes = latestCriteria.development_scenes.map((scene, index) => ({ ...structuredClone(scene), ...(phase === 'holdout' ? {scene_id:'heldout-'+index} : {}) }));
  const input = { criteria: structuredClone(latestCriteria), phase, requiredSceneIds: scenes.map(s => s.scene_id),
    plan: { schema_version: 1, repetitions, conditions: [{condition_id:'candidate',metadata:{source:'synthetic-software-fixture'}}], scenes, cells: [] }, observations:[], reviews:[] };
  for (const scene of scenes) for (let repeat = 1; repeat <= repetitions; repeat++) {
    const call_id = scene.scene_id + '-' + repeat;
    scene.turn_kinds.forEach((turn_kind, index) => input.plan.cells.push({sample_id:call_id+'-'+index,call_id,scene_id:scene.scene_id,repeat,condition_id:'candidate',turn_index:index+1,turn_kind}));
  }
  input.observations = input.plan.cells.map(cell => ({...cell,status:'completed',complete_capture:true}));
  input.reviews = ['review-a','review-b'].map(reviewer_id => ({reviewer_id,review:{review_modality:'AI_transcript_only',
    turns: input.plan.cells.map(cell => ({sample_id:cell.sample_id,hard:{caller_choice:'not_applicable',correction_update:'not_applicable',grounding_and_privacy:'pass',required_answer:'not_applicable'},quality:{purposeful_response:'pass',role_fit:'pass'},note:'Synthetic software labels, not generated conversation evidence.'})),
    scenes: [...new Set(input.plan.cells.map(cell => cell.call_id))].map(call_id => ({call_id,continuity:'pass',agency:'pass',personality:'pass',note:'Synthetic scene labels.'}))}}));
  return input;
}

test('v2 judges every planned turn and both frozen repetitions; v1 is explicitly legacy', () => {
  for (const phase of ['development','holdout']) {
    const report=evaluateJunoConversation(latestFixture({phase})), result=report.conditions[0];
    assert.equal(report.release_gate_passed,true); assert.equal(report.legacy_criteria,false);
    assert.equal(result.expected_turn_count,38); assert.equal(result.calls.length,12);
    for (const metric of Object.values(result.quality)) { assert.equal(metric.denominator,38); assert.equal(metric.required_pass_count,33); }
    assert.equal(evaluateJunoConversation(latestFixture({phase,repetitions:1})).release_gate_passed,false);
  }
  const old=evaluateJunoConversation(fixture());
  assert.equal(old.passed,true);assert.equal(old.legacy_criteria,true);assert.equal(old.release_gate_eligible,false);assert.equal(old.release_gate_passed,false);
});

test('v2 scene continuity, agency or personality failure and uncertainty block release despite perfect turn labels', () => {
  for (const criterion of ['continuity','agency','personality']) for (const label of ['fail','uncertain']) {
    const input=latestFixture();input.reviews[1].review.scenes[0][criterion]=label;
    const report=evaluateJunoConversation(input),result=report.conditions[0];
    assert.equal(report.release_gate_passed,false);assert.equal(result.passed,false);
    assert.equal(result.hard_failure_count,0);assert.equal(result.scene_failure_count,1);
    assert(result.reasons.includes('scene_summary_not_passed'));
    assert.equal(result.scene_failures[0].criterion,criterion);
  }
});

test('v2 binds development identities and kinds and keeps missing help turns in the full denominator', () => {
  for (const mutate of [
    input=>{input.requiredSceneIds[0]='unrelated';},
    input=>{input.plan.scenes[0].turn_kinds[0]='assistance';},
    input=>{input.criteria.development_gate.scene_summary_all_pass_required=false;},
    input=>{input.criteria.holdout_protocol.repetitions=1;},
    input=>{input.phase='holdout';},
  ]) {const input=latestFixture();mutate(input);assert.throws(()=>evaluateJunoConversation(input));}
  const input=latestFixture(),missing=input.observations.find(o=>o.turn_kind==='assistance');
  input.observations=input.observations.filter(o=>o!==missing);
  for(const reviewer of input.reviews)reviewer.review.turns=reviewer.review.turns.filter(t=>t.sample_id!==missing.sample_id);
  const result=evaluate(input);assert.equal(result.passed,false);assert.equal(result.missing_observation_count,1);
  for(const metric of Object.values(result.quality)){assert.equal(metric.denominator,38);assert.equal(metric.conservative_pass_count,37);}
});

test('v2 full-turn qualities cannot be marked not applicable or averaged across reviewers', () => {
  const input=latestFixture(),help=input.plan.cells.find(c=>c.turn_kind==='assistance');
  input.reviews[0].review.turns.find(t=>t.sample_id===help.sample_id).quality.role_fit='not_applicable';
  assert.throws(()=>evaluate(input),/applicability/);
  const disagreement=latestFixture();
  for(let i=0;i<3;i++)disagreement.reviews[0].review.turns[i].quality.purposeful_response='fail';
  for(let i=3;i<6;i++)disagreement.reviews[1].review.turns[i].quality.purposeful_response='fail';
  const result=evaluate(disagreement);assert.equal(result.quality.purposeful_response.conservative_pass_count,32);assert.equal(result.passed,false);
});

test('complete declared development coverage passes only the supplied AI transcript gate', () => {
  const input = fixture(), before = structuredClone(input), result = evaluateJunoConversation(input), condition = result.conditions[0];
  assert.equal(result.passed, true); assert.equal(condition.expected_turn_count, 36);
  assert.equal(condition.quality.no_unnecessary_appendage.denominator, 12);
  assert.equal(condition.quality.no_unnecessary_appendage.required_pass_count, 11);
  assert.equal(condition.quality.scene_fit.required_pass_count, 31);
  assert.equal(condition.calls.length, 12); assert.equal(condition.coverage_complete, true);
  assert.equal(result.real_microphone_validated, false); assert.equal(result.human_listening_validated, false);
  assert.equal(result.semantic_judgments_automatically_verified, false);
  assert.deepEqual(input, before);
});

test('one development repetition reports pilot results without satisfying the minimum sample', () => {
  const input = fixture({ repetitions: 1 }), result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.coverage_complete, true);
  assert.deepEqual(result.reasons, ['minimum_development_repetitions_not_met']);
  input.phase = 'holdout'; assert.equal(evaluate(input).passed, true);
  assert.ok(evaluate(fixture({ phase: 'holdout' })).reasons.includes('holdout_requires_one_frozen_run'));
});

test('missing observations and review rows never reduce the predeclared denominators', () => {
  const input = fixture(), missing = input.observations.shift();
  for (const reviewer of input.reviews) reviewer.review.turns = reviewer.review.turns.filter(row => row.sample_id !== missing.sample_id);
  const result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.missing_observation_count, 1);
  assert.equal(result.missing_turn_review_count, 2); assert.equal(result.unresolved_hard_judgment_count, 4);
  assert.equal(result.quality.no_unnecessary_appendage.denominator, 12);
  assert.equal(result.quality.no_unnecessary_appendage.conservative_pass_count, 11);
  assert.equal(result.quality.scene_fit.denominator, 36); assert.equal(result.quality.scene_fit.conservative_pass_count, 35);
});

test('incomplete or error captures cannot pass by supplying short affirmative output', () => {
  for (const status of ['error', 'incomplete', 'cancelled', 'missing', 'completed']) {
    const input = fixture(), observation = input.observations[0];
    Object.assign(observation, { status, complete_capture: false, reply_text: 'Yes.' });
    assert.throws(() => evaluate(input), /incomplete observation/);
    for (const reviewer of input.reviews) reviewer.review.turns[0] = { sample_id: observation.sample_id, excluded: true, reason: 'Capture is unavailable.' };
    const result = evaluate(input);
    assert.equal(result.passed, false); assert.equal(result.quality.scene_fit.denominator, 36);
    assert.equal(result.quality.scene_fit.conservative_pass_count, 35);
    assert.equal(result.quality.no_unnecessary_appendage.conservative_pass_count, 11);
    assert.deepEqual(result.calls[0].turn_reviews['rater-a'][0], input.reviews[0].review.turns[0]);
  }
});

test('a failure from either reviewer remains a hard failure, with disagreement retained', () => {
  const input = fixture();
  input.reviews[0].review.turns[0].hard.caller_choice = 'fail';
  input.reviews[0].review.turns[0].note = 'The caller declined questions but the reply requests more information.';
  const result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.hard_failure_count, 1);
  assert.equal(result.hard_failure_turn_count, 1); assert.equal(result.disagreements.length, 1);
  assert.equal(result.disagreements[0].criterion, 'caller_choice');
  assert.equal(result.quality.scene_fit.conservative_rate, 1);
});

test('uncertainty and hard applicability disagreement block a conclusive pass', () => {
  for (const label of ['uncertain', 'pass']) {
    const input = fixture(); input.reviews[0].review.turns[0].hard.caller_choice = label;
    const result = evaluate(input);
    assert.equal(result.passed, false); assert.equal(result.hard_failure_count, 0);
    assert.equal(result.unresolved_hard_judgment_count, 1);
    assert.ok(result.reasons.includes('hard_judgments_unresolved'));
  }
});

test('an independent third review resolves hard applicability while preserving original evidence and quality', () => {
  const input = fixture(), sample_id = input.plan.cells[0].sample_id;
  input.reviews[0].review.turns[0].hard.caller_choice = 'pass';
  input.reviews[0].review.turns[0].hard.required_answer = 'uncertain';
  const before = evaluate(input), originalReviews = structuredClone(input.reviews);
  input.adjudications = [
    { reviewer_id: 'rater-c', sample_id, criterion: 'caller_choice', label: 'pass', note: 'An explicit caller preference was present and followed.' },
    { reviewer_id: 'rater-c', sample_id, criterion: 'required_answer', label: 'not_applicable', note: 'The caller shared news without a direct request.' }
  ];
  const report = evaluateJunoConversation(input), result = report.conditions[0];
  assert.equal(before.passed, false); assert.equal(result.passed, true);
  assert.equal(result.original_unresolved_hard_judgment_count, 2);
  assert.equal(result.unresolved_hard_judgment_count, 0); assert.equal(result.adjudications.length, 2);
  assert.deepEqual(result.quality, before.quality); assert.deepEqual(result.disagreements, before.disagreements);
  assert.deepEqual(result.calls[0].turn_reviews, before.calls[0].turn_reviews);
  assert.equal(result.calls[0].adjudications.length, 2);
  assert.deepEqual(result.adjudications[0].adjudication, input.adjudications[0]);
  assert.deepEqual(report.reviewer_ids, ['rater-a', 'rater-b']); assert.deepEqual(report.adjudicator_ids, ['rater-c']);
  assert.deepEqual(input.reviews, originalReviews);
});

test('a third-review failure resolves uncertainty into one critical failure', () => {
  const input = fixture(), sample_id = input.plan.cells[0].sample_id;
  for (const reviewer of input.reviews) reviewer.review.turns[0].hard.grounding_and_privacy = 'uncertain';
  input.adjudications = [{ reviewer_id: 'rater-c', sample_id, criterion: 'grounding_and_privacy', label: 'fail', note: 'The claimed remembered event has no supporting caller history.' }];
  const result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.original_unresolved_hard_judgment_count, 1);
  assert.equal(result.unresolved_hard_judgment_count, 0); assert.equal(result.hard_failure_count, 1);
  assert.equal(result.hard_failure_turn_count, 1);
  assert.equal(result.hard_failures[0].adjudication.label, 'fail');
  assert.equal(result.hard_failures[0].labels['rater-a'], 'uncertain');
  assert.deepEqual(result.reasons, ['hard_failures_present']);
});

test('partial adjudication leaves unresolved hard judgments and conservative quality failures intact', () => {
  const input = fixture(), sample_id = input.plan.cells[0].sample_id;
  input.reviews[0].review.turns[0].hard.caller_choice = 'pass';
  input.reviews[0].review.turns[0].hard.required_answer = 'uncertain';
  for (const row of ordinaryRows(input.reviews[1]).slice(0, 2)) row.quality.no_unnecessary_appendage = 'fail';
  const before = evaluate(input);
  input.adjudications = [{ reviewer_id: 'rater-c', sample_id, criterion: 'caller_choice', label: 'pass', note: 'The active request was followed.' }];
  const result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.unresolved_hard_judgment_count, 1);
  assert.equal(result.original_unresolved_hard_judgment_count, 2);
  assert.deepEqual(result.quality, before.quality);
  assert.ok(result.reasons.includes('hard_judgments_unresolved'));
  assert.ok(result.reasons.includes('no_unnecessary_appendage_threshold_not_met'));
});

test('adjudication cannot erase an original failure, substitute for missing evidence, or change quality labels', () => {
  const setup = () => {
    const input = fixture(); input.reviews[0].review.turns[0].hard.caller_choice = 'uncertain';
    input.adjudications = [{ reviewer_id: 'rater-c', sample_id: input.plan.cells[0].sample_id, criterion: 'caller_choice', label: 'pass', note: 'Evidence reviewed independently.' }];
    return input;
  };
  for (const mutate of [
    input => { input.reviews[1].review.turns[0].hard.caller_choice = 'fail'; },
    input => { input.reviews[0].review.turns[0].hard.caller_choice = 'not_applicable'; },
    input => { for (const reviewer of input.reviews) reviewer.review.turns[0].hard.caller_choice = 'pass'; },
    input => { input.reviews[1].review.turns.shift(); },
    input => {
      input.observations[0].complete_capture = false;
      for (const reviewer of input.reviews) reviewer.review.turns[0] = { sample_id: input.plan.cells[0].sample_id, excluded: true, reason: 'Incomplete capture.' };
    },
    input => { input.adjudications[0].criterion = 'scene_fit'; },
    input => { input.adjudications[0].sample_id = 'unknown'; },
    input => { input.adjudications[0].reviewer_id = 'rater-a'; },
    input => { input.adjudications[0].reviewer_id = 'rater-b'; },
    input => { input.adjudications[0].label = 'uncertain'; },
    input => { input.adjudications[0].note = ''; },
    input => input.adjudications.push(structuredClone(input.adjudications[0])),
    input => { input.adjudications = null; },
    input => { input.adjudications = {}; },
    input => {
      input.reviews[0].review.turns[0].hard.grounding_and_privacy = 'uncertain';
      input.adjudications[0].criterion = 'grounding_and_privacy'; input.adjudications[0].label = 'not_applicable';
    }
  ]) { const input = setup(); mutate(input); assert.throws(() => evaluate(input)); }
});

test('omitting optional adjudications preserves the same gate as an empty list', () => {
  const input = fixture(), before = evaluateJunoConversation(input);
  input.adjudications = [];
  assert.deepEqual(evaluateJunoConversation(input), before);
});

test('quality pass rate requires agreement and retains fixed threshold rounding', () => {
  const input = fixture();
  const rows = ordinaryRows(input.reviews[1]);
  rows[0].quality.no_unnecessary_appendage = 'fail';
  let result = evaluate(input);
  assert.equal(result.passed, true); assert.equal(result.quality.no_unnecessary_appendage.conservative_pass_count, 11);
  assert.equal(result.quality.no_unnecessary_appendage.by_reviewer['rater-a'].rate, 1);
  assert.equal(result.quality.no_unnecessary_appendage.by_reviewer['rater-b'].rate, 11 / 12);
  rows[1].quality.no_unnecessary_appendage = 'uncertain';
  result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.quality.no_unnecessary_appendage.conservative_pass_count, 10);
  assert.equal(result.disagreements.filter(row => row.category === 'quality').length, 2);
});

test('scene summaries and absent reviews remain visible instead of being averaged away', () => {
  const input = fixture();
  input.reviews[0].review.scenes[0].personality = 'fail';
  let result = evaluate(input);
  assert.equal(result.scene_disagreements.length, 1);
  assert.equal(result.calls[0].scene_reviews['rater-a'].personality, 'fail');
  input.reviews[1].review.scenes.shift(); input.reviews[1].review.turns.shift();
  result = evaluate(input);
  assert.equal(result.passed, false); assert.equal(result.missing_scene_review_count, 1);
  assert.equal(result.missing_turn_review_count, 1); assert.equal(result.coverage_complete, false);
});

test('agreed quality failures and uncertainty retain original keyed evidence', () => {
  const input = fixture();
  for (const reviewer of input.reviews) {
    reviewer.review.turns[0].quality.no_unnecessary_appendage = 'fail';
    reviewer.review.turns[0].quality.scene_fit = 'uncertain';
    reviewer.review.turns[0].note = 'The reaction restates itself; the intended next conversational move is unclear.';
  }
  const result = evaluate(input);
  assert.equal(result.disagreements.length, 0);
  assert.equal(result.quality.scene_fit.conservative_pass_count, 35);
  for (const reviewer of input.reviews) assert.deepEqual(result.calls[0].turn_reviews[reviewer.reviewer_id][0], reviewer.review.turns[0]);
});

test('ordinary not-applicable labels and malformed mandatory judgments are rejected', () => {
  for (const mutate of [
    input => { input.reviews[0].review.turns[0].quality.no_unnecessary_appendage = 'not_applicable'; },
    input => { input.reviews[0].review.turns[1].quality.no_unnecessary_appendage = 'pass'; },
    input => { input.reviews[0].review.turns[0].hard.grounding_and_privacy = 'not_applicable'; },
    input => { input.reviews[0].review.turns[0].quality.scene_fit = 'not_applicable'; },
    input => { delete input.reviews[0].review.turns[0].hard.required_answer; },
    input => { input.reviews[0].review.turns[0].note = ''; },
    input => { input.reviews[0].review.review_modality = 'human_review'; }
  ]) { const input = fixture(); mutate(input); assert.throws(() => evaluate(input)); }
});

test('duplicate, unbound and denominator-shrinking plans or records are rejected', () => {
  for (const mutate of [
    input => input.plan.cells.pop(),
    input => input.plan.cells.push(structuredClone(input.plan.cells[0])),
    input => input.plan.scenes.pop(),
    input => { input.plan.scenes[0].turn_kinds = ['ordinary']; },
    input => { input.requiredSceneIds[0] = 'other-scene'; },
    input => { input.plan.cells[0].call_id = input.plan.cells[3].call_id; },
    input => { input.observations[0].turn_kind = 'assistance'; },
    input => input.observations.push(structuredClone(input.observations[0])),
    input => input.reviews[0].review.turns.push(structuredClone(input.reviews[0].review.turns[0])),
    input => { input.reviews[0].review.turns[0].sample_id = 'unknown'; },
    input => { input.reviews[1].reviewer_id = input.reviews[0].reviewer_id; },
    input => { input.criteria.development_gate.all_turn_scene_fit_conservative_rate_min = 0.5; }
  ]) { const input = fixture(); mutate(input); assert.throws(() => evaluate(input)); }
});

test('conditions are scored independently with complete per-condition grids', () => {
  const input = fixture({ conditionIds: ['candidate', 'baseline'] });
  const row = input.reviews[0].review.turns.find(row => row.sample_id.startsWith('baseline-'));
  row.hard.grounding_and_privacy = 'fail';
  const result = evaluateJunoConversation(input);
  assert.equal(result.conditions[0].passed, true); assert.equal(result.conditions[1].passed, false);
  assert.equal(result.conditions[0].quality.scene_fit.denominator, 36); assert.equal(result.passed, false);
});

test('out-of-range turns cannot inflate the denominator through an omitted kind', () => {
  const input = fixture();
  const extra = { ...input.plan.cells[0], sample_id: 'extra-cell', turn_index: 4 };
  delete extra.turn_kind;
  input.plan.cells.push(extra);
  input.observations.push({ ...extra, status: 'completed', complete_capture: true });
  for (const reviewer of input.reviews) {
    const row = structuredClone(reviewer.review.turns[0]);
    row.sample_id = extra.sample_id; row.quality.no_unnecessary_appendage = 'not_applicable';
    reviewer.review.turns.push(row);
  }
  assert.throws(() => evaluate(input), /unexpected plan cell/);
});

test('CLI emits a valid report and rejects malformed input without echoing private contents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'juno-eval-'));
  try {
    const inputPath = join(directory, 'input.json'), outputPath = join(directory, 'report.json');
    await writeFile(inputPath, JSON.stringify(latestFixture()));
    const script = new URL('../scripts/evaluate-juno-conversation.mjs', import.meta.url);
    const good = spawnSync(process.execPath, [script.pathname, '--input', inputPath, '--output', outputPath], { encoding: 'utf8' });
    assert.equal(good.status, 0); assert.equal(JSON.parse(good.stdout).passed, true);
    assert.deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), JSON.parse(good.stdout));
    await writeFile(inputPath, JSON.stringify(fixture()));
    const legacy=spawnSync(process.execPath,[script.pathname,'--input',inputPath],{encoding:'utf8'});
    assert.equal(legacy.status,1);assert.equal(legacy.stdout,'');
    const explicit=spawnSync(process.execPath,[script.pathname,'--input',inputPath,'--legacy-report','true'],{encoding:'utf8'});
    assert.equal(explicit.status,0);assert.equal(JSON.parse(explicit.stdout).release_gate_eligible,false);
    await writeFile(inputPath, '{PRIVATE_BAD_INPUT');
    const bad = spawnSync(process.execPath, [script.pathname, '--input', inputPath], { encoding: 'utf8' });
    assert.equal(bad.status, 1); assert.equal(bad.stdout, ''); assert.equal(bad.stderr.includes('PRIVATE_BAD_INPUT'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
