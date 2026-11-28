import { createLearningOutbox } from '../src/learning-outbox.js';
import { validSpeed } from './speech-speed.js';
import { readAuthoredResponse } from './authored-response.js';
import { validInvocationRegion } from './conversation-mode.js';

export const AUTHORED_DIALOGUE_PROTOCOL = 'authored_dialogue_v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[0-9a-f]{64}$/;
const fields = ['scope', 'sessionId', 'companionId', 'callEpoch', 'turnNonce', 'turnId', 'assistantEventId', 'authorityGeneration', 'expectedMemoryRevision', 'playbackEpoch'];
const integer = value => Number.isSafeInteger(value) && value >= 0;
const revision = value => value === null || integer(value);
const ids = value => Array.isArray(value) && value.length <= 3000 && value.every(id => typeof id === 'string' && UUID.test(id)) && new Set(value).size === value.length;
const key = value => JSON.stringify(fields.map(field => value?.[field]));
const ownerValid = value => value && typeof value.scope === 'string' && UUID.test(value.sessionId) && UUID.test(value.turnNonce) && UUID.test(value.turnId) && UUID.test(value.assistantEventId) &&
  ['alex', 'mia', 'juno'].includes(value.companionId) && ['callEpoch', 'authorityGeneration', 'playbackEpoch'].every(field => integer(value[field])) && revision(value.expectedMemoryRevision);
const same = (a, b) => ownerValid(a) && ownerValid(b) && key(a) === key(b);
const protocol = AUTHORED_DIALOGUE_PROTOCOL;
const safeFailureCode=(value,fallback)=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(value)?value:fallback;

