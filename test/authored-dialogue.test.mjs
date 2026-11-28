// Independent controller/delivery contracts. Edge responses, player callbacks
// and persistence are local fixtures; no provider or production data is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { AUTHORED_DIALOGUE_PROTOCOL as protocol, authoredTextSha256, createAuthoredDialogue, createAuthoredPlaybackDelivery } from '../web/authored-dialogue.js';
import { createVerifiedPcmPlayback, pcmSha256 } from '../web/verified-pcm-playback.js';

const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = `https://service.example|${uid(1)}`, sessionId = uid(2), companionId = 'alex', callEpoch = 11;
const clone = value => structuredClone(value);
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const until = async (check, label = 'local asynchronous contract must settle') => {
  const deadline = Date.now() + 2000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  assert(check(), label);
};
const initialAuthority = { protocol, callEpoch, companionId, authorityGeneration: 7, generation: 0, memoryRevision: 4, memoryMode: 'included' };
const inputIds = { currentUserEventIds: [uid(10)], acceptedHistoryEventIds: [], qualifiedUserEventIds: [uid(10)] };
const turnRequest = n => ({ purpose: 'reply', turnNonce: uid(30 + n) });
const cancelAck = body => ({ protocol, sessionId: body.sessionId, callEpoch: body.callEpoch, authorityGeneration: body.authorityGeneration,
  turnNonce: body.turnNonce, generation: body.generation ?? 0, cancelled: true, status: 'cancelled' });
function playerFixture() {
  const calls = { prepare: [], play: [], pause: [], resolve: [], resume: [], cancel: [], invalidate: [], dispose: [] };
  return { calls, state: { status: 'idle', completed: false }, prepareGate: null, resumeResult: true,
    async prepare(...args) { calls.prepare.push(args); return this.prepareGate ? this.prepareGate.promise : true; },
    play(owner) { calls.play.push(clone(owner)); return true; },
    pauseCandidate(owner, candidateId, decisionEpoch) { calls.pause.push({ owner: clone(owner), candidateId, decisionEpoch }); return calls.pause.length; },
    resolveCandidate(owner, decision) { calls.resolve.push({ owner: clone(owner), ...clone(decision) }); return true; },
    async resumeFromGesture(owner) { calls.resume.push({ owner: clone(owner) }); return this.resumeResult; },
    cancel(owner, reason) { calls.cancel.push({ owner: clone(owner), reason }); return true; },
    invalidate(reason) { calls.invalidate.push(reason); return true; },
    dispose() { calls.dispose.push(true); }
  };
}
async function audioFor(reply) {
  const bytes = new ArrayBuffer(96), view = new DataView(bytes);
  for (let i = 0; i < 48; i++) view.setInt16(i * 2, (i % 7 - 3) * 3000, true);
  return { pcmBase64: Buffer.from(bytes).toString('base64'), manifest: {
    version: 'verified-pcm-candidate-v1', owner: clone(reply.owner), textSha256: reply.textSha256,
    pcmSha256: await pcmSha256(bytes, webcrypto.subtle), format: 'pcm_s16le', sampleRate: 24000, channels: 1,
    sourceFrames: 48, byteLength: bytes.byteLength, synthesisId: uid(999), synthesisSpeed: reply.speed,
    transcriptVerification: { status: 'matched', policyVersion: 'word-match-fixture-v1', approvedTextSha256: reply.textSha256 }
  } };
}
function streamedReply(reply, audioPromise = audioFor(reply), onCancel = () => {}) {
  let cancelled = false;
  const encode = value => new TextEncoder().encode(JSON.stringify(value) + '\n');
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encode({ type: 'text', result: reply }));
      void Promise.resolve(audioPromise).then(audio => {
        if (cancelled) return;
        controller.enqueue(encode({ type: 'audio', result: audio }));
        controller.enqueue(encode({ type: 'done', timings: { totalMs: 2, authorMs: 1, synthesisMs: 1 } }));
        controller.close();
      }).catch(error => { if (!cancelled) controller.error(error); });
    },
    cancel() { cancelled = true; onCancel(); },
  }), { headers: { 'Content-Type': 'application/x-ndjson' } });
}
function fixture(t, options = {}) {
  const player = options.player || playerFixture(), requests = [], replies = [], transcripts = [], lifecycle = [], states = [], failures = [], queued = [], speed = [], diagnostics = [];
  let current = true, textCounter = 0;
  const delivery = options.delivery || { pending: async () => [], queue: value => { queued.push(clone(value)); return Promise.resolve(); }, flush: async () => ({ delivered: 0 }) };
  const edge = async (route, body, settings = {}) => {
    requests.push({ route, body: clone(body), signal: settings.signal });
    const result = await (options.edge ? options.edge(route, body, settings, baseEdge) : baseEdge(route, body));
    return typeof settings.readResponse === 'function' ? settings.readResponse(result, settings.signal) : result;
  };
  async function baseEdge(route, body) {
    if (route === 'dialogue-context') return clone(body.omitLearningContext ? { ...initialAuthority, authorityGeneration: 8, memoryRevision: null, memoryMode: 'omitted' } : initialAuthority);
    if (route === 'dialogue-turn') {
      const count = ++textCounter, text = `A specific synthetic character perspective for turn ${count}.`;
      const owner = { scope, sessionId, companionId, callEpoch, turnNonce: body.turnNonce, turnId: uid(100 + count), assistantEventId: uid(200 + count),
        authorityGeneration: body.authorityGeneration, expectedMemoryRevision: body.expectedMemoryRevision, playbackEpoch: body.playbackEpoch };
      const value = { protocol, owner, generation: body.expectedGeneration + 1, text, textSha256: await authoredTextSha256(text, webcrypto.subtle), speed: body.speechSpeed,
        assistantEvent: { id: owner.assistantEventId, session_id: sessionId, speaker: 'assistant', text, event_key: `assistant:authored-${owner.turnId}:0`, occurred_at: '2026-11-14T10:00:01.000Z', storage: 'server' } };
      replies.push(clone(value)); return value;
    }
    if (route === 'dialogue-synthesis') return audioFor(replies.find(reply => reply.owner.turnId === body.owner.turnId));
    if (route === 'dialogue-response') return streamedReply(await baseEdge('dialogue-turn', body));
    if (route === 'dialogue-cancel') return cancelAck(body);
    throw Error('Unknown local fixture route');
  }
  const dialogue = createAuthoredDialogue({ scope, sessionId, companionId, callEpoch, player, playbackDelivery: delivery, edge, streamed: options.streamed === true,
    savedInputs: options.savedInputs || (async () => clone(inputIds)), isCurrent: () => current, subtle: options.subtle || webcrypto.subtle, now: options.now,
    onTranscript: (row, owner) => transcripts.push({ row: clone(row), owner: clone(owner) }), onLifecycle: event => lifecycle.push(clone(event)),
    onDiagnostic: value => { diagnostics.push(clone(value)); options.onDiagnostic?.(value); },
    onState: state => states.push(clone(state)), onFailure: error => failures.push(clone(error)), onSpeed: value => speed.push(clone(value)) });
  t.after(() => dialogue.dispose());
  return { dialogue, player, requests, replies, transcripts, lifecycle, states, failures, queued, speed, delivery, diagnostics,
    setCurrent: value => { current = value; }, count: route => requests.filter(request => request.route === route).length,
    prepare: async (n = 1) => { await dialogue.initialize(); dialogue.create(turnRequest(n)); await until(() => player.calls.play.length === 1); return replies.at(-1); },
    event: (kind, owner = replies.at(-1)?.owner, extra = {}) => dialogue.playerEvent({ kind, owner: clone(owner), ...extra }) };
}
const strong = { evidence: 'client_reported_playback_completed' };

