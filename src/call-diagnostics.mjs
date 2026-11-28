const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BUILD = /^(?:git:[0-9a-f]{7,64}|source:[0-9a-f]{12,64}|dev:unversioned)$/;
const CODE = /^[A-Za-z0-9_.:-]{1,80}$/;
const KINDS = new Set(['provider_error', 'request_timeout', 'connection_state', 'context_error', 'transcription_error', 'media_error', 'audio_configuration', 'audio_interruption', 'turn_latency']);
const REQUESTS = new Set(['unknown', 'checkpoint', 'session.update', 'conversation.item.delete', 'response.create', 'response.cancel', 'input_audio_buffer.commit', 'output_audio_buffer.clear']);
const CONNECTIONS = new Set(['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed']);
const DATA_STATES = new Set(['connecting', 'open', 'closing', 'closed']);
const PHASES = new Set(['connecting', 'connected', 'ending', 'ended']);
const AUDIO_ENUMS = {
  requested_mode: new Set(['speakerphone', 'headset', 'unknown']),
  expected_noise: new Set(['far_field', 'near_field', 'provider_default', 'unreported']),
  effective_noise: new Set(['far_field', 'near_field', 'off', 'unreported']),
  capture_echo: new Set(['on', 'off', 'unreported']),
  capture_noise: new Set(['on', 'off', 'unreported']),
  capture_gain: new Set(['on', 'off', 'unreported']),
  vad_type: new Set(['semantic_vad', 'server_vad', 'off', 'unreported']),
  interrupt_response: new Set(['on', 'off', 'unreported']),
  output_state: new Set(['playing', 'generating', 'idle', 'unknown']),
  cancel_origin: new Set(['provider_turn_detected', 'client_hold', 'client_end', 'client_other', 'unattributed']),
};
const LIMIT = 100, BATCH = 20, BATCH_BYTES = 32_768, DEDUP_MS = 10_000;
const RETRY_BASE_MS = 30_000, RETRY_MAX_MS = 300_000, RETRY_LIMIT = 8;
const LATENCY_ENUMS = {
  purpose: new Set(['startup', 'reply', 'hint']),
  start_basis: new Set(['speech_stop_received', 'request_sent']),
  measurement: new Set(['provider_output_started', 'remote_stream_samples', 'native_render', 'source_saved']),
};
const LATENCY_TIMES = new Set(['request_ms', 'transcription_ms', 'save_ack_ms', 'provider_output_ms', 'first_audio_ms']);
const AUTHORED_OUTCOMES = new Set(['played_through', 'estimated_drain', 'cancelled_locally', 'failed', 'invalidated']);
const AUTHORED_REASONS = new Set(['accepted_turn', 'explicit_stop', 'authority_revoked', 'budget_exhausted', 'connection_changed', 'page_hidden', 'scope_changed', 'call_end', 'context_failed', 'invalid_audio', 'response_failed', 'other']);
const CANCEL_STATUSES = new Set(['unconfirmed', 'cancelled', 'already_cancelled', 'stale']);
const TRANSITION_KINDS = new Set(['pause_requested', 'pause_applied', 'resume_applied', 'context_interrupted', 'context_blocked', 'candidate_decision']);
const CANDIDATE_DECISIONS = new Set(['accepted_turn', 'rejected_noise', 'rejected_echo', 'unconfirmed_input', 'uncertain', 'asr_failed', 'dismissed_by_user']);
const AUDIO_CONTEXT_STATES = new Set(['running', 'suspended', 'interrupted', 'closed']);
const AUTHORED_MILESTONES = ['request_ms', 'text_ready_ms', 'audio_received_ms', 'first_audio_ms', 'terminal_ms', 'cancel_ack_ms'];
const AUTHORED_METRICS = {
  server_total_ms: 180_000, server_author_ms: 180_000, server_synthesis_ms: 180_000,
  generation: Number.MAX_SAFE_INTEGER, source_sample_rate: 192_000, context_sample_rate: 192_000,
  source_frame: 8_388_608, rendered_frames: 100_000_000,
};
const boundedInteger = (value, max, min = 0) => Number.isSafeInteger(value) && value >= min && value <= max;
function cleanAuthoredLatency(value) {
  const { turn_key, purpose, start_basis, measurement, outcome, reason, cancel_status, transition_count, transitions } = value;
  if (!LATENCY_ENUMS.purpose.has(purpose) || start_basis !== 'output_requested' || !AUTHORED_OUTCOMES.has(outcome) ||
      !boundedInteger(transition_count, 1_000_000) || !Array.isArray(transitions) || transitions.length !== Math.min(6, transition_count)) return null;
  const result = { turn_key, purpose, start_basis, measurement, outcome };
  const completed = outcome === 'played_through' || outcome === 'estimated_drain';
  const cancelled = outcome === 'cancelled_locally';
  if (completed ? Object.hasOwn(value, 'reason') : !AUTHORED_REASONS.has(reason)) return null;
  if (cancelled ? !CANCEL_STATUSES.has(cancel_status) : Object.hasOwn(value, 'cancel_status')) return null;
  if (!completed) result.reason = reason;
  if (cancelled) result.cancel_status = cancel_status;
  let previous = 0;
  for (const field of AUTHORED_MILESTONES) if (Object.hasOwn(value, field)) {
    if (!boundedInteger(value[field], 7_200_000, previous)) return null;
    result[field] = previous = value[field];
  }
  if (!Object.hasOwn(result, 'terminal_ms') || Object.hasOwn(result, 'cancel_ack_ms') !== (cancelled && cancel_status !== 'unconfirmed')) return null;
  for (const [field, max] of Object.entries(AUTHORED_METRICS)) if (Object.hasOwn(value, field)) {
    if (!boundedInteger(value[field], max, field.endsWith('_rate') ? 8_000 : 0)) return null;
    result[field] = value[field];
  }
  if (Object.hasOwn(result, 'source_frame') !== Object.hasOwn(result, 'rendered_frames') ||
      Object.hasOwn(result, 'source_frame') && !Object.hasOwn(result, 'context_sample_rate')) return null;
  result.transition_count = transition_count;
  result.transitions = [];
  previous = 0;
  for (const transition of transitions) {
    if (!transition || typeof transition !== 'object' || Array.isArray(transition)) return null;
    const { kind, at_ms, decision_epoch, decision, source_frame } = transition;
    if (!TRANSITION_KINDS.has(kind) || !boundedInteger(at_ms, result.terminal_ms, previous)) return null;
    const entry = { kind, at_ms }; previous = at_ms;
    if (Object.hasOwn(transition, 'decision_epoch')) {
      if (!['pause_requested', 'pause_applied', 'candidate_decision'].includes(kind) || !boundedInteger(decision_epoch, Number.MAX_SAFE_INTEGER)) return null;
      entry.decision_epoch = decision_epoch;
    }
    if (kind === 'candidate_decision') {
      if (!Object.hasOwn(entry, 'decision_epoch') || !CANDIDATE_DECISIONS.has(decision)) return null;
      entry.decision = decision;
    } else if (Object.hasOwn(transition, 'decision')) return null;
    if (Object.hasOwn(transition, 'source_frame')) {
      if (!boundedInteger(source_frame, AUTHORED_METRICS.source_frame)) return null;
      entry.source_frame = source_frame;
    }
    if (Object.hasOwn(transition, 'context_state')) {
      if (!AUDIO_CONTEXT_STATES.has(transition.context_state)) return null;
      entry.context_state = transition.context_state;
    }
    result.transitions.push(entry);
  }
  return result;
}
function cleanLatencyContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.turn_key !== 'string' || !UUID.test(value.turn_key)) return null;
  if (value.measurement === 'authored_lifecycle') return cleanAuthoredLatency(value);
  const result = { turn_key: value.turn_key };
  for (const [key, allowed] of Object.entries(LATENCY_ENUMS)) {
    if (!allowed.has(value[key])) return null;
    result[key] = value[key];
  }
  for (const key of LATENCY_TIMES) if (Object.hasOwn(value, key)) {
    if (!Number.isInteger(value[key]) || value[key] < 0 || value[key] > 120_000) return null;
    result[key] = value[key];
  }
  if (value.measurement === 'provider_output_started' && result.provider_output_ms === undefined ||
      ['remote_stream_samples', 'native_render'].includes(value.measurement) && result.first_audio_ms === undefined ||
      value.measurement === 'source_saved' && result.save_ack_ms === undefined) return null;
  return result;
}

function cleanAudioContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  // Fixed key order makes equivalent settings deduplicate even after reload.
  const result = {};
  for (const [key, allowed] of Object.entries(AUDIO_ENUMS)) {
    if (typeof value[key] === 'string' && allowed.has(value[key])) result[key] = value[key];
  }
  // This is an app-generated opaque UUID, never a provider response identifier.
  if (typeof value.response_key === 'string' && UUID.test(value.response_key)) result.response_key = value.response_key;
  return Object.keys(result).length ? result : null;
}
const contextKey = value => JSON.stringify([value.audio_context || null, value.latency_context || null]);
function copyReceipt(value) {
  const row = { ...value };
  if (value.audio_context) row.audio_context = { ...value.audio_context };
  if (value.latency_context) {
    row.latency_context = { ...value.latency_context };
    if (value.latency_context.transitions) row.latency_context.transitions = value.latency_context.transitions.map(transition => ({ ...transition }));
  }
  return row;
}
function boundedBatch(rows) {
  const batch = [];
  let bytes = 2;
  for (const row of rows.slice(0, BATCH)) {
    const json = JSON.stringify(row);
    // Receipt fields are ASCII. Allow one space after each comma and colon for
    // PostgreSQL's jsonb::text serialization, including the batch separators.
    bytes += json.length + (json.match(/[,:]/g)?.length || 0) + (batch.length ? 2 : 0);
    if (bytes > BATCH_BYTES) break;
    batch.push(copyReceipt(row));
  }
  return batch;
}