export async function authoredTextSha256(text, subtle = globalThis.crypto?.subtle) {
  if (typeof text !== 'string' || !subtle?.digest) throw new TypeError('Text digest unavailable.');
  return [...new Uint8Array(await subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(value => value.toString(16).padStart(2, '0')).join('');
}
function report(value) {
  if (!value || value.protocol !== protocol || !ownerValid(value.owner) || !integer(value.generation) || !UUID.test(value.receiptId) || !ids(value.qualifiedUserEventIds)) throw new TypeError('Invalid authored playback report.');
  return Object.freeze({ protocol, owner: Object.freeze(Object.fromEntries(fields.map(field => [field, value.owner[field]]))), generation: value.generation,
    receiptId: value.receiptId, qualifiedUserEventIds: Object.freeze([...value.qualifiedUserEventIds]) });
}

const lifecycleReasons = new Set(['accepted_turn', 'explicit_stop', 'authority_revoked', 'budget_exhausted', 'connection_changed',
  'page_hidden', 'scope_changed', 'call_end', 'context_failed', 'invalid_audio', 'response_failed']);
const candidateDecisions = new Set(['accepted_turn', 'rejected_noise', 'rejected_echo', 'unconfirmed_input', 'uncertain', 'asr_failed', 'dismissed_by_user']);
const contextStates = new Set(['running', 'suspended', 'interrupted', 'closed']);

function authoredTrace({ turnNonce, purpose }, now, onDiagnostic) {
  // All offsets share this local monotonic origin. The first audio milestone
  // is receipt of the worklet's first-render signal. The cursor is the most
  // recent worklet snapshot and cannot establish what reached the listener.
  const clock = () => { try { const value = now(); return Number.isFinite(value) ? value : null; } catch { return null; } };
  const start = clock();
  let last = 0, reported = false;
  const at = () => {
    const time = clock();
    if (start === null || time === null) return last;
    return last = Math.min(7_200_000, Math.max(last, Math.round(time - start)));
  };
  const value = { turn_key: turnNonce, purpose, start_basis: 'output_requested', measurement: 'authored_lifecycle', transition_count: 0, transitions: [] };
  return {
    mark(field) { value[field] ??= at(); },
    audio(timings) {
      this.mark('audio_received_ms');
      for (const [key, field] of [['totalMs', 'server_total_ms'], ['authorMs', 'server_author_ms'], ['synthesisMs', 'server_synthesis_ms']]) {
        const duration = timings?.[key];
        if (Number.isFinite(duration) && duration >= 0 && duration <= 180_000) value[field] = Math.round(duration);
      }
    },
    transition(kind, { decisionEpoch, decision, sourceFrame, contextState } = {}) {
      if (value.outcome || kind === 'candidate_decision' && (!integer(decisionEpoch) || !candidateDecisions.has(decision))) return;
      value.transition_count = Math.min(1_000_000, value.transition_count + 1);
      value.transitions.push({ kind, at_ms: at(), ...(integer(decisionEpoch) ? { decision_epoch: decisionEpoch } : {}),
        ...(kind === 'candidate_decision' ? { decision } : {}),
        ...(integer(sourceFrame) && sourceFrame <= 8_388_608 ? { source_frame: sourceFrame } : {}),
        ...(contextStates.has(contextState) ? { context_state: contextState } : {}) });
      if (value.transitions.length > 6) value.transitions.shift();
    },
    end(outcome, reason, metrics) {
      if (value.outcome) return;
      Object.assign(value, metrics, { outcome, terminal_ms: at() });
      if (reason) value.reason = lifecycleReasons.has(reason) ? reason : 'other';
    },
    report(cancelStatus = 'unconfirmed') {
      if (!value.outcome || reported || start === null) return;
      reported = true;
      if (value.outcome === 'cancelled_locally') {
        value.cancel_status = cancelStatus;
        if (cancelStatus !== 'unconfirmed') value.cancel_ack_ms = at();
      }
      try { onDiagnostic(value); } catch { /* Observability cannot change playback or authority. */ }
    },
  };
}

// The pending immutable report joins the next turn transaction too. A slow
// optional receipt ACK cannot make the next turn forget already played speech.
export function createAuthoredPlaybackDelivery({ getScope, send, storage, maxRequests = 50, now = Date.now,
  retryBaseMs = 10_000, retryMaxMs = 300_000 } = {}) {
  if (typeof getScope !== 'function' || typeof send !== 'function' || typeof now !== 'function' ||
    !Number.isSafeInteger(maxRequests) || maxRequests < 1 || !Number.isFinite(retryBaseMs) || retryBaseMs <= 0 ||
    !Number.isFinite(retryMaxMs) || retryMaxMs < retryBaseMs) throw new TypeError('Playback delivery callbacks required.');
  const memory = new Map(), routes = new Map(), attemptedRoutes = new Map(), unconfirmedRoutes = new Set(), routeConflicts = new Set(), writes = new Set(), flights = new Map(), retries = new Map(), accountRetries = new Map();
  const store = () => storage ??= createLearningOutbox('loop-authored-playback-v1');
  const identity = value => value.owner.scope + '|' + value.receiptId;
  const retainRoute = (id, region) => {
    // If a memory-only receipt was already sent, a later conflicting durable
    // route cannot turn its backoff into a retry in another region.
    if (attemptedRoutes.has(id) && attemptedRoutes.get(id) !== region) { routeConflicts.add(id); return; }
    routeConflicts.delete(id); routes.set(id, region);
  };
  const defer = (states, key) => {
    const attempt = Math.min((states.get(key)?.attempt || 0) + 1, 30);
    states.set(key, { attempt, due: now() + Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(attempt - 1, 20)) });
  };
  const acknowledged = (ack, value) => ack?.protocol === protocol && same(ack.owner, value.owner) &&
    ack.generation === value.generation && ack.receiptId === value.receiptId &&
    (ack.status === 'recorded' && ack.reason === null || ack.status === 'discarded' &&
      ['stale_authority', 'stale_revision', 'cancelled', 'source_changed', 'session_ended', 'source_missing', 'session_missing'].includes(ack.reason));
  async function pending(scope) {
    await Promise.allSettled([...writes]);
    let durable = [];
    try {
      const rows = (await store().list(scope)).map(row => ({ value: report(row.body), region: row.invocation_region }));
      durable = rows.map(({ value, region }) => { retainRoute(identity(value), validInvocationRegion(region)); return value; });
      // A completed read resolves both an existing row and its confirmed
      // absence. A failed read cannot change a previously pinned receipt.
      for (const [id, value] of memory) if (value.owner.scope === scope) unconfirmedRoutes.delete(id);
    } catch { /* Memory remains usable during this call. */ }
    const found = new Map(durable.map(value => [identity(value), value]));
    for (const [id, value] of memory) if (value.owner.scope === scope) {
      const stored=found.get(id);
      if(stored&&JSON.stringify(stored)!==JSON.stringify(value)){memory.delete(id);continue;}
      if(!stored)found.set(id,value);
    }
    return [...found.values()];
  }
  return {
    queue(value, options = {}) {
      const normalized = report(value), id = identity(normalized), old = memory.get(id);
      const requestedRegion = validInvocationRegion(options.invocation_region);
      if (old && JSON.stringify(old) !== JSON.stringify(normalized)) throw new TypeError('Playback report identity changed.');
      const prior = [...writes];
      const work = Promise.allSettled(prior).then(async () => {
        const settled=memory.get(id);
        if(settled&&JSON.stringify(settled)!==JSON.stringify(normalized))throw new TypeError('Playback report identity changed.');
        let durable, region = routes.has(id) ? routes.get(id) : requestedRegion;
        try { durable = await store().list(normalized.owner.scope); }
        catch {
          if (!routes.has(id)) unconfirmedRoutes.add(id);
          memory.set(id, normalized); retainRoute(id, region); return;
        } // Optional persistence unavailable; preserve evidence while resolving any unknown receipt route before delivery.
        const existing = durable.find(row => row.id === normalized.receiptId);
        if (existing && JSON.stringify(report(existing.body)) !== JSON.stringify(normalized)) throw new TypeError('Playback report identity changed.');
        if (existing) region = validInvocationRegion(existing.invocation_region);
        let writeError;
        try {
          await store().put(normalized.owner.scope, { id: normalized.receiptId, kind: 'event',
            created_at: existing?.created_at || new Date().toISOString(), body: normalized,
            ...(region ? { invocation_region: region } : {}) });
        } catch(error) { writeError = error; }
        // The shared outbox can keep a concurrent, identical report without
        // replacing its local metadata. Confirm its original route even after
        // a successful put; network retry must never move it between regions.
        let confirmed;
        try { confirmed = (await store().list(normalized.owner.scope)).find(row => row.id === normalized.receiptId); }
        catch(error) {
          if (writeError) throw error;
          unconfirmedRoutes.add(id);
          memory.set(id, normalized); retainRoute(id, region); return;
        }
        if(confirmed&&JSON.stringify(report(confirmed.body))!==JSON.stringify(normalized))throw writeError || new TypeError('Playback report identity changed.');
        if(confirmed)region=validInvocationRegion(confirmed.invocation_region);
        unconfirmedRoutes.delete(id);
        memory.set(id, normalized); retainRoute(id, region);
      }).finally(() => writes.delete(work));
      writes.add(work); return work;
    },
    async pending(scope, authority) {
      return (await pending(scope)).filter(value => value.owner.sessionId === authority.sessionId && value.owner.callEpoch === authority.callEpoch &&
        value.owner.authorityGeneration === authority.authorityGeneration && value.owner.expectedMemoryRevision === authority.memoryRevision);
    },
    flush() {
      const scope = getScope(); if (!scope) return Promise.resolve({ delivered: 0 });
      if (flights.has(scope)) return flights.get(scope);
      if ((accountRetries.get(scope)?.due ?? -Infinity) > now()) return Promise.resolve({ delivered: 0 });
      const work = (async () => {
        let delivered = 0;
        const values = await pending(scope), retained = new Set(values.map(identity));
        for (const id of retries.keys()) if (id.startsWith(scope + '|') && !retained.has(id)) retries.delete(id);
        const eligible = values.filter(value => !unconfirmedRoutes.has(identity(value)) && !routeConflicts.has(identity(value)) && (retries.get(identity(value))?.due ?? -Infinity) <= now()).slice(0, maxRequests);
        let failures = 0;
        for (const value of eligible) {
          if (getScope() !== scope) break;
          try {
            if (!attemptedRoutes.has(identity(value))) attemptedRoutes.set(identity(value), routes.get(identity(value)));
            const ack = await send(value, scope, routes.get(identity(value)));
            if (getScope() !== scope) break;
            if (!acknowledged(ack, value)) {
              defer(retries, identity(value));
              if (++failures >= 2) break;
              continue;
            }
            let removed = true;
            try { await store().remove(scope, value.receiptId); } catch { removed = false; }
            memory.delete(identity(value)); accountRetries.delete(scope); delivered++;
            if (removed) { retries.delete(identity(value)); routes.delete(identity(value)); attemptedRoutes.delete(identity(value)); unconfirmedRoutes.delete(identity(value)); routeConflicts.delete(identity(value)); }
            else defer(retries, identity(value)); // A retained disk duplicate is safe, but never a 5-second retry loop.
          } catch (error) {
            if (getScope() !== scope) break;
            defer(retries, identity(value));
            // A transport/auth outage affects the account; a source-specific
            // rejection must not starve later immutable completion reports.
            const status = error?.status;
            if (!Number.isInteger(status) || status === 401 || status === 429 || status >= 500 ||
              ['UNAUTHENTICATED', 'ACCOUNT_NOT_ALLOWED', 'PGRST301', 'PGRST302', 'PGRST303'].includes(error?.code)) {
              defer(accountRetries, scope); break;
            }
            if (++failures >= 2) break;
          }
        }
        return { delivered };
      })().finally(() => flights.delete(scope));
      flights.set(scope, work); return work;
    },
  };
}

export function createAuthoredDialogue({ scope, sessionId, companionId, callEpoch, edge, streamed = false, player, playbackDelivery,
  isCurrent = () => true, savedInputs, onTranscript = () => {}, onLifecycle = () => {}, onState = () => {}, onFailure = () => {},
  initialSpeed = .85, onSpeed = () => {}, subtle = globalThis.crypto?.subtle, now = () => performance.now(), onDiagnostic = () => {} } = {}) {
  if (typeof scope !== 'string' || !UUID.test(sessionId) || !['alex', 'mia', 'juno'].includes(companionId) || !integer(callEpoch) ||
    typeof edge !== 'function' || typeof savedInputs !== 'function' || !player?.prepare || !validSpeed(initialSpeed)) throw new TypeError('Invalid authored dialogue options.');
  let authority = null, current = null, disposed = false, epoch = 0, playbackEpoch = 0, desiredSpeed = initialSpeed, appliedSpeed = initialSpeed;
  const records = new Map();
  const live = () => { try { return !disposed && isCurrent(); } catch { return false; } };
  const active = record => live() && current === record && record.epoch === epoch && !record.terminal && !record.cancelling;
  const emit = (record, kind, extra = {}) => { if (live()) onLifecycle({ kind, turnNonce: record.turnNonce, ...extra }); };
  const speedState = () => ({ applied: appliedSpeed, desired: desiredSpeed, pending: desiredSpeed !== appliedSpeed });
  const publish = () => { if (live()) onState({ pending: Boolean(current && !current.lifecycleDone && !current.terminal), player: player.state, speed: speedState() }); };
  function playbackSnapshot(record, cursor) {
    try {
      const state = player.state;
      const owned = same(state?.owner, record.owner);
      return { cursor: cursor || (owned ? state.cursor : null), contextState: owned ? state.contextState : null,
        rate: cursor?.phaseDenominator ?? (owned ? state.sampleRate : null) };
    } catch { return {}; }
  }
  function endTrace(record, outcome, reason, cursor) {
    const sample = playbackSnapshot(record, cursor);
    const metrics = {};
    if (integer(record.generation)) metrics.generation = record.generation;
    if (record.sourceRate) metrics.source_sample_rate = record.sourceRate;
    if (integer(sample.rate) && sample.rate >= 8_000 && sample.rate <= 192_000) {
      metrics.context_sample_rate = sample.rate;
      if (integer(sample.cursor?.sourceFrame) && sample.cursor.sourceFrame <= 8_388_608 &&
          integer(sample.cursor.renderedContextFrames) && sample.cursor.renderedContextFrames <= 100_000_000) {
        metrics.source_frame = sample.cursor.sourceFrame;
        metrics.rendered_frames = sample.cursor.renderedContextFrames;
      }
    }
    record.trace.end(outcome, reason, metrics);
  }
  function owns(owner) { return ownerValid(owner) && active(current) && same(current.owner, owner) && authority?.authorityGeneration === owner.authorityGeneration && authority?.memoryRevision === owner.expectedMemoryRevision; }
  function stopLocal(record, reason) {
    if (!record || record.terminal) return;
    record.cancelling = true; record.controller.abort();
    if (record.owner) player.cancel(record.owner, reason); else player.invalidate(reason);
  }
  function failure(record, error, reason = 'response_failed', cursor) {
    if (!active(record) || record.cancelling) return;
    stopLocal(record, 'authority_revoked'); record.terminal = true;
    endTrace(record, 'failed', reason, cursor); record.trace.report();
    const code=safeFailureCode(error?.code,'AUTHORED_DIALOGUE_FAILED');
    emit(record, 'failed', {code}); publish(); onFailure({ code, recoveryNeeded: true });
  }
  async function initialize(omitLearningContext = false, options = {}, reset = false) {
    const requestEpoch = ++epoch;
    const result = await edge('dialogue-context', { protocol, sessionId, callEpoch, omitLearningContext, ...(reset ? {reset:true} : {}) }, options);
    if (!live() || requestEpoch !== epoch) return false;
    if (result?.protocol !== protocol || result.callEpoch !== callEpoch || result.companionId !== companionId || !integer(result.authorityGeneration) || !integer(result.generation) || !revision(result.memoryRevision) || !['included', 'omitted'].includes(result.memoryMode) ||
      omitLearningContext && (result.memoryMode !== 'omitted' || result.memoryRevision !== null)) throw Object.assign(Error('Dialogue authority was not confirmed.'), { code: 'DIALOGUE_AUTHORITY_UNCONFIRMED' });
    authority = { ...result, sessionId, callEpoch }; publish(); return true;
  }
  function create(request) {
    if (!live() || !authority || !UUID.test(request?.turnNonce) || !['startup', 'reply', 'hint'].includes(request.purpose) || records.has(request.turnNonce) || current && !current.lifecycleDone && !current.terminal) throw Error('Dialogue output is unavailable.');
    const record = { turnNonce: request.turnNonce, trace: authoredTrace(request, now, onDiagnostic), epoch: ++epoch, authority: { ...authority }, controller: new AbortController(),
      playbackEpoch: ++playbackEpoch, owner: null, generation: null, candidates: new Map(), candidateEpochs: new Map(), cancelling: false, terminal: false, lifecycleDone: false, playedThrough: false, speed: desiredSpeed };
    current = record; records.set(record.turnNonce, record); publish();
    record.flight = (async () => {
      try {
        const source = await savedInputs(request);
        if (!active(record)) return;
        if (!ids(source?.currentUserEventIds) || !ids(source.acceptedHistoryEventIds) || !ids(source.qualifiedUserEventIds) || request.purpose === 'reply' && !source.currentUserEventIds.length) throw Error('Saved caller input was not confirmed.');
        record.qualifiedUserEventIds = [...source.qualifiedUserEventIds];
        const pendingPlaybackReports = await playbackDelivery?.pending(scope, record.authority) || [];
        if (!active(record)) return;
        const body = { protocol, sessionId, callEpoch, authorityGeneration: record.authority.authorityGeneration, turnNonce: record.turnNonce,
          expectedGeneration: record.authority.generation, playbackEpoch: record.playbackEpoch, purpose: request.purpose,
          currentUserEventIds: source.currentUserEventIds, acceptedHistoryEventIds: source.acceptedHistoryEventIds,
          expectedMemoryRevision: record.authority.memoryRevision, omitLearningContext: record.authority.memoryMode === 'omitted', speechSpeed: record.speed,
          ...(request.purpose === 'hint' ? { hint: 'next_sentence' } : {}), ...(pendingPlaybackReports.length ? { pendingPlaybackReports } : {}) };
        const acceptText = async result => {
          if (!active(record)) throw new DOMException('Dialogue output was stopped.', 'AbortError');
          const owner = result?.owner, raw = result?.assistantEvent;
          if (result?.protocol !== protocol || !ownerValid(owner) || owner.scope !== scope || owner.sessionId !== sessionId || owner.companionId !== companionId || owner.callEpoch !== callEpoch ||
            owner.turnNonce !== record.turnNonce || owner.authorityGeneration !== record.authority.authorityGeneration || owner.expectedMemoryRevision !== record.authority.memoryRevision || owner.playbackEpoch !== record.playbackEpoch ||
            !integer(result.generation) || result.generation <= record.authority.generation || typeof result.text !== 'string' || !result.text.trim() || result.text.length > 20000 || !SHA.test(result.textSha256) ||
            !raw || raw.id !== owner.assistantEventId || raw.session_id !== sessionId || raw.speaker !== 'assistant' || raw.text !== result.text || raw.storage !== 'server' || typeof raw.event_key !== 'string' || !Number.isFinite(Date.parse(raw.occurred_at))) throw Error('Dialogue text owner was not confirmed.');
          if (await authoredTextSha256(result.text, subtle) !== result.textSha256) throw Error('Dialogue text digest mismatch.');
          if (!active(record)) throw new DOMException('Dialogue output was stopped.', 'AbortError');
          record.owner = Object.freeze({ ...owner }); record.generation = result.generation; record.textSha256 = result.textSha256;
          record.trace.mark('text_ready_ms');
          authority.generation = result.generation;
          onTranscript({ ...raw }, record.owner); emit(record, 'text_ready', { turnId: owner.turnId, itemId: raw.id });
        };
        let audio, timings;
        record.trace.mark('request_ms');
        if (streamed) {
          const result = await edge('dialogue-response', body, { signal: record.controller.signal, timeoutMs: 110000,
            readResponse: (response, signal) => readAuthoredResponse(response, { onText: acceptText, signal: signal || record.controller.signal }) });
          ({ audio, timings } = result);
        } else {
          await acceptText(await edge('dialogue-turn', body, { signal: record.controller.signal }));
          if (!active(record)) return;
          audio = await edge('dialogue-synthesis', { protocol, owner: record.owner, generation: record.generation }, { signal: record.controller.signal });
        }
        if (!active(record)) return;
        if (typeof audio?.pcmBase64 !== 'string' || audio.pcmBase64.length > 22369628 || !same(audio.manifest?.owner, record.owner) || audio.manifest.synthesisSpeed !== record.speed) throw Error('Dialogue audio owner was not confirmed.');
        record.trace.audio(timings);
        const binary = atob(audio.pcmBase64), bytes = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        if (!await player.prepare(record.owner, record.textSha256, audio.manifest, bytes.buffer, record.controller.signal) || !active(record)) { if (active(record)) failure(record, Error('Verified dialogue audio was rejected.'), 'invalid_audio'); return; }
        record.sourceRate = audio.manifest.sampleRate === 24000 ? 24000 : undefined;
        for (const decision of record.candidates.values()) player.pauseCandidate(record.owner, decision.candidateId, decision.decisionEpoch);
        if (!active(record)) return;
        appliedSpeed = record.speed; onSpeed(speedState()); player.play(record.owner); publish();
      } catch (error) { failure(record, error); }
    })();
  }
  async function cancel(request) {
    const record = current;
    if (!record || record.turnNonce !== request?.turnNonce || record.terminal || record.lifecycleDone) return false;
    const reason = request.reason || 'explicit_stop';
    if (reason === 'accepted_turn') record.trace.transition('candidate_decision', { decision: reason, decisionEpoch: request.decisionEpoch,
      sourceFrame: playbackSnapshot(record).cursor?.sourceFrame });
    stopLocal(record, request.reason === 'accepted_turn' ? 'accepted_new_turn' : 'explicit_stop');
    endTrace(record, 'cancelled_locally', reason);
    try {
      const result = await edge('dialogue-cancel', { protocol, sessionId, callEpoch, authorityGeneration: record.authority.authorityGeneration,
        turnNonce: record.turnNonce, ...(record.generation === null ? {} : { generation: record.generation }), reason: request.reason || 'explicit_stop' });
      if (!live() || current !== record || record.epoch !== epoch) return false;
      if (result?.protocol !== protocol || result.cancelled !== true || result.sessionId !== sessionId || result.callEpoch !== callEpoch || result.authorityGeneration !== record.authority.authorityGeneration || result.turnNonce !== record.turnNonce || !['cancelled', 'already_cancelled', 'stale'].includes(result.status)) throw Error('Dialogue cancellation was not confirmed.');
      record.trace.report(result.status);
      if (integer(result.generation) && authority?.authorityGeneration === record.authority.authorityGeneration) authority.generation = Math.max(authority.generation, result.generation);
      record.terminal = true; emit(record, 'terminal'); publish(); return true;
    } catch (error) { if (live() && current === record) { record.trace.report();const code=safeFailureCode(error?.code,'DIALOGUE_CANCEL_UNCONFIRMED');emit(record, 'failed', {code});onFailure({code,recoveryNeeded:true}); } return false; }
  }
  return {
    kind: protocol, create, cancel, owns,
    get authority() { return authority && { ...authority }; },
    get state() { return { pending: Boolean(current && !current.lifecycleDone && !current.terminal), player: player.state }; },
    get speed() { return speedState(); },
    initialize,
    async recover(options = {}) {
      this.invalidate('authority_revoked'); current = null;
      return initialize(true, options, true);
    },
    pauseCandidate(decision) {
      const record = current; if (!active(record) || record.turnNonce !== decision.turnNonce || record.lifecycleDone || typeof decision.candidateId !== 'string' || !decision.candidateId || !integer(decision.decisionEpoch) || (record.candidateEpochs.get(decision.candidateId) ?? -1) >= decision.decisionEpoch) return false;
      record.candidateEpochs.set(decision.candidateId, decision.decisionEpoch);
      record.candidates.set(decision.candidateId, { candidateId: decision.candidateId, decisionEpoch: decision.decisionEpoch, kind: 'pending' });
      record.trace.transition('pause_requested', { decisionEpoch: decision.decisionEpoch, sourceFrame: playbackSnapshot(record).cursor?.sourceFrame });
      if (record.owner) player.pauseCandidate(record.owner, decision.candidateId, decision.decisionEpoch); publish(); return true;
    },
    resolveCandidate(decision) {
      const record = current, candidate = record?.candidates.get(decision.candidateId);
      if (!active(record) || record.turnNonce !== decision.turnNonce || candidate?.decisionEpoch !== decision.decisionEpoch) return false;
      candidate.kind = decision.kind;
      record.trace.transition('candidate_decision', { decisionEpoch: decision.decisionEpoch, decision: decision.kind, sourceFrame: playbackSnapshot(record).cursor?.sourceFrame });
      if (record.owner) player.resolveCandidate(record.owner, decision);
      if (['rejected_noise', 'rejected_echo', 'unconfirmed_input'].includes(decision.kind)) record.candidates.delete(decision.candidateId);
      publish(); return true;
    },
    resume(request) {
      const record = current;
      if (!active(record) || record.turnNonce !== request.turnNonce || !record.owner || record.candidates.size) return false;
      return player.resumeFromGesture(record.owner);
    },
    requestSpeed(value) { if (!live() || !validSpeed(value)) return false; desiredSpeed = value; onSpeed(speedState()); publish(); return true; },
    playerEvent(event) {
      const record = records.get(event?.owner?.turnNonce);
      if (!record || !same(event?.owner, record.owner) || !live() || record.terminal || record.cancelling ||
        authority?.authorityGeneration !== record.owner.authorityGeneration || authority?.memoryRevision !== record.owner.expectedMemoryRevision ||
        current !== record && event.kind !== 'played_through') return;
      if (['pause_applied', 'resume_applied', 'context_interrupted', 'blocked'].includes(event.kind)) {
        const sample = playbackSnapshot(record, event.cursor);
        record.trace.transition(event.kind === 'blocked' ? 'context_blocked' : event.kind, { decisionEpoch: event.decisionEpoch,
          sourceFrame: sample.cursor?.sourceFrame, contextState: sample.contextState });
      }
      if (event.kind === 'started') { record.trace.mark('first_audio_ms'); emit(record, 'started'); }
      else if (event.kind === 'resume_applied') emit(record, 'resumed');
      else if (['blocked', 'context_interrupted', 'continuity_uncertain'].includes(event.kind)) emit(record, event.kind === 'blocked' ? 'blocked' : 'uncertain');
      else if (event.kind === 'played_through' && event.evidence === 'client_reported_playback_completed' && !record.playedThrough) {
        const value = { protocol, owner: record.owner, generation: record.generation, receiptId: record.owner.assistantEventId, qualifiedUserEventIds: record.qualifiedUserEventIds };
        void playbackDelivery?.queue(value)?.catch?.(() => {}); record.lifecycleDone = true; record.playedThrough = true;
        endTrace(record, 'played_through', undefined, event.cursor); record.trace.report();
        emit(record, 'played_through'); void playbackDelivery?.flush();
      } else if (event.kind === 'estimated_drain' && !record.lifecycleDone) {
        record.lifecycleDone = true; endTrace(record, 'estimated_drain', undefined, event.cursor); record.trace.report(); emit(record, 'estimated_drain');
      }
      else if (event.kind === 'terminal') { failure(record, Object.assign(Error('Dialogue playback stopped.'), { code: 'DIALOGUE_PLAYBACK_STOPPED' }), event.reason || 'response_failed', event.cursor); }
      publish();
    },
    invalidate(reason = 'scope_changed') {
      const record = current; stopLocal(record, reason); player.invalidate(reason);
      if (record) { endTrace(record, 'invalidated', reason); record.trace.report(); }
      for (const value of records.values()) value.terminal = true;
      records.clear(); authority = null; ++epoch; publish();
    },
    dispose() { this.invalidate('call_end'); disposed = true; player.dispose(); },
  };
}