test('authored diagnostics bind verified events and monotonic milestones to one local turn', async t => {
  let now = 5_000;
  const saved = deferred(), audio = deferred(), ack = deferred();
  const f = fixture(t, { streamed: true, now: () => now, savedInputs: () => saved.promise,
    edge: async (route, body, _settings, base) => {
      if (route === 'dialogue-response') { now += 100; return streamedReply(await base('dialogue-turn', body), audio.promise); }
      if (route === 'dialogue-cancel') { await ack.promise; return cancelAck(body); }
      return base(route, body);
    }, onDiagnostic: () => { throw Error('Observer unavailable'); } });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await settle();
  now += 50; saved.resolve(inputIds); await until(() => f.transcripts.length === 1);
  const reply = f.replies[0], candidate = { turnNonce: reply.owner.turnNonce, candidateId: 'private_provider_item', decisionEpoch: 7 };
  now += 200; audio.resolve(await audioFor(reply)); await until(() => f.player.calls.play.length === 1);
  const cursor = { sourceFrame: 576, phaseDenominator: 48_000, renderedContextFrames: 1152 };
  f.player.state = { ...f.player.state, owner: reply.owner, sampleRate: 48_000, contextState: 'running', cursor };
  f.event('started', { ...reply.owner, playbackEpoch: 999 });
  now += 20; f.event('started');
  now += 2; f.dialogue.pauseCandidate(candidate);
  f.event('pause_applied', reply.owner, { ...candidate, cursor });
  now += 10; f.dialogue.resolveCandidate({ ...candidate, kind: 'unconfirmed_input' });
  f.event('resume_applied', reply.owner, { cursor });
  now += 2; f.player.state.contextState = 'interrupted'; f.event('context_interrupted');
  now += 2; f.player.state.contextState = 'running'; f.event('resume_applied');
  now += 2; f.dialogue.pauseCandidate({ ...candidate, decisionEpoch: 8 });
  const cancelling = f.dialogue.cancel({ ...candidate, reason: 'accepted_turn', decisionEpoch: 8 });
  assert.deepEqual(f.diagnostics, [], 'await reply status while the call remains active');
  now += 35; ack.resolve(); assert.equal(await cancelling, true);
  f.dialogue.dispose();
  assert.deepEqual(f.diagnostics, [{
    turn_key: reply.owner.turnNonce, purpose: 'reply', start_basis: 'output_requested', measurement: 'authored_lifecycle',
    request_ms: 50, text_ready_ms: 150, audio_received_ms: 350, first_audio_ms: 370, terminal_ms: 388, cancel_ack_ms: 423,
    server_total_ms: 2, server_author_ms: 1, server_synthesis_ms: 1,
    outcome: 'cancelled_locally', reason: 'accepted_turn', cancel_status: 'cancelled', generation: reply.generation,
    context_sample_rate: 48_000, source_sample_rate: 24_000, source_frame: 576, rendered_frames: 1152,
    transition_count: 8, transitions: [
      { kind: 'candidate_decision', at_ms: 382, decision_epoch: 7, decision: 'unconfirmed_input', source_frame: 576 },
      { kind: 'resume_applied', at_ms: 382, source_frame: 576, context_state: 'running' },
      { kind: 'context_interrupted', at_ms: 384, source_frame: 576, context_state: 'interrupted' },
      { kind: 'resume_applied', at_ms: 386, source_frame: 576, context_state: 'running' },
      { kind: 'pause_requested', at_ms: 388, decision_epoch: 8, source_frame: 576 },
      { kind: 'candidate_decision', at_ms: 388, decision_epoch: 8, decision: 'accepted_turn', source_frame: 576 },
    ],
  }]);
});

test('teardown seals a locally stopped turn before an outstanding cancellation reply', async t => {
  const saved = deferred(), ack = deferred(); let now = 10;
  const f = fixture(t, { now: () => now, savedInputs: () => saved.promise, edge: async (route, body, _settings, base) => {
    if (route === 'dialogue-cancel') { await ack.promise; return cancelAck(body); }
    return base(route, body);
  } });
  await f.dialogue.initialize(); const request = turnRequest(1); f.dialogue.create(request);
  now += 20; const cancelling = f.dialogue.cancel({ ...request, reason: 'explicit_stop' });
  f.setCurrent(false); now += 30; f.dialogue.dispose();
  ack.resolve(); saved.resolve(inputIds); assert.equal(await cancelling, false);
  assert.deepEqual(f.diagnostics, [{ turn_key: request.turnNonce, purpose: 'reply', start_basis: 'output_requested', measurement: 'authored_lifecycle',
    transition_count: 0, transitions: [], terminal_ms: 20, outcome: 'cancelled_locally', reason: 'explicit_stop', cancel_status: 'unconfirmed' }]);
});

test('saved caller ACK gates content requests; exact canonical text is retained before synthesis and generation readiness is not completion', async t => {
  const saved = deferred(), synthesis = deferred();
  const f = fixture(t, { savedInputs: () => saved.promise, edge: async (route, body, _settings, base) => route === 'dialogue-synthesis' ? synthesis.promise : base(route, body) });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await settle();
  assert.equal(f.count('dialogue-turn'), 0); assert.equal(f.player.calls.prepare.length, 0);
  saved.resolve(clone(inputIds)); await until(() => f.transcripts.length === 1);
  const reply = f.replies[0], request = f.requests.find(request => request.route === 'dialogue-turn').body;
  assert.deepEqual(request.currentUserEventIds, inputIds.currentUserEventIds); assert.deepEqual(request.acceptedHistoryEventIds, []);
  assert.equal(f.transcripts[0].row.text, reply.text); assert.equal(f.transcripts[0].row.id, reply.owner.assistantEventId);
  assert.equal(f.dialogue.state.pending, true); assert.equal(f.queued.length, 0);
  synthesis.resolve(await audioFor(reply)); await until(() => f.player.calls.play.length === 1);
  assert.equal(f.player.calls.prepare[0][1], reply.textSha256); assert.equal(f.queued.length, 0);
});