// Diagnostics retain codes and connection state only. Provider messages, audio,
// transcripts and credentials never enter either the local queue or the RPC.
function clean(value) {
  if (!value || typeof value.session_id !== 'string' || !UUID.test(value.session_id) || !KINDS.has(value.kind) ||
      !CONNECTIONS.has(value.connection_state) || !DATA_STATES.has(value.data_state) || !PHASES.has(value.phase) ||
      !Number.isInteger(value.elapsed_ms) || value.elapsed_ms < 0 || value.elapsed_ms > 7_200_000) return null;
  const audio_context = cleanAudioContext(value.audio_context);
  const latency_context = cleanLatencyContext(value.latency_context);
  if (['audio_configuration', 'audio_interruption'].includes(value.kind) && !audio_context || value.kind === 'turn_latency' && !latency_context) return null;
  return {
    session_id: value.session_id,
    client_build: typeof value.client_build === 'string' && BUILD.test(value.client_build) ? value.client_build : 'dev:unversioned',
    kind: value.kind,
    code: typeof value.code === 'string' && CODE.test(value.code) ? value.code : 'unknown',
    request_type: REQUESTS.has(value.request_type) ? value.request_type : 'unknown',
    elapsed_ms: value.elapsed_ms,
    connection_state: value.connection_state,
    data_state: value.data_state,
    phase: value.phase,
    ...(audio_context ? { audio_context } : {}),
    ...(latency_context ? { latency_context } : {}),
  };
}
function receipt(value) {
  const data = clean(value);
  if (!data || typeof value.event_id !== 'string' || !UUID.test(value.event_id) || typeof value.occurred_at !== 'string' ||
      !/^\d{4}-\d\d-\d\dT/.test(value.occurred_at) || !Number.isFinite(Date.parse(value.occurred_at))) return null;
  return { event_id: value.event_id, occurred_at: new Date(value.occurred_at).toISOString(), ...data };
}

