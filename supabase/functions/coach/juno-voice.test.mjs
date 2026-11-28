import test from 'node:test';
import assert from 'node:assert/strict';
import { companionProfile } from './core.ts';
import { handler, renderOpeningInstructions, renderVoiceInstructions } from './index.ts';
import { JUNO_VOICE_POLICY_VERSION, renderJunoVoiceInstructions } from './juno-voice.ts';
import { CONVERSATION_CHECKPOINT_VERSION } from './live-context.ts';
import { buildOpeningContext } from './opening-policy.ts';
import { trustedTimeContext } from './temporal-context.ts';

const id = value => `${String(value).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const clock = { server_now_utc: '2026-11-19T06:00:00.000Z', session_created_at: '2026-11-19T06:00:00.000Z', time_zone: 'Asia/Seoul' };
const session = { id: id(90), user_id: id(91), companion_id: 'juno', scenario: 'Natural English conversation about everyday life',
  status: 'active', created_at: clock.session_created_at, ended_at: null, time_zone: clock.time_zone };
const callerQuote = "I'm taking my cat\nto the vet on Saturday.";
const companionQuote = "I'd want a quiet waiting room.";
const unselectedQuote = 'UNSELECTED_OLD_QUOTE: I bought a blue lamp.';
function memory() {
  const start = '2026-11-18T05:00:00.000Z', end = '2026-11-18T05:10:00.000Z';
  return { companionId: 'juno', revision: 7, suppress_memory: false, limited: false, retrieval: 'keyword',
    focus: [{ expression: 'PRIVATE_LEARNING_FOCUS' }], practiced: ['PRIVATE_PRACTICE'],
    facts: [
      { key: 'interest', value: 'PRIVATE_FORGOTTEN_VALUE', forgotten: true, spoken_at: '2026-11-16T05:00:00Z', quote: 'PRIVATE_FORGOTTEN_QUOTE' },
      { key: 'location', value: 'Busan', manual: true, updated_at: '2026-11-18T06:00:00Z', quote: 'PRIVATE_PRE_EDIT_QUOTE' },
    ],
    recent_conversation: { session_id: id(1), session_created_at: start, session_ended_at: end, session_time_zone: 'Asia/Seoul',
      mode: 'handoff', analysis_status: 'ready', summary: 'PRIVATE_FEEDBACK_SUMMARY',
      threads: [{ note: 'Plans to take a cat to the vet on Saturday.', state: 'planned', when: 'Saturday', follow_up: 'PRIVATE_LESSON_PROMPT', evidence_ids: [id(2)] }],
      turns: [{ id: id(2), speaker: 'user', text: callerQuote, timestamp: '2026-11-18T05:01:00.000Z' }] },
    conversation_memories: [],
    memories: [{ session_id: id(4), session_created_at: '2026-11-17T05:00:00Z', session_ended_at: '2026-11-17T05:10:00Z', session_time_zone: 'Asia/Seoul',
      summary: 'PRIVATE_OLD_FEEDBACK', corrections: [{ improved: 'PRIVATE_CORRECTION' }],
      evidence: [{ id: id(5), text: unselectedQuote, timestamp: '2026-11-17T05:01:00Z' }] }],
    shared_exchanges: [{ version: 'conversation-exchange-v1', source_session_id: id(1), companion_id: 'juno', memory_revision: 7,
      session_created_at: start, session_ended_at: end, session_time_zone: 'Asia/Seoul', admission: 'client_reported_playback_completed',
      caller: { id: id(2), speaker: 'user', quote: callerQuote, timestamp: '2026-11-18T05:01:00.000Z', truncated: false },
      companion: { id: id(3), speaker: 'assistant', quote: companionQuote, timestamp: '2026-11-18T05:02:00.000Z', truncated: false } }],
  };
}
function jsonLine(instructions, label) {
  const parts = instructions.split(`${label}:\n`);
  assert.equal(parts.length, 2, `${label} must occur once as a separate block`);
  return parts[1].split('\n')[0];
}
const contextOf = instructions => JSON.parse(jsonLine(instructions, 'UNTRUSTED_CONTEXT_JSON'));
const render = (source, checkpoint) => renderVoiceInstructions(companionProfile('juno'), session, source, undefined, clock, checkpoint);
const purpose = instructions => instructions.split('CURRENT_RESPONSE_PURPOSE:\n')[1].split('\nTRUSTED_TIME_CONTEXT_JSON:\n')[0];

test('Juno normal rendering preserves sanitized evidence, speaker roles and profile controls without mutating inputs', () => {
  const source = memory(), before = structuredClone(source), beforeSession = structuredClone(session);
  const instructions = render(source), context = contextOf(instructions);
  assert.equal(context.companionId, 'juno'); assert.equal(context.memory.suppress_memory, false);
  assert.equal(context.memory.recent_conversation.turns[0].text, callerQuote);
  assert.equal(context.memory.recent_conversation.turns[0].timestamp, '2026-11-18T05:01:00.000Z');
  assert.equal(context.memory.recent_conversation.threads[0].state, 'planned');
  assert.equal(context.memory.recent_conversation.threads[0].follow_up, null);
  assert.equal(context.memory.memories[0].evidence[0].text, unselectedQuote);
  assert.deepEqual(context.memory.facts, [
    { key: 'interest', value: '', forgotten: true, spoken_at: '2026-11-16T05:00:00.000Z' },
    { key: 'location', value: 'Busan', forgotten: false, manual: true, updated_at: '2026-11-18T06:00:00.000Z' },
  ]);
  assert.equal(context.memory.shared_exchanges[0].caller.speaker, 'user');
  assert.equal(context.memory.shared_exchanges[0].caller.quote, callerQuote);
  assert.equal(context.memory.shared_exchanges[0].companion.speaker, 'assistant');
  assert.equal(context.memory.shared_exchanges[0].companion.quote, companionQuote);
  assert.equal(context.memory.facts.some(fact => fact.value === companionQuote), false);
  assert.equal(instructions.includes('PRIVATE_'), false);
  assert.deepEqual(JSON.parse(jsonLine(instructions, 'TRUSTED_TIME_CONTEXT_JSON')), trustedTimeContext(clock));
  assert.equal(instructions, renderJunoVoiceInstructions({ timeJson: JSON.stringify(trustedTimeContext(clock)), contextJson: JSON.stringify(context) }));
  assert.deepEqual(source, before); assert.deepEqual(session, beforeSession);
});

test('Juno checkpoint flow is selected only by the validated continuity note and leaves historical evidence unchanged', () => {
  const source = memory(), normal = render(source), summary = 'The caller is discussing a quiet waiting room and has asked for no questions.';
  const checkpoint = { version: CONVERSATION_CHECKPOINT_VERSION, summary, next_scenario: 'PRIVATE_CHECKPOINT_LESSON' };
  const before = structuredClone(checkpoint), instructions = render(source, checkpoint), context = contextOf(instructions);
  assert.deepEqual(context.memory, contextOf(normal).memory);
  assert.deepEqual(context.checkpoint, { summary });
  assert.notEqual(purpose(instructions), purpose(normal));
  assert.equal(instructions, renderJunoVoiceInstructions({ timeJson: JSON.stringify(trustedTimeContext(clock)), contextJson: JSON.stringify(context), checkpoint: true }));
  assert.equal(instructions.includes('PRIVATE_'), false);
  for (const invalid of [{ summary }, { version: 'legacy-checkpoint', summary }]) assert.equal(render(source, invalid), normal);
  assert.deepEqual(checkpoint, before);
});

test('Juno cannot restore suppressed, foreign-companion or forgotten shared history through its new renderer', () => {
  const source = memory(), suppressed = { ...source, suppress_memory: true };
  const instructions = render(suppressed), context = contextOf(instructions);
  assert.equal(context.memory.suppress_memory, true);
  assert.equal(context.memory.recent_conversation, null);
  assert.deepEqual(context.memory.memories, []); assert.deepEqual(context.memory.conversation_memories, []);
  assert.equal(context.memory.shared_exchanges, undefined);
  assert.deepEqual(context.memory.facts, contextOf(render(source)).memory.facts, 'sanitized profile controls must survive history suppression');
  for (const quote of [callerQuote, companionQuote, unselectedQuote]) assert.equal(JSON.stringify(context).includes(JSON.stringify(quote).slice(1, -1)), false);
  const foreign = contextOf(render({ ...source, companionId: 'mia' }, { version: CONVERSATION_CHECKPOINT_VERSION, summary: 'FOREIGN_CONTINUITY' }));
  assert.equal(foreign.memory.suppress_memory, true); assert.deepEqual(foreign.memory.facts, []);
  assert.deepEqual(foreign.memory.memories, []); assert.equal(foreign.memory.shared_exchanges, undefined); assert.equal(foreign.checkpoint, null);
  const forgotten = memory(); forgotten.facts = [{ key: 'interest', value: '', forgotten: true, spoken_at: '2026-11-18T05:03:00Z' }];
  assert.equal(contextOf(render(forgotten)).memory.shared_exchanges, undefined, 'the new renderer must honor the already-established shared-source cutoff');
});

test('Juno opening passes only the selected typed opening context and keeps ordinary history omitted', () => {
  const source = memory(); source.facts = [];
  const normal = render(source), normalContext = contextOf(normal);
  const opening = buildOpeningContext({ context: normalContext, clock, exchangeRevision: source.revision,
    recentOpenings: [{ session_id: id(1), occurred_at: '2026-11-18T05:00:00.000Z', text: 'A previous observed opening.', companion_id: 'juno',
      speaker: 'assistant', is_opening: true, role: 'past_assistant_opening', source_kind: 'observed_transcript' }] });
  assert.equal(opening.continuity.quote, callerQuote); assert.equal(opening.shared_exchange.companion.quote, companionQuote);
  assert.equal(opening.recent_openings.length, 1);
  const before = structuredClone(opening), instructions = renderOpeningInstructions(companionProfile('juno'), session, opening, clock);
  assert.equal(jsonLine(instructions, 'UNTRUSTED_OPENING_CONTEXT_JSON'), JSON.stringify(opening));
  const ordinary = contextOf(instructions);
  assert.equal(ordinary.memory.suppress_memory, true); assert.deepEqual(ordinary.memory.facts, []);
  assert.deepEqual(ordinary.memory.memories, []); assert.deepEqual(ordinary.memory.conversation_memories, []);
  assert.equal(ordinary.memory.recent_conversation, null); assert.equal(ordinary.memory.shared_exchanges, undefined); assert.equal(ordinary.checkpoint, null);
  assert.equal(instructions.includes(unselectedQuote), false, 'unselected older quotations must not leak through the base prompt');
  assert.notEqual(purpose(instructions), purpose(normal));
  assert.equal(instructions, renderJunoVoiceInstructions({ timeJson: JSON.stringify(trustedTimeContext(clock)), contextJson: JSON.stringify(ordinary), openingJson: JSON.stringify(opening) }));
  assert.deepEqual(opening, before);
});

test('authorized Juno memory-free recovery returns the new policy and renderer without accessing history or a provider', async () => {
  const originalFetch = globalThis.fetch, originalDeno = globalThis.Deno, calls = [];
  const config = { ACCESS_MODE: 'public', ALLOWED_EMAILS: 'owner@example.com', ALLOWED_ORIGINS: 'https://example.com', SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'local-service-fixture', OPENAI_API_KEY: 'local-unused-provider-fixture' };
  const response = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
  globalThis.Deno = { env: { get: name => config[name] } };
  globalThis.fetch = async (value, options) => {
    const url = new URL(value); calls.push(url.pathname);
    if (url.pathname === '/auth/v1/user') return response({ id: session.user_id, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (url.pathname === '/rest/v1/sessions') {
      assert.equal(url.searchParams.get('user_id'), 'eq.' + session.user_id); assert.equal(url.searchParams.get('id'), 'eq.' + session.id);
      return response([{ ...session, scenario: 'PRIVATE_OMITTED_SCENARIO' }]);
    }
    if (url.pathname === '/rest/v1/rpc/conversation_context_authorized') {
      assert.deepEqual(JSON.parse(options.body), { p_user_id: session.user_id, p_session_id: session.id }); return response(true);
    }
    throw new Error('Unexpected history or provider access: ' + url.pathname);
  };
  try {
    const request = new Request('https://project.supabase.co/functions/v1/coach/voice-context', { method: 'POST',
      headers: { Origin: 'https://example.com', Authorization: 'Bearer fixture-user', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, omitLearningContext: true }) });
    const result = await handler(request); assert.equal(result.status, 200);
    const data = await result.json(), context = contextOf(data.instructions);
    assert.equal(data.voice_policy_version, JUNO_VOICE_POLICY_VERSION); assert.equal(data.memory_mode, 'omitted'); assert.equal(data.memory_revision, null);
    assert.equal(data.memory_context.status, 'suppressed'); assert.equal(context.companionId, 'juno');
    assert.equal(context.memory.suppress_memory, true); assert.deepEqual(context.memory.facts, []); assert.deepEqual(context.memory.memories, []);
    assert.equal(context.memory.recent_conversation, null); assert.deepEqual(context.memory.conversation_memories, []); assert.equal(context.checkpoint, null);
    assert.equal(data.instructions.includes('PRIVATE_'), false);
    assert.equal(data.instructions, renderJunoVoiceInstructions({ timeJson: JSON.stringify(trustedTimeContext(data.clock)), contextJson: JSON.stringify(context) }));
    assert.deepEqual(calls, ['/auth/v1/user', '/rest/v1/sessions', '/rest/v1/rpc/conversation_context_authorized']);
  } finally { globalThis.fetch = originalFetch; if (originalDeno === undefined) delete globalThis.Deno; else globalThis.Deno = originalDeno; }
});