test('one streamed request acknowledges canonical text before held audio without releasing unverified playback', async t => {
  const saved = deferred(), audio = deferred();
  const f = fixture(t, { streamed: true, savedInputs: () => saved.promise, edge: async (route, body, _settings, base) => {
    if (route === 'dialogue-response') return streamedReply(await base('dialogue-turn', body), audio.promise);
    return base(route, body);
  } });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await settle();
  assert.equal(f.count('dialogue-response'), 0, 'current source ACK still gates the combined request');
  saved.resolve(clone(inputIds)); await until(() => f.transcripts.length === 1);
  const reply = f.replies[0]; assert.equal(f.count('dialogue-response'), 1); assert.equal(f.count('dialogue-turn'), 0); assert.equal(f.count('dialogue-synthesis'), 0);
  assert.equal(f.lifecycle.filter(event => event.kind === 'text_ready').length, 1); assert.equal(f.transcripts[0].row.text, reply.text);
  assert.equal(f.dialogue.state.pending, true); assert.equal(f.player.calls.prepare.length, 0); assert.equal(f.player.calls.play.length, 0); assert.equal(f.queued.length, 0);
  audio.resolve(await audioFor(reply)); await until(() => f.player.calls.play.length === 1);
  assert.equal(f.player.calls.prepare[0][1], reply.textSha256); assert.equal(f.count('dialogue-response'), 1); assert.equal(f.lifecycle.filter(event => event.kind === 'text_ready').length, 1); assert.equal(f.queued.length, 0);
});

test('stream cancellation after early text cancels the reader and cannot play late audio or fall back', async t => {
  const audio = deferred(), cancelled = deferred(); let readerCancels = 0;
  const f = fixture(t, { streamed: true, edge: async (route, body, _settings, base) => {
    if (route === 'dialogue-response') return streamedReply(await base('dialogue-turn', body), audio.promise, () => { readerCancels++; });
    if (route === 'dialogue-cancel') return cancelled.promise;
    return base(route, body);
  } });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.transcripts.length === 1);
  const reply = f.replies[0], stop = f.dialogue.cancel({ turnNonce: reply.owner.turnNonce, reason: 'explicit_stop' });
  assert.equal(f.player.calls.cancel.length, 1); await until(() => readerCancels === 1);
  audio.resolve(await audioFor(reply)); await settle(); assert.equal(f.player.calls.prepare.length, 0); assert.equal(f.player.calls.play.length, 0);
  cancelled.resolve(cancelAck(f.requests.find(value => value.route === 'dialogue-cancel').body)); assert.equal(await stop, true);
  assert.equal(f.count('dialogue-response'), 1); assert.equal(f.count('dialogue-turn'), 0); assert.equal(f.count('dialogue-synthesis'), 0); assert.equal(f.queued.length, 0); assert.deepEqual(f.failures, []);
});

test('a structured stream budget failure is terminal and never retries through the split endpoints', async t => {
  const f = fixture(t, { streamed: true, edge: async (route, body, _settings, base) => {
    if (route === 'dialogue-response') {
      const reply = await base('dialogue-turn', body);
      return new Response(JSON.stringify({ type: 'text', result: reply }) + '\n' + JSON.stringify({ type: 'error', error: { code: 'COST_BUDGET_EXCEEDED', message: 'Synthetic budget boundary.' } }) + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return base(route, body);
  } });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.failures.length === 1);
  assert.deepEqual(f.failures, [{ code: 'COST_BUDGET_EXCEEDED', recoveryNeeded: true }]);
  assert.equal(f.transcripts.length, 1); assert.equal(f.player.calls.prepare.length, 0); assert.equal(f.player.calls.play.length, 0); assert.equal(f.queued.length, 0);
  assert.equal(f.count('dialogue-response'), 1); assert.equal(f.count('dialogue-turn'), 0); assert.equal(f.count('dialogue-synthesis'), 0);
});

test('failed or missing saved caller input never issues a reply request or fabricates speech', async t => {
  for (const savedInputs of [async () => { throw Error('raw ACK failed'); }, async () => ({ ...clone(inputIds), currentUserEventIds: [] })]) {
    const f = fixture(t, { savedInputs }); await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.failures.length === 1);
    assert.equal(f.count('dialogue-turn'), 0); assert.equal(f.player.calls.play.length, 0); assert.equal(f.transcripts.length, 0); assert.equal(f.queued.length, 0);
  }
});

test('writer and reader budget failures preserve the safe code without automatic retry or playback evidence', async t => {
  for (const code of ['BUDGET_EXCEEDED', 'COST_BUDGET_EXCEEDED']) for (const rejectedRoute of ['dialogue-turn', 'dialogue-synthesis']) {
    const privateMessage = 'PRIVATE_PROVIDER_TOKEN_CANARY', request = turnRequest(1);
    const f = fixture(t, { edge: async (route, body, _settings, base) => {
      if (route === rejectedRoute) throw Object.assign(Error(privateMessage), { code, body: { authorization: privateMessage } });
      return base(route, body);
    } });
    await f.dialogue.initialize(); f.dialogue.create(request); await until(() => f.failures.length === 1); await settle();
    assert.deepEqual(f.failures, [{ code, recoveryNeeded: true }]);
    assert.deepEqual(f.lifecycle.filter(event => event.kind === 'failed'), [{ kind: 'failed', turnNonce: request.turnNonce, code }]);
    assert.equal(f.dialogue.state.pending, false); assert.equal(f.player.calls.prepare.length, 0); assert.equal(f.player.calls.play.length, 0);
    assert.equal(await f.dialogue.resume({ turnNonce: request.turnNonce }), false);
    if (f.replies.length) f.event('played_through', f.replies[0].owner, strong);
    await settle();
    assert.equal(f.count('dialogue-context'), 1); assert.equal(f.count('dialogue-turn'), 1);
    assert.equal(f.count('dialogue-synthesis'), rejectedRoute === 'dialogue-synthesis' ? 1 : 0);
    assert.equal(f.count('dialogue-cancel'), 0); assert.equal(f.queued.length, 0);
    assert.equal(JSON.stringify([f.lifecycle, f.failures, f.states, f.transcripts]).includes(privateMessage), false);
  }
});

test('unsafe provider error codes and private bodies never enter failure callbacks or lifecycle events', async t => {
  for (const unsafeCode of ['token=PRIVATE_CODE_TOKEN_CANARY', 'PRIVATE_' + 'A'.repeat(65), 'private_code', { token: 'PRIVATE_CODE_TOKEN_CANARY' }, undefined]) {
    const privateMessage = 'PRIVATE_ERROR_MESSAGE_CANARY', f = fixture(t, { edge: async (route, body, _settings, base) => {
      if (route === 'dialogue-turn') throw Object.assign(Error(privateMessage), { code: unsafeCode, body: { token: 'PRIVATE_BODY_TOKEN_CANARY' } });
      return base(route, body);
    } });
    const request = turnRequest(1); await f.dialogue.initialize(); f.dialogue.create(request); await until(() => f.failures.length === 1);
    assert.deepEqual(f.failures, [{ code: 'AUTHORED_DIALOGUE_FAILED', recoveryNeeded: true }]);
    assert.deepEqual(f.lifecycle.filter(event => event.kind === 'failed'), [{ kind: 'failed', turnNonce: request.turnNonce, code: 'AUTHORED_DIALOGUE_FAILED' }]);
    assert.equal(JSON.stringify([f.lifecycle, f.failures, f.states]).includes('PRIVATE_'), false);
    assert.equal(f.count('dialogue-turn'), 1); assert.equal(f.count('dialogue-synthesis'), 0);
  }
});

