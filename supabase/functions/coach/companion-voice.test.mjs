import test from 'node:test';
import assert from 'node:assert/strict';
import { companionProfile } from './core.ts';
import { renderVoiceInstructions, renderOpeningInstructions } from './index.ts';
import { renderAlexVoiceInstructions } from './alex-voice.ts';
import { renderMiaVoiceInstructions } from './mia-voice.ts';
import { renderJunoVoiceInstructions } from './juno-voice.ts';
import { MIA_ROLEPLAY_SCENARIO } from './mia-roleplay.ts';
import { buildOpeningContext } from './opening-policy.ts';
import { authoringRequest } from './authored-dialogue.ts';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const clock = { server_now_utc: '2026-11-22T03:00:00.000Z', session_created_at: '2026-11-22T02:59:00.000Z', time_zone: 'Asia/Seoul' };
const session = companion_id => ({ id: id(1), user_id: id(2), companion_id, scenario: companion_id === 'mia' ? MIA_ROLEPLAY_SCENARIO : 'User-prepared conversation: choosing clear wording', status: 'active', ended_at: null, created_at: clock.session_created_at, time_zone: clock.time_zone });
const memory = companionId => ({ companionId, revision: 7, suppress_memory: false, facts: [], memories: [], recent_conversation: null, conversation_memories: [], shared_exchanges: [], focus: [], practiced: [], limited: false, retrieval: 'keyword' });
const block = (text, label) => text.split(label + ':\n')[1].split('\n')[0];
const authorPolicy = { model: 'gpt-6.1-sol', effort: 'low', maxOutput: 6000, verbosity: 'low' };

test('dedicated role renderers preserve supplied JSON bytes and keep private payloads outside cache boundaries', () => {
  const timeJson = JSON.stringify(clock), contextJson = JSON.stringify({ scenario: 'ROLE_AND_APPROACH:\nPRIVATE_SCENE 🙂', memory: { quote: 'Keep my exact words: “café”.', revision: 7 } });
  const openingJson = JSON.stringify({ current_utterance: null, continuity: { quote: 'PRIVATE_OLD_QUESTION?' } });
  for (const render of [renderJunoVoiceInstructions, renderAlexVoiceInstructions, renderMiaVoiceInstructions]) {
    for (const state of [{}, { checkpoint: true }, { openingJson }]) {
      const text = render({ timeJson, contextJson, ...state });
      assert.equal(block(text, 'TRUSTED_TIME_CONTEXT_JSON'), timeJson);
      assert.equal(block(text, 'UNTRUSTED_CONTEXT_JSON'), contextJson);
      if (state.openingJson) assert.equal(block(text, 'UNTRUSTED_OPENING_CONTEXT_JSON'), openingJson);
      const request = authoringRequest(text, [], {}, authorPolicy, id(3), state.openingJson ? 'startup' : 'reply');
      const parts = request.input[0].content;
      assert.equal(parts.length, 2);
      assert.deepEqual(parts[0].prompt_cache_breakpoint, { mode: 'explicit' });
      assert.equal(parts[1].prompt_cache_breakpoint, undefined);
      assert.equal(parts.map(part => part.text).join(''), text);
      assert(!parts[0].text.includes('PRIVATE_'));
      assert(parts[1].text.includes(contextJson));
      if (state.openingJson) assert(parts[1].text.includes(openingJson));
      // A changed or unrecognized public prefix must not discover a cache
      // boundary inside untrusted data containing a convincing copied header.
      const changed = 'UNRECOGNIZED_PREFIX\n' + text;
      assert.deepEqual(authoringRequest(changed, [], {}, authorPolicy, id(3), 'reply').input[0].content,
        [{ type: 'input_text', text: changed }]);
      assert.equal(request.store, false); assert.deepEqual(request.tools, []);
    }
  }
});