export function createCallDiagnostics({ getScope, send, storage, now = Date.now, randomUUID = () => crypto.randomUUID() }) {
  // Some browsers throw when merely accessing localStorage. A memory queue can
  // still deliver diagnostics without changing call behavior in that case.
  if (storage === undefined) { try { storage = globalThis.localStorage; } catch { /* best effort */ } }
  const accounts = new Map(), recent = new Map();
  let flight = null;
  const owner = () => { try { const value = getScope(); return typeof value === 'string' && value ? value : null; } catch { return null; } };
  const key = scope => 'loop.call-diagnostics:' + scope;
  const retryKey = scope => 'loop.call-diagnostics-retry:' + scope;
  const state = scope => {
    if (!accounts.has(scope)) {
      let retries = [], gate = 0;
      try {
        const saved = JSON.parse(storage?.getItem(retryKey(scope)) || '{}');
        if (Array.isArray(saved.rows)) retries = saved.rows.slice(-LIMIT).filter(row => UUID.test(row?.id) &&
          Number.isInteger(row.attempts) && row.attempts > 0 && row.attempts <= RETRY_LIMIT &&
          Number.isFinite(row.nextAt) && row.nextAt >= 0 && typeof row.quarantined === 'boolean');
        if (Number.isFinite(saved.gate) && saved.gate >= 0) gate = saved.gate;
      } catch { /* Invalid retry metadata never changes the diagnostic receipt. */ }
      accounts.set(scope, { rows: [], acknowledged: new Set(), retry: new Map(retries.map(row => [row.id, row])), gate });
    }
    return accounts.get(scope);
  };
  function read(scope) {
    const current = state(scope);
    // A tab already open before another tab's failure must not overwrite its
    // stronger retry/quarantine decision when it next flushes the same UUIDs.
    try {
      const saved = JSON.parse(storage?.getItem(retryKey(scope)) || '{}');
      if (Number.isFinite(saved.gate) && saved.gate >= 0) current.gate = Math.max(current.gate, saved.gate);
      for (const row of (Array.isArray(saved.rows) ? saved.rows.slice(-LIMIT) : [])) {
        if (!UUID.test(row?.id) || !Number.isInteger(row.attempts) || row.attempts < 1 || row.attempts > RETRY_LIMIT ||
          !Number.isFinite(row.nextAt) || row.nextAt < 0 || typeof row.quarantined !== 'boolean') continue;
        const prior = current.retry.get(row.id);
        current.retry.set(row.id, prior ? { id: row.id, attempts: Math.max(prior.attempts, row.attempts),
          nextAt: Math.max(prior.nextAt, row.nextAt), quarantined: prior.quarantined || row.quarantined } : row);
      }
    } catch { /* Storage denial preserves the in-memory decision. */ }
    let stored = [];
    try {
      const value = JSON.parse(storage?.getItem(key(scope)) || '[]');
      if (Array.isArray(value)) stored = value.slice(-LIMIT).map(receipt).filter(Boolean);
      const onDisk = new Set(stored.map(row => row.event_id));
      for (const id of current.acknowledged) if (!onDisk.has(id)) current.acknowledged.delete(id);
    } catch { /* Keep the memory queue when storage is unavailable or corrupt. */ }
    const combined = new Map([...stored, ...current.rows].filter(row => !current.acknowledged.has(row.event_id)).map(row => [row.event_id, row]));
    current.rows = [...combined.values()].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)).slice(-LIMIT);
    const present = new Set(current.rows.map(row => row.event_id));
    for (const id of current.retry.keys()) if (!present.has(id)) current.retry.delete(id);
    return current;
  }
  function persistRetry(scope, current) {
    try { storage?.setItem(retryKey(scope), JSON.stringify({ gate: current.gate, rows: [...current.retry.values()] })); }
    catch { /* In-memory backoff still prevents a retry loop when storage is full. */ }
  }
  function defer(scope, ids, error) {
    const current = read(scope), at = Number(now());
    if (!Number.isFinite(at)) return;
    // Immutable malformed diagnostics cannot improve by resending. Keep them
    // locally quarantined, never acknowledge or alter their content. Permission
    // and transport failures get bounded exponential retries, then quarantine.
    const permanent = /^(?:22[0-9A-Z]{3}|42P01|42883)$/.test(String(error?.code || ''));
    let delay = RETRY_BASE_MS;
    for (const id of ids) {
      const previous = current.retry.get(id), attempts = Math.min(RETRY_LIMIT, (previous?.attempts || 0) + 1);
      delay = Math.max(delay, Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1)));
      current.retry.set(id, { id, attempts, nextAt: at + delay, quarantined: permanent || attempts >= RETRY_LIMIT });
    }
    current.gate = at + delay;
    persistRetry(scope, current);
  }
  function persist(scope, current) {
    try {
      if (!storage) return;
      storage.setItem(key(scope), JSON.stringify(current.rows));
      current.acknowledged.clear();
    } catch { /* Retry delivery from memory; diagnostics cannot interrupt a call. */ }
    persistRetry(scope, current);
  }
  function record(value) {
    try {
      const scope = owner(), data = clean(value);
      if (!scope || !data) return false;
      const time = new Date(now()).getTime();
      if (!Number.isFinite(time)) return false;
      const signature = JSON.stringify([scope, data.session_id, data.kind, data.code, data.request_type, data.connection_state, data.phase, contextKey(data)]);
      for (const [id, at] of recent) if (time - at >= DEDUP_MS || time < at) recent.delete(id);
      const current = read(scope), previous = recent.get(signature) ?? current.rows.filter(row =>
        row.session_id === data.session_id && row.kind === data.kind && row.code === data.code &&
        row.request_type === data.request_type && row.connection_state === data.connection_state && row.phase === data.phase && contextKey(row) === contextKey(data)
      ).reduce((latest, row) => Math.max(latest, Date.parse(row.occurred_at)), -Infinity);
      if (time >= previous && time - previous < DEDUP_MS) return false;
      const event_id = randomUUID();
      if (typeof event_id !== 'string' || !UUID.test(event_id)) return false;
      current.rows.push({ event_id, occurred_at: new Date(time).toISOString(), ...data });
      current.rows = current.rows.slice(-LIMIT);
      recent.set(signature, time);
      if (recent.size > LIMIT) recent.delete(recent.keys().next().value);
      persist(scope, current);
      return true;
    } catch { return false; }
  }
  function list() {
    try { const scope = owner(); return scope ? read(scope).rows.map(copyReceipt) : []; } catch { return []; }
  }
  function flush() {
    const scope = owner();
    if (!scope) return Promise.resolve();
    if (flight) return flight;
    const work = (async () => {
      // Cap the work at the eligible IDs present at entry. Each successful
      // iteration retires at least one, even when the byte limit splits a batch.
      let remaining;
      do {
        if (owner() !== scope) return;
        const currentState = read(scope), at = Number(now());
        if (!Number.isFinite(at)) return;
        // A wall-clock correction cannot turn a saved cooldown into a wait of
        // days. This only changes retry metadata, never receipt timestamps.
        if (currentState.gate > at + RETRY_MAX_MS) { currentState.gate = at + RETRY_BASE_MS; persistRetry(scope, currentState); }
        if (at < currentState.gate) return;
        const eligible = currentState.rows.filter(row => {
          if (remaining && !remaining.has(row.event_id)) return false;
          const retry = currentState.retry.get(row.event_id);
          return !retry || !retry.quarantined && (retry.nextAt <= at || retry.nextAt > at + RETRY_MAX_MS);
        });
        remaining ??= new Set(eligible.map(row => row.event_id));
        const batch = boundedBatch(eligible);
        if (!batch.length) return;
        const sent = new Set(batch.map(row => row.event_id));
        let response;
        try { response = await send(batch, scope); } catch (error) { defer(scope, sent, error); return; }
        const ids = [...(Array.isArray(response?.event_ids) ? response.event_ids : []),
          ...(Array.isArray(response?.dropped_event_ids) ? response.dropped_event_ids : [])];
        const acknowledged = ids.filter(id => sent.has(id));
        if (!acknowledged.length) { defer(scope, sent); return; }
        const current = read(scope);
        for (const id of acknowledged) { remaining.delete(id); current.acknowledged.add(id); current.retry.delete(id); }
        current.rows = current.rows.filter(row => !current.acknowledged.has(row.event_id));
        // At most one disk queue can need tombstones when storage stays full.
        while (current.acknowledged.size > LIMIT) current.acknowledged.delete(current.acknowledged.values().next().value);
        persist(scope, current);
      } while (remaining.size);
    })().catch(() => { /* Diagnostics never change the call's save result. */ });
    flight = work;
    work.finally(() => { if (flight === work) flight = null; });
    return work;
  }
  return { record, flush, list };
}