test('unconfirmed cancellation sanitizes private error codes while retaining its specific fallback', async t => {
  const privateValue = 'PRIVATE_CANCEL_TOKEN_CANARY', f = fixture(t, { edge: async (route, body, _settings, base) => {
    if (route === 'dialogue-cancel') throw Object.assign(Error(privateValue), { code: 'token=' + privateValue, body: { token: privateValue } });
    return base(route, body);
  } });
  const reply = await f.prepare(); assert.equal(await f.dialogue.cancel({ turnNonce: reply.owner.turnNonce }), false);
  assert.deepEqual(f.failures, [{ code: 'DIALOGUE_CANCEL_UNCONFIRMED', recoveryNeeded: true }]);
  assert.deepEqual(f.lifecycle.filter(event => event.kind === 'failed'), [{ kind: 'failed', turnNonce: reply.owner.turnNonce, code: 'DIALOGUE_CANCEL_UNCONFIRMED' }]);
  assert.equal(JSON.stringify([f.lifecycle, f.failures, f.states]).includes(privateValue), false);
  f.event('played_through', reply.owner, strong); await settle();
  assert.equal(f.queued.length, 0); assert.equal(f.count('dialogue-cancel'), 1); assert.equal(f.count('dialogue-turn'), 1); assert.equal(f.count('dialogue-synthesis'), 1);
});

test('empty startup source remains explicit rather than manufacturing a current caller', async t => {
  const f = fixture(t, { savedInputs: async () => ({ currentUserEventIds: [], acceptedHistoryEventIds: [], qualifiedUserEventIds: [] }) });
  await f.dialogue.initialize(); f.dialogue.create({ purpose: 'startup', turnNonce: uid(31) }); await until(() => f.player.calls.play.length === 1);
  const body = f.requests.find(value => value.route === 'dialogue-turn').body;
  assert.equal(body.purpose, 'startup'); assert.deepEqual(body.currentUserEventIds, []); assert.deepEqual(body.acceptedHistoryEventIds, []);
});

test('estimated drain releases lifecycle without a report; genuine late strong evidence is once-only and stays bound to the old turn', async t => {
  const f = fixture(t), old = await f.prepare(); f.event('estimated_drain', old.owner);
  assert.equal(f.dialogue.state.pending, false); assert.equal(f.queued.length, 0); assert(f.lifecycle.some(value => value.kind === 'estimated_drain'));
  f.dialogue.create(turnRequest(2)); await until(() => f.player.calls.play.length === 2); const next = f.replies[1];
  f.event('played_through', old.owner, strong); f.event('played_through', old.owner, strong); f.event('estimated_drain', old.owner);
  assert.equal(f.queued.length, 1); assert.deepEqual(f.queued[0].owner, old.owner); assert.equal(f.queued[0].generation, old.generation);
  assert.notEqual(f.queued[0].owner.turnNonce, next.owner.turnNonce); assert.equal(f.dialogue.state.pending, true);
  f.event('played_through', next.owner, strong); assert.equal(f.queued.length, 2); assert.equal(f.dialogue.state.pending, false);
  assert.equal(f.transcripts.length, 2, 'evidence promotion never rewrites or duplicates canonical text');
});

test('foreign source/session/nonce/revision callbacks and missing strong label cannot release or report current output', async t => {
  const f = fixture(t), reply = await f.prepare();
  for (const change of [{ scope: `https://other.example|${uid(1)}` }, { sessionId: uid(900) }, { companionId: 'juno' }, { callEpoch: 12 },
    { turnNonce: uid(901) }, { turnId: uid(902) }, { assistantEventId: uid(903) }, { authorityGeneration: 8 }, { expectedMemoryRevision: 5 }, { playbackEpoch: 50 }]) {
    f.event('played_through', { ...reply.owner, ...change }, strong);
  }
  f.event('played_through', reply.owner); f.event('render_drained', reply.owner);
  assert.equal(f.queued.length, 0); assert.equal(f.dialogue.state.pending, true);
  f.event('played_through', reply.owner, strong); assert.equal(f.queued.length, 1); assert.equal(f.dialogue.state.pending, false);
});

test('cancel is local and terminal before its server ACK; late synthesis cannot prepare or play the cancelled turn', async t => {
  const synthesis = deferred(), cancelled = deferred();
  const f = fixture(t, { edge: async (route, body, _settings, base) => route === 'dialogue-synthesis' ? synthesis.promise : route === 'dialogue-cancel' ? cancelled.promise : base(route, body) });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.count('dialogue-synthesis') === 1);
  const reply = f.replies[0]; assert.equal(await f.dialogue.cancel({ turnNonce: uid(99) }), false);
  const stop = f.dialogue.cancel({ turnNonce: reply.owner.turnNonce, reason: 'explicit_stop' });
  assert.equal(f.player.calls.cancel.length, 1); synthesis.resolve(await audioFor(reply)); await settle();
  assert.equal(f.player.calls.prepare.length, 0, 'a cancelled source must not be prepared while its cancellation ACK is pending');
  f.event('played_through', reply.owner, strong); assert.equal(f.queued.length, 0);
  cancelled.resolve(cancelAck(f.requests.find(value => value.route === 'dialogue-cancel').body)); assert.equal(await stop, true);
  assert.equal(f.player.calls.play.length, 0);
});

test('cancel during player preparation prevents a late prepare success from playing', async t => {
  const cancelled = deferred(), player = playerFixture(); player.prepareGate = deferred();
  const f = fixture(t, { player, edge: async (route, body, _settings, base) => route === 'dialogue-cancel' ? cancelled.promise : base(route, body) });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => player.calls.prepare.length === 1);
  const reply = f.replies[0], stop = f.dialogue.cancel({ turnNonce: reply.owner.turnNonce });
  player.prepareGate.resolve(true); await settle(); assert.equal(player.calls.play.length, 0);
  cancelled.resolve(cancelAck(f.requests.find(value => value.route === 'dialogue-cancel').body)); assert(await stop);
});

test('foreign or ambiguous cancel acknowledgements cannot settle another source while local output remains stopped', async t => {
  for (const change of [{ protocol: 'other' }, { sessionId: uid(899) }, { callEpoch: 99 }, { authorityGeneration: 99 },
    { turnNonce: uid(898) }, { status: 'unknown' }, { cancelled: false }]) {
    const f = fixture(t, { edge: async (route, body, _settings, base) => {
      const value = await base(route, body); return route === 'dialogue-cancel' ? { ...value, ...change } : value;
    } });
    const reply = await f.prepare(); assert.equal(await f.dialogue.cancel({ turnNonce: reply.owner.turnNonce }), false);
    assert.equal(f.player.calls.cancel.length, 1); assert.equal(f.failures.length, 1);
    f.event('played_through', reply.owner, strong); assert.equal(f.queued.length, 0);
  }
});