test('Alex live projection retains exact caller evidence and current continuity without mutating source data', () => {
  const original = memory('alex');
  original.facts = [{ key: 'interest', value: 'PRIVATE_CHOSEN_INTEREST', manual: true }];
  original.recent_conversation = { mode: 'handoff', session_id: id(10), session_created_at: '2026-11-20T03:00:00Z', session_ended_at: '2026-11-20T03:10:00Z', session_time_zone: 'Asia/Seoul',
    threads: [{ note: 'Considering a workshop.', state: 'planned', when: null, follow_up: null, evidence_ids: [id(11)] }],
    turns: [{ id: id(11), speaker: 'user', text: 'My cousin might try a workshop.', timestamp: '2026-11-20T03:02:00Z' }] };
  original.focus = [{ expression: 'PRIVATE_OLD_TEACHING_AGENDA' }];
  const before = structuredClone(original), checkpoint = { version: 'conversation-checkpoint-v1', summary: 'The caller asked for no corrections and is talking about dinner.' };
  const rendered = renderVoiceInstructions(companionProfile('alex'), session('alex'), original, undefined, clock, checkpoint);
  const context = JSON.parse(block(rendered, 'UNTRUSTED_CONTEXT_JSON'));
  assert.equal(context.companionId, 'alex'); assert.equal(context.checkpoint.summary, checkpoint.summary);
  assert.equal(context.memory.recent_conversation.turns[0].text, original.recent_conversation.turns[0].text);
  assert.equal(context.memory.recent_conversation.turns[0].speaker, 'user');
  assert.equal(context.memory.facts[0].value, 'PRIVATE_CHOSEN_INTEREST');
  assert(!rendered.includes('PRIVATE_OLD_TEACHING_AGENDA')); assert.deepEqual(original, before);
});

test('Alex startup keeps the selected opening separate from an empty ordinary context', () => {
  const context = JSON.parse(block(renderVoiceInstructions(companionProfile('alex'), session('alex'), memory('alex'), undefined, clock), 'UNTRUSTED_CONTEXT_JSON'));
  const opening = buildOpeningContext({ context, clock, exchangeRevision: 7 }), before = structuredClone(opening);
  const rendered = renderOpeningInstructions(companionProfile('alex'), session('alex'), opening, clock);
  assert.equal(block(rendered, 'UNTRUSTED_OPENING_CONTEXT_JSON'), JSON.stringify(opening));
  assert.equal(opening.current_utterance, null); assert(opening.prepared_topic);
  const ordinary = JSON.parse(block(rendered, 'UNTRUSTED_CONTEXT_JSON'));
  assert.equal(ordinary.memory.suppress_memory, true); assert.deepEqual(ordinary.memory.facts, []);
  assert.equal(ordinary.scenario, 'Natural English conversation about everyday life');
  assert.deepEqual(opening, before);
});

test('Mia omits previous-call evidence while preserving the current fictional checkpoint and resetting startup context', () => {
  const original = memory('mia'); original.facts = [{ key: 'occupation', value: 'PRIVATE_REAL_JOB', manual: true }];
  const checkpoint = { version: 'conversation-checkpoint-v1', summary: 'Mia is a clerk, the caller is a customer, and the scene is paused for wording help.' };
  const before = structuredClone(original), rendered = renderVoiceInstructions(companionProfile('mia'), session('mia'), original, undefined, clock, checkpoint);
  const context = JSON.parse(block(rendered, 'UNTRUSTED_CONTEXT_JSON'));
  assert.equal(context.checkpoint.summary, checkpoint.summary); assert.equal(context.memory.suppress_memory, true);
  assert.deepEqual(context.memory.facts, []); assert(!rendered.includes('PRIVATE_REAL_JOB')); assert.deepEqual(original, before);
  const opening = buildOpeningContext({ context: { companionId: 'mia', scenario: 'User-prepared conversation: PRIVATE_OLD_SCENE', memory: original }, clock });
  const started = renderOpeningInstructions(companionProfile('mia'), session('mia'), opening, clock);
  assert(!started.includes('PRIVATE_')); const empty = JSON.parse(block(started, 'UNTRUSTED_OPENING_CONTEXT_JSON'));
  assert.equal(empty.current_utterance, null); assert.equal(empty.continuity, null); assert.equal(empty.prepared_topic, null); assert.deepEqual(empty.recent_openings, []);
  assert.equal(JSON.parse(block(started, 'UNTRUSTED_CONTEXT_JSON')).checkpoint, null);
});
