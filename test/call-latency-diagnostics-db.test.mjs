import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { createCallDiagnostics } from '../src/call-diagnostics.mjs';

const user = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
test('latency diagnostics preserve approval, ownership, immutable ACK and strict numeric-only storage', async t => {
  const db = new PGlite({ extensions: { pgcrypto } }); t.after(() => db.close());
  await db.exec(`create role anon nologin;create role authenticated nologin;create role service_role nologin bypassrls;
    create schema auth;create schema extensions;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth,public to anon,authenticated,service_role;grant execute on function auth.uid() to public;`);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(name, directory), 'utf8'));
  await db.query("insert into auth.users(id,email,email_confirmed_at) values($1,'latency@example.com',now()),($2,'other@example.com',now())", [user, other]);
  await db.exec("insert into loop_private.approved_emails values('latency@example.com'),('other@example.com')");
  const as = async (id, action) => { await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id]); try { return await action(); } finally { await db.exec('reset role'); } };
  const session = (await as(user, () => db.query("insert into public.sessions(scenario,companion_id) values('Latency fixture','alex') returning id"))).rows[0].id;
  const context = { turn_key: randomUUID(), purpose: 'reply', start_basis: 'speech_stop_received', measurement: 'provider_output_started',
    request_ms: 140, transcription_ms: 100, provider_output_ms: 600 };
  const event = (latency_context = context, extra = {}) => ({ event_id: randomUUID(), session_id: session, occurred_at: new Date().toISOString(),
    client_build: 'git:1234567', kind: 'turn_latency', code: 'REALTIME_PROVIDER_OUTPUT', request_type: 'response.create', elapsed_ms: 1000,
    connection_state: 'connected', data_state: 'open', phase: 'connected', latency_context, ...extra });
  const record = async (rows, owner = user) => (await as(owner, () => db.query('select public.record_call_diagnostics($1::jsonb) result', [JSON.stringify(rows)]))).rows[0].result;
  const first = event();
  assert.deepEqual(await record([first]), { event_ids: [first.event_id], dropped_event_ids: [] });
  assert.deepEqual(await record([first]), { event_ids: [first.event_id], dropped_event_ids: [] });
  assert.deepEqual((await as(user, () => db.query('select latency_context from public.call_diagnostics where event_id=$1', [first.event_id]))).rows[0].latency_context, context);
  assert.deepEqual((await as(other, () => db.query('select event_id from public.call_diagnostics'))).rows, []);
  await assert.rejects(record([first], other), /Session not found/);
  await assert.rejects(record([{ ...first, latency_context: { ...context, provider_output_ms: 601 } }]), /ID reused/);
  for (const [measurement, property] of [['source_saved', 'save_ack_ms'], ['remote_stream_samples', 'first_audio_ms'], ['native_render', 'first_audio_ms']]) {
    const row = event({ ...context, measurement, [property]: 700 });
    assert.deepEqual((await record([row])).event_ids, [row.event_id]);
  }
  for (const value of [null, {}, [], true, 'private speech', { ...context, response_id: 'private provider id' },
    { ...context, transcript: 'private speech' }, { ...context, turn_key: 'private provider id' },
    { ...context, purpose: 'private speech' }, { ...context, start_basis: 'physically_heard' }, { ...context, measurement: 'heard' },
    { ...context, request_ms: -1 }, { ...context, request_ms: 120001 }, { ...context, request_ms: 1.5 }, { ...context, request_ms: '10' },
    { ...context, transcription_ms: null }, { ...context, measurement: 'native_render' }, { ...context, measurement: 'source_saved' },
  ]) await assert.rejects(record([event(value)]), /latency context/);
  const missing = event(); delete missing.latency_context;
  await assert.rejects(record([missing]), /requires context/);
  const good = event();
  await assert.rejects(record([good, event({ ...context, device_id: 'private' })]), /latency context/);
  assert.deepEqual((await db.query('select event_id from public.call_diagnostics where event_id=$1', [good.event_id])).rows, [], 'unsafe whole batch remains atomic');
  await assert.rejects(as(user, () => db.query('update public.call_diagnostics set latency_context=$1 where event_id=$2', [JSON.stringify(context), first.event_id])), /permission denied/);
  const authored = { turn_key: randomUUID(), purpose: 'reply', start_basis: 'output_requested', measurement: 'authored_lifecycle',
    outcome: 'cancelled_locally', reason: 'accepted_turn', cancel_status: 'cancelled', cancel_ack_ms: 5000,
    request_ms: 50, text_ready_ms: 1800, audio_received_ms: 4000, first_audio_ms: 4100, terminal_ms: 4950,
    server_total_ms: 3850, server_author_ms: 1750, server_synthesis_ms: 2100, generation: 4,
    source_frame: 9600, rendered_frames: 19200, source_sample_rate: 24000, context_sample_rate: 48000, transition_count: 10,
    transitions: [
      { kind: 'pause_requested', at_ms: 4200, decision_epoch: 3, source_frame: 2400 },
      { kind: 'pause_applied', at_ms: 4210, decision_epoch: 3, source_frame: 2640, context_state: 'running' },
      { kind: 'candidate_decision', at_ms: 4290, decision_epoch: 3, decision: 'unconfirmed_input', source_frame: 2640 },
      { kind: 'resume_applied', at_ms: 4291, source_frame: 2640, context_state: 'running' },
      { kind: 'context_interrupted', at_ms: 4900, source_frame: 9600, context_state: 'interrupted' },
      { kind: 'candidate_decision', at_ms: 4950, decision_epoch: 4, decision: 'accepted_turn', source_frame: 9600 },
    ] };
  let deliveryError;
  const arrivingTurn = randomUUID();
  const deliveredBatches = [];
  const queue = createCallDiagnostics({ getScope: () => user, send: async (rows, owner) => {
    deliveredBatches.push(rows.length);
    if (deliveredBatches.length === 1) assert(queue.record(event({ ...authored, turn_key: arrivingTurn })));
    try { return await record(rows, owner); } catch (error) { deliveryError = error; throw error; }
  } });
  for (let i = 0; i < 100; i++) assert(queue.record(event({ ...authored, turn_key: randomUUID(), pcm: 'private',
    transitions: authored.transitions.map(transition => ({ ...transition, provider_item_id: 'private' })) }, { code: 'AUTHORED_LIFECYCLE' })));
  const queued = queue.list();
  assert.equal(queued.length, 100, 'equivalent timings from distinct turns are preserved');
  assert(!JSON.stringify(queued).includes('private'));
  queue.list()[0].latency_context.transitions[0].at_ms = -1;
  await queue.flush(); assert.ifError(deliveryError);
  assert(deliveredBatches.length > 5 && deliveredBatches.reduce((sum, size) => sum + size, 0) === queued.length,
    'one flush drains the initial backlog across all byte-limited batches');
  assert.deepEqual(queue.list().map(row => row.latency_context.turn_key), [arrivingTurn]);
  await queue.flush(); assert.ifError(deliveryError); assert.equal(queue.list().length, 0);
  const received = queued[0];
  assert.deepEqual((await as(user, () => db.query('select latency_context from public.call_diagnostics where event_id=$1', [received.event_id]))).rows[0].latency_context, received.latency_context);
  assert.deepEqual((await record([received])).event_ids, [received.event_id]);
  await assert.rejects(record([received], other), /Session not found/);
  await assert.rejects(record([{ ...received, latency_context: { ...received.latency_context, source_frame: 1 } }]), /ID reused/);
  for (const invalid of [{ ...authored, provider_item_id: 'private' }, { ...authored, terminal_ms: 50 },
    { ...authored, cancel_status: 'unconfirmed' }, { ...authored, transitions: [] }, { ...authored, context_sample_rate: 48.1 },
    { ...authored, transitions: [...authored.transitions.slice(0, -1), { ...authored.transitions.at(-1), transcript: 'private' }] },
    { ...authored, transitions: [...authored.transitions.slice(0, -1), { ...authored.transitions.at(-1), at_ms: 50 }] },
  ]) await assert.rejects(record([event(invalid)]), /latency context/);
  await db.exec("delete from loop_private.approved_emails where email='latency@example.com'");
  await assert.rejects(record([event()]), /Account not approved/);
});