test('scope invalidation and disposal discard late text before it can synthesize or mutate canonical history', async t => {
  for (const ending of ['invalidate', 'dispose']) {
    const turn = deferred(), returned = deferred(); let sourceHashCalls = 0;
    const f = fixture(t, { subtle: { digest: (...args) => { sourceHashCalls++; return webcrypto.subtle.digest(...args); } },
      edge: async (route, body, _settings, base) => {
        if (route !== 'dialogue-turn') return base(route, body);
        await turn.promise; const value = await base(route, body); returned.resolve(); return value;
      } });
    await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.count('dialogue-turn') === 1);
    if (ending === 'invalidate') { f.setCurrent(false); f.dialogue.invalidate('scope_changed'); } else f.dialogue.dispose();
    turn.resolve(); await returned.promise; await settle();
    assert.equal(sourceHashCalls, 0, 'late revoked text is rejected before another asynchronous digest/admission stage');
    assert.equal(f.transcripts.length, 0); assert.equal(f.count('dialogue-synthesis'), 0); assert.equal(f.player.calls.prepare.length, 0);
    assert.equal(f.queued.length, 0); assert(f.player.calls.invalidate.length > 0);
  }
});

test('recovery retires weak/strong source records; failed memory-free context cannot reuse old authority', async t => {
  let failRecovery = false;
  const f = fixture(t, { edge: async (route, body, _settings, base) => {
    if (route === 'dialogue-context' && body.omitLearningContext && failRecovery) throw Error('context unavailable');
    return base(route, body);
  } });
  const old = await f.prepare(); f.event('estimated_drain', old.owner); failRecovery = true;
  await assert.rejects(f.dialogue.recover(), /context unavailable/);
  f.event('played_through', old.owner, strong); assert.equal(f.queued.length, 0); assert.equal(f.dialogue.authority, null);
  assert.throws(() => f.dialogue.create(turnRequest(2)), /unavailable/);
  failRecovery = false; assert.equal(await f.dialogue.recover(), true); assert.equal(f.dialogue.authority.memoryMode, 'omitted'); assert.equal(f.dialogue.authority.memoryRevision, null);
});

test('a stale initialization response cannot replace a newer memory-free recovery authority', async t => {
  const oldContext = deferred(); let first = true;
  const f = fixture(t, { edge: async (route, body, _settings, base) => route === 'dialogue-context' && first ? (first = false, oldContext.promise) : base(route, body) });
  const old = f.dialogue.initialize(); assert.equal(await f.dialogue.recover(), true);
  oldContext.resolve(clone(initialAuthority)); assert.equal(await old, false); assert.equal(f.dialogue.authority.authorityGeneration, 8); assert.equal(f.dialogue.authority.memoryRevision, null);
});

test('initial omitted context has no reset while every recovery explicitly resets authority, including already-omitted recovery', async t => {
  let authorityGeneration = 8;
  const f = fixture(t, { edge: async (route, body, _settings, base) => {
    const value = await base(route, body);
    if (route === 'dialogue-context' && body.reset === true) value.authorityGeneration = ++authorityGeneration;
    return value;
  } });
  assert.equal(await f.dialogue.initialize(true), true);
  assert.deepEqual(f.requests[0].body, { protocol, sessionId, callEpoch, omitLearningContext: true });
  const controller = new AbortController();
  assert.equal(await f.dialogue.recover({ signal: controller.signal }), true);
  assert.deepEqual(f.requests[1].body, { protocol, sessionId, callEpoch, omitLearningContext: true, reset: true });
  assert.equal(f.requests[1].signal, controller.signal); assert.equal(f.dialogue.authority.authorityGeneration, 9);
  assert.equal(await f.dialogue.recover(), true);
  assert.deepEqual(f.requests[2].body, { protocol, sessionId, callEpoch, omitLearningContext: true, reset: true });
  assert.equal(f.dialogue.authority.authorityGeneration, 10); assert.equal(f.count('dialogue-turn'), 0); assert.equal(f.player.calls.play.length, 0);
});

test('mismatched turn ownership, canonical source, and text digest never reach synthesis', async t => {
  const changes = [value => { value.owner.sessionId = uid(999); }, value => { value.owner.turnNonce = uid(998); },
    value => { value.owner.scope = `https://service.example|${uid(997)}`; }, value => { value.owner.expectedMemoryRevision++; },
    value => { value.assistantEvent.id = uid(996); }, value => { value.assistantEvent.storage = 'device'; },
    value => { value.assistantEvent.text += ' changed'; }, value => { value.textSha256 = '0'.repeat(64); }];
  for (const change of changes) {
    const f = fixture(t, { edge: async (route, body, _settings, base) => { const value = await base(route, body); if (route === 'dialogue-turn') change(value); return value; } });
    await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.failures.length === 1);
    assert.equal(f.transcripts.length, 0); assert.equal(f.count('dialogue-synthesis'), 0); assert.equal(f.player.calls.prepare.length, 0);
  }
});

test('synthesis owner mismatch and a real PCM digest refusal retain canonical text without playing or reporting it', async t => {
  const mismatch = fixture(t, { edge: async (route, body, _settings, base) => { const value = await base(route, body); if (route === 'dialogue-synthesis') value.manifest.owner.turnId = uid(888); return value; } });
  await mismatch.dialogue.initialize(); mismatch.dialogue.create(turnRequest(1)); await until(() => mismatch.failures.length === 1);
  assert.equal(mismatch.transcripts.length, 1); assert.equal(mismatch.player.calls.prepare.length, 0); assert.equal(mismatch.queued.length, 0);
  let contexts = 0;
  const player = createVerifiedPcmPlayback({ workletUrl: 'https://app.example/assets/verified-pcm-worklet.aaaaaaaaaaaa.js', baseUrl: 'https://app.example/', subtle: webcrypto.subtle,
    AudioContextConstructor: class { constructor() { contexts++; throw Error('bad PCM must not create a graph'); } }, AudioWorkletNodeConstructor: class {} });
  t.after(() => player.dispose());
  const corrupt = fixture(t, { player, edge: async (route, body, _settings, base) => { const value = await base(route, body); if (route === 'dialogue-synthesis') value.manifest.pcmSha256 = '0'.repeat(64); return value; } });
  await corrupt.dialogue.initialize(); corrupt.dialogue.create(turnRequest(1)); await until(() => corrupt.failures.length === 1);
  assert.equal(corrupt.transcripts.length, 1); assert.equal(corrupt.queued.length, 0); assert.equal(contexts, 0);
});

test('holds before prepare are retained and resolved by their own confirmed candidate decision', async t => {
  const synthesis = deferred(), f = fixture(t, { edge: async (route, body, _settings, base) => route === 'dialogue-synthesis' ? synthesis.promise : base(route, body) });
  await f.dialogue.initialize(); f.dialogue.create(turnRequest(1)); await until(() => f.count('dialogue-synthesis') === 1);
  const reply = f.replies[0], candidate = { turnNonce: reply.owner.turnNonce, candidateId: 'short-candidate', decisionEpoch: 2 };
  assert(f.dialogue.pauseCandidate(candidate));
  synthesis.resolve(await audioFor(reply)); await until(() => f.player.calls.play.length === 1);
  assert(f.player.calls.pause.some(value => value.candidateId === candidate.candidateId));
  assert(f.dialogue.resolveCandidate({ ...candidate, kind: 'rejected_noise' })); assert.equal(f.player.calls.resolve.at(-1).kind, 'rejected_noise');
  const uncertain = { ...candidate, candidateId: 'uncertain', decisionEpoch: 3 };
  f.dialogue.pauseCandidate(uncertain);
  assert.equal(await f.dialogue.resume({ turnNonce: reply.owner.turnNonce }), false);
  assert(f.dialogue.resolveCandidate({ ...uncertain, kind: 'unconfirmed_input' }));
  assert.equal(f.player.calls.resolve.at(-1).kind, 'unconfirmed_input'); assert.equal(f.player.calls.resume.length, 0);
});

test('stale candidate epochs cannot replace a newer hold or authorize its rejection', async t => {
  const f = fixture(t), reply = await f.prepare(); const candidate = { turnNonce: reply.owner.turnNonce, candidateId: 'candidate', decisionEpoch: 4 };
  assert(f.dialogue.pauseCandidate(candidate)); assert.equal(f.dialogue.pauseCandidate({ ...candidate, decisionEpoch: 3 }), false);
  assert.equal(f.dialogue.resolveCandidate({ ...candidate, decisionEpoch: 3, kind: 'rejected_noise' }), false);
  assert(f.dialogue.resolveCandidate({ ...candidate, kind: 'rejected_noise' }));
  assert.equal(f.dialogue.pauseCandidate(candidate), false, 'resolved candidate duplicates cannot reopen an old hold');
});

test('an explicit resume retries only the current device context after all candidate holds release', async t => {
  const f = fixture(t), reply = await f.prepare(), request = { turnNonce: reply.owner.turnNonce };
  const candidates = [1, 2].map(epoch => ({ ...request, candidateId: 'input-' + epoch, decisionEpoch: epoch }));
  for (const candidate of candidates) f.dialogue.pauseCandidate(candidate);
  assert(f.dialogue.resolveCandidate({ ...candidates[0], kind: 'unconfirmed_input' }));
  assert.equal(await f.dialogue.resume(request), false);
  assert(f.dialogue.resolveCandidate({ ...candidates[1], kind: 'rejected_noise' }));
  assert.equal(await f.dialogue.resume({ turnNonce: uid(77) }), false);
  f.player.resumeResult = false; assert.equal(await f.dialogue.resume(request), false);
  f.player.resumeResult = true; assert.equal(await f.dialogue.resume(request), true);
  assert.deepEqual(f.player.calls.resume, [{ owner: reply.owner }, { owner: reply.owner }]);
  f.event('resume_applied', reply.owner); assert(f.lifecycle.some(event => event.kind === 'resumed'));
});

test('speed changes apply to the next authored synthesis and never reinterpret the current PCM rate', async t => {
  const f = fixture(t), old = await f.prepare(); assert(f.dialogue.requestSpeed(1.1));
  assert.equal(f.dialogue.speed.applied, .85); assert.equal(f.dialogue.speed.pending, true); assert.equal(f.count('dialogue-synthesis'), 1);
  f.event('played_through', old.owner, strong); f.dialogue.create(turnRequest(2)); await until(() => f.player.calls.play.length === 2);
  const turns = f.requests.filter(value => value.route === 'dialogue-turn'); assert.equal(turns[1].body.speechSpeed, 1.1);
  assert.equal(f.dialogue.speed.applied, 1.1); assert.equal(f.dialogue.speed.pending, false);
});

function storageFixture() {
  const rows = new Map();
  return { rows, async put(account, row) { const key = account + '|' + row.id, old = rows.get(key); if (old && JSON.stringify(old) !== JSON.stringify(row)) throw Error('immutable durable report'); rows.set(key, clone(row)); },
    async list(account) { return [...rows].filter(([key]) => key.startsWith(account + '|')).map(([, row]) => clone(row)); }, async remove(account, id) { rows.delete(account + '|' + id); } };
}
function playbackReport(n = 1, account = scope) {
  return { protocol, owner: { scope: account, sessionId, companionId, callEpoch, turnNonce: uid(300 + n), turnId: uid(400 + n), assistantEventId: uid(500 + n),
    authorityGeneration: 7, expectedMemoryRevision: 4, playbackEpoch: n }, generation: n, receiptId: uid(500 + n), qualifiedUserEventIds: [uid(10)] };
}
const pendingAuthority = { sessionId, callEpoch, authorityGeneration: 7, memoryRevision: 4 };
const ack = value => ({ protocol, owner: clone(value.owner), generation: value.generation, receiptId: value.receiptId, status: 'recorded', reason: null });

test('playback delivery retries exact payload and removes only exact known recorded/discarded ACKs', async () => {
  const storage = storageFixture(), value = playbackReport(), sent = []; let attempt = 0, time = 0;
  const mutations = [result => ({ ...result, owner: { ...result.owner, scope: `https://service.example|${uid(99)}` } }),
    result => ({ ...result, owner: { ...result.owner, sessionId: uid(98) } }), result => ({ ...result, receiptId: uid(97) }),
    result => ({ ...result, generation: 99 }), result => ({ ...result, status: 'discarded', reason: 'unknown' }),
    result => ({ ...result, status: 'recorded', reason: 'stale_revision' })];
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, now: () => time, send: async body => {
    sent.push(clone(body)); const index = attempt++; if (index === 0) throw Error('offline');
    if (index <= mutations.length) return mutations[index - 1](ack(body));
    return { ...ack(body), status: 'discarded', reason: 'stale_revision' };
  } });
  await delivery.queue(value);
  for (let i = 0; i <= mutations.length; i++) {
    assert.equal((await delivery.flush()).delivered, 0); assert.equal((await delivery.pending(scope, pendingAuthority)).length, 1); time += 300_000;
  }
  assert.equal((await delivery.flush()).delivered, 1); assert.equal((await delivery.pending(scope, pendingAuthority)).length, 0);
  assert(sent.every(item => JSON.stringify(item) === JSON.stringify(value)));
});

test('durable report identity survives reload, duplicate queue timestamps, and caller mutation without shadowing old evidence', async () => {
  const storage = storageFixture(), value = playbackReport(), first = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async body => ack(body) });
  await first.queue(value); const originalRow = clone([...storage.rows.values()][0]); await first.queue(value);
  assert.deepEqual([...storage.rows.values()][0], originalRow, 'an exact retry preserves immutable created_at');
  value.owner.expectedMemoryRevision = 99; value.qualifiedUserEventIds.push(uid(11));
  const [retained] = await first.pending(scope, pendingAuthority); assert.equal(retained.owner.expectedMemoryRevision, 4); assert.deepEqual(retained.qualifiedUserEventIds, [uid(10)]);
  try { retained.owner.scope = `https://bad.example|${uid(90)}`; retained.qualifiedUserEventIds.push(uid(12)); } catch { /* Frozen snapshots may reject mutation. */ }
  const reloaded = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async body => ack(body) });
  await assert.rejects(Promise.resolve().then(() => reloaded.queue({ ...playbackReport(), generation: 77 })), /identity|immutable/i);
  const pending = await reloaded.pending(scope, pendingAuthority); assert.equal(pending.length, 1); assert.equal(pending[0].generation, 1); assert.equal(pending[0].owner.scope, scope);
  assert.equal((await reloaded.flush()).delivered, 1);
});

test('each companion playback keeps its local region through reload, scope changes and network retries without modifying report authority', async () => {
 for (const companion of ['alex', 'mia', 'juno']) {
  const storage = storageFixture(), value = playbackReport(), otherScope = `https://service.example|${uid(99)}`;
  value.owner.companionId = companion;
  const options = { invocation_region: 'ap-northeast-1' }, original = clone(value), sent = []; let active = scope, time = 0;
  const first = createAuthoredPlaybackDelivery({ storage, getScope: () => active, send: async body => ack(body) });
  const queued = first.queue(value, options); options.invocation_region = 'us-west-2'; await queued;
  const originalRow = clone([...storage.rows.values()][0]); assert.equal(originalRow.invocation_region, 'ap-northeast-1'); assert.deepEqual(originalRow.body, original);
  await first.queue(value, { invocation_region: 'eu-west-1' }); assert.deepEqual([...storage.rows.values()][0], originalRow);
  const reloaded = createAuthoredPlaybackDelivery({ storage, getScope: () => active, now: () => time, send: async (body, owner, region) => {
    sent.push({ body: clone(body), owner, region }); if (sent.length === 1) throw TypeError('Network unavailable'); return ack(body);
  } });
  active = otherScope; await reloaded.flush(); assert.equal(sent.length, 0);
  active = scope; await reloaded.flush(); assert.equal(sent.length, 1); await reloaded.flush(); assert.equal(sent.length, 1, 'network failure cannot immediately retry or drop the pin');
  time = 10_000; assert.equal((await reloaded.flush()).delivered, 1);
  assert.deepEqual(sent, [1, 2].map(() => ({ body: original, owner: scope, region: 'ap-northeast-1' })));
 }
});

test('old and invalid-region playback rows retain their unpinned legacy route for all companions', async () => {
  for (const [companion, region] of ['alex', 'mia', 'juno'].flatMap(companion => [undefined, 'any', 'ap-northeast-1&x=y'].map(region => [companion, region]))) {
    const storage = storageFixture(), value = playbackReport(); value.owner.companionId = companion;
    await storage.put(scope, { id: value.receiptId, kind: 'event', created_at: new Date().toISOString(), body: value, ...(region === undefined ? {} : { invocation_region: region }) });
    const sent = [], delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async (body, owner, selectedRegion) => {
      sent.push({ body: clone(body), owner, selectedRegion }); return ack(body);
    } });
    assert.equal((await delivery.flush()).delivered, 1); assert.deepEqual(sent, [{ body: value, owner: scope, selectedRegion: undefined }]);
  }
});

test('each companion concurrent receipt keeps its first durable region when put ignores metadata differences', async () => {
 for (const companion of ['alex', 'mia', 'juno']) {
  const value = playbackReport(); value.owner.companionId = companion;
  let row, readable = true, time = 0; const regions = [];
  const storage = {
    async list() { if (!readable) throw Error('Temporary IndexedDB read failure'); return row ? [clone(row)] : []; },
    // Like createLearningOutbox.put, equal body/id/time preserves the existing
    // record and returns success, even when local routing metadata differs.
    async put(account, proposed) { row = { ...clone(proposed), invocation_region: 'ap-northeast-1' }; readable = false; },
    async remove() { row = undefined; },
  };
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, now: () => time, send: async (body, owner, region) => {
    regions.push(region); if (regions.length === 1) throw TypeError('Network unavailable'); return ack(body);
  } });
  await delivery.queue(value, { invocation_region: 'us-west-2' }); await delivery.flush();
  assert.deepEqual(regions, [], 'an ambiguous successful put cannot send an unconfirmed region');
  readable = true; await delivery.flush(); assert.deepEqual(regions, ['ap-northeast-1']);
  time = 10_000; await delivery.flush(); assert.deepEqual(regions, ['ap-northeast-1', 'ap-northeast-1']);
 }
});

test('each companion later durable region conflict cannot move a sent memory-only receipt to another region', async () => {
 for (const companion of ['alex', 'mia', 'juno']) {
  const storage = storageFixture(), value = playbackReport(), regions = []; value.owner.companionId = companion;
  const put = storage.put; storage.put = async () => { throw Error('Quota unavailable'); }; let time = 0;
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, now: () => time, send: async (body, owner, region) => { regions.push(region); throw TypeError('Network unavailable'); } });
  await delivery.queue(value, { invocation_region: 'us-west-2' }); await delivery.flush(); assert.deepEqual(regions, ['us-west-2']);
  storage.put = put;
  await storage.put(scope, { id: value.receiptId, kind: 'event', created_at: new Date().toISOString(), body: value, invocation_region: 'ap-northeast-1' });
  time = 10_000; await delivery.flush(); assert.deepEqual(regions, ['us-west-2'], 'conflicting routing defers this sender instead of failing over');
  assert.deepEqual(await delivery.pending(scope, pendingAuthority), [value], 'the immutable report remains available for its source-bound transaction');
 }
});

test('a rejected legacy report backs off without blocking later completion reports or changing its immutable owner', async () => {
  const storage = storageFixture(), first = playbackReport(1), second = playbackReport(2), sent = []; let time = 0;
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, now: () => time, send: async value => {
    sent.push(clone(value));
    if (value.receiptId === first.receiptId) throw Object.assign(Error('State changed'), { status: 409, code: 'MEMORY_CHANGED' });
    return ack(value);
  } });
  await delivery.queue(first); await delivery.queue(second);
  assert.equal((await delivery.flush()).delivered, 1); assert.equal(sent.length, 2);
  time = 5000; assert.equal((await delivery.flush()).delivered, 0); assert.equal(sent.length, 2);
  time = 10000; await delivery.flush(); assert.equal(sent.length, 3); assert.deepEqual(sent[0], sent[2]);
  time = 15000; await delivery.flush(); assert.equal(sent.length, 3);
  time = 30000; await delivery.flush(); assert.equal(sent.length, 4); assert.deepEqual(sent[0], sent[3]);
  assert.deepEqual(await delivery.pending(scope, pendingAuthority), [first]);
});

test('legacy delivery rate-limits a transport outage to its account and preserves reports without inventing discard ACKs', async () => {
  const storage = storageFixture(), first = playbackReport(), scope2 = `https://service.example|${uid(9)}`;
  let time = 0, active = scope, online = false, calls = 0;
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => active, now: () => time, send: async value => {
    calls++; if (!online) throw Error('Offline'); return ack(value);
  } });
  await delivery.queue(first); await delivery.queue(playbackReport(2, scope2));
  await delivery.flush(); assert.equal(calls, 1);
  time = 5000; await delivery.flush(); assert.equal(calls, 1);
  online = true; active = scope2; assert.equal((await delivery.flush()).delivered, 1);
  active = scope; assert.equal((await delivery.flush()).delivered, 0); assert.equal(calls, 2);
  assert.deepEqual(await delivery.pending(scope, pendingAuthority), [first]);
  time = 10000; assert.equal((await delivery.flush()).delivered, 1);
});

test('a confirmed legacy ACK tolerates local removal failure without hammering the retained disk duplicate', async () => {
  const storage = storageFixture(), value = playbackReport(), remove = storage.remove;
  let time = 0, removable = false, calls = 0;
  storage.remove = async (...args) => { if (!removable) throw Error('Disk unavailable'); return remove(...args); };
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, now: () => time,
    send: async value => { calls++; return ack(value); } });
  await delivery.queue(value); assert.equal((await delivery.flush()).delivered, 1);
  time = 5000; await delivery.flush(); assert.equal(calls, 1);
  removable = true; time = 10000; assert.equal((await delivery.flush()).delivered, 1);
  assert.equal((await delivery.pending(scope, pendingAuthority)).length, 0);
});

test('a verified quota-only new write failure preserves immutable current-call evidence without claiming durability', async () => {
  const storage = storageFixture(), value = playbackReport(), sent = [];
  storage.put = async () => { throw Error('quota unavailable'); };
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async body => { sent.push(clone(body)); return ack(body); } });
  await delivery.queue(value).catch(() => {});
  assert.equal(storage.rows.size, 0, 'a failed disk write is not represented as durable');
  const [pending] = await delivery.pending(scope, pendingAuthority); assert.deepEqual(pending, value); assert(Object.isFrozen(pending));
  value.generation = 99; value.owner.expectedMemoryRevision = 99;
  assert.equal((await delivery.flush()).delivered, 1); assert.equal(sent[0].generation, 1); assert.equal(sent[0].owner.expectedMemoryRevision, 4);
  assert.equal((await delivery.pending(scope, pendingAuthority)).length, 0);
  let ambiguous = false;
  const uncertainStorage = { async list() { if (ambiguous) throw Error('cannot verify disk'); return []; }, async put() { ambiguous = true; throw Error('write result unknown'); }, async remove() {} };
  const uncertain = createAuthoredPlaybackDelivery({ storage: uncertainStorage, getScope: () => scope, send: async body => ack(body) });
  await uncertain.queue(playbackReport()).catch(() => {});
  assert.equal((await uncertain.pending(scope, pendingAuthority)).length, 0, 'an ambiguous persisted identity cannot be silently replaced by memory');
});

test('recovered durable identity wins over conflicting memory captured while storage was unavailable', async () => {
  const storage = storageFixture(), value = playbackReport();
  const first = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async body => ack(body) }); await first.queue(value);
  const actualList = storage.list; storage.list = async () => { throw Error('disk temporarily unavailable'); };
  const sent = [], reloaded = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async body => { sent.push(clone(body)); return ack(body); } });
  await reloaded.queue({ ...playbackReport(), generation: 77 });
  storage.list = actualList;
  const pending = await reloaded.pending(scope, pendingAuthority); assert.equal(pending.length, 1); assert.equal(pending[0].generation, 1);
  assert.equal((await reloaded.flush()).delivered, 1); assert.equal(sent[0].generation, 1);
});

test('concurrent changed payloads cannot overwrite the first immutable report when disk reads are unavailable', async () => {
  let readable = false;
  const storage = { async list() { if (!readable) throw Error('disk unavailable'); return []; }, async put() { throw Error('must not write without an identity check'); }, async remove() {} };
  const sent = [], delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: async body => { sent.push(clone(body)); return ack(body); } });
  const first = delivery.queue(playbackReport()), changed = delivery.queue({ ...playbackReport(), generation: 77 });
  const settled = await Promise.allSettled([first, changed]);
  assert.equal(settled[0].status, 'fulfilled'); assert.equal(settled[1].status, 'rejected');
  const pending = await delivery.pending(scope, pendingAuthority); assert.equal(pending.length, 1); assert.equal(pending[0].generation, 1);
  assert.equal((await delivery.flush()).delivered, 0); assert.equal(sent.length, 0, 'an unreadable prior route cannot authorize an unpinned send');
  readable = true;
  assert.equal((await delivery.flush()).delivered, 1); assert.equal(sent[0].generation, 1);
});

test('an exact stale head report is retired and allows later recorded reports through the same flush', async () => {
 for (const reason of ['stale_authority', 'source_missing', 'session_missing']) {
  const storage = storageFixture(), first = playbackReport(1), second = playbackReport(2), sent = []; let rejectFirstAck = true, time = 0;
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, now: () => time, send: async value => {
    sent.push(clone(value));
    if (rejectFirstAck) { rejectFirstAck = false; return { ...ack(value), owner: { ...value.owner, authorityGeneration: 99 }, status: 'discarded', reason }; }
    return value.receiptId === first.receiptId ? { ...ack(value), status: 'discarded', reason } : ack(value);
  } });
  await delivery.queue(first); await delivery.queue(second);
  assert.equal((await delivery.flush()).delivered, 1); assert.equal((await delivery.pending(scope, pendingAuthority)).length, 1);
  assert.equal((await delivery.flush()).delivered, 0); time = 10_000;
  assert.equal((await delivery.flush()).delivered, 1); assert.equal((await delivery.pending(scope, pendingAuthority)).length, 0);
  assert.deepEqual(sent.map(value => value.receiptId), [first.receiptId, second.receiptId, first.receiptId]);
 }
});

test('in-flight account change cannot delete another account or relabel an old receipt; authority filters exclude retired reports', async () => {
  const storage = storageFixture(), scope2 = `https://service.example|${uid(9)}`, old = playbackReport(1), second = playbackReport(2, scope2), gate = deferred();
  let active = scope; const sent = [];
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => active, send: async (value, account) => { sent.push({ account, value: clone(value) }); return sent.length === 1 ? gate.promise : ack(value); } });
  await delivery.queue(old); await delivery.queue(second);
  assert.equal((await delivery.pending(scope, { ...pendingAuthority, memoryRevision: 99 })).length, 0);
  assert.equal((await delivery.pending(scope, { ...pendingAuthority, authorityGeneration: 99 })).length, 0);
  const flight = delivery.flush(); assert.equal(delivery.flush(), flight); await until(() => sent.length === 1);
  active = scope2; gate.resolve(ack(old)); assert.equal((await flight).delivered, 0);
  assert.equal((await delivery.pending(scope, pendingAuthority)).length, 1); assert.equal((await delivery.pending(scope2, pendingAuthority)).length, 1);
  assert.equal((await delivery.flush()).delivered, 1); active = scope; assert.equal((await delivery.flush()).delivered, 1);
  assert.deepEqual(sent.map(value => value.account), [scope, scope2, scope]); assert.deepEqual(sent[0].value, sent[2].value);
});

test('already played report is joined into the next turn while its optional standalone ACK is still pending', async t => {
  const storage = storageFixture(), sendGate = deferred();
  const delivery = createAuthoredPlaybackDelivery({ storage, getScope: () => scope, send: () => sendGate.promise });
  const f = fixture(t, { delivery }), old = await f.prepare(); f.event('played_through', old.owner, strong);
  f.dialogue.create(turnRequest(2)); await until(() => f.count('dialogue-turn') === 2);
  const body = f.requests.filter(value => value.route === 'dialogue-turn')[1].body;
  assert.equal(body.pendingPlaybackReports.length, 1); assert.deepEqual(body.pendingPlaybackReports[0].owner, old.owner);
  sendGate.resolve(ack(body.pendingPlaybackReports[0]));
});
