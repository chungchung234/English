import assert from 'node:assert/strict';
import test from 'node:test';
import { selectVoiceTransport, authoredInvocationPath, validInvocationRegion } from '../web/conversation-mode.js';

const descriptor = () => ({
  transport: 'authored_dialogue_v1', streamed: true,
  policy_version: '2026-11-22-juno-authored-v1', author_model: 'gpt-6.1-sol',
  author_reasoning: 'low', synthesis_model: 'gpt-realtime-2.1-mini',
});
const direct = () => ({ manual_turns_v1: true, realtime_streaming_v1: true,
  authored_dialogue_v1: false, authored_dialogue_stream_v1: false });

test('Juno scoped authored transport wins over global realtime and retains its stream metadata', () => {
  const selected = selectVoiceTransport({ ...direct(), companion_voice: { juno: descriptor() } }, 'juno');
  assert.deepEqual(selected, { companionId: 'juno', ...descriptor(), manualTurns: true });
});

test('Alex and Mia keep global realtime even if other companion descriptors advertise authored', () => {
  const capabilities = { ...direct(), companion_voice: { juno: descriptor(), alex: descriptor(), mia: descriptor() } };
  for (const companion of ['alex', 'mia']) {
    assert.deepEqual(selectVoiceTransport(capabilities, companion), {
      companionId: companion, transport: 'realtime_webrtc_v1', streamed: false, manualTurns: true,
    });
  }
});

test('old servers retain global authored fallback and explicit realtime priority', () => {
  const legacy = { manual_turns_v1: false, authored_dialogue_v1: true, authored_dialogue_stream_v1: true };
  for (const companion of ['alex', 'mia', 'juno']) {
    assert.deepEqual(selectVoiceTransport(legacy, companion), {
      companionId: companion, transport: 'authored_dialogue_v1', streamed: true, manualTurns: true,
    });
    assert.equal(selectVoiceTransport({ ...legacy, realtime_streaming_v1: true }, companion).transport, 'realtime_webrtc_v1');
  }
  assert.deepEqual(selectVoiceTransport(undefined, 'juno'), {
    companionId: 'juno', transport: 'realtime_webrtc_v1', streamed: false, manualTurns: false,
  });
});

test('missing or invalid scoped descriptor preserves the global choice', () => {
  const invalid = [null, [], {}, { ...descriptor(), transport: 'unknown' }, { ...descriptor(), streamed: 'true' },
    ...['policy_version', 'author_model', 'author_reasoning', 'synthesis_model'].flatMap(key => [
      { ...descriptor(), [key]: undefined }, { ...descriptor(), [key]: '  ' }, { ...descriptor(), [key]: 1 },
    ])];
  for (const juno of invalid) {
    assert.equal(selectVoiceTransport({ ...direct(), companion_voice: { juno } }, 'juno').transport, 'realtime_webrtc_v1');
    assert.equal(selectVoiceTransport({ authored_dialogue_v1: true, companion_voice: { juno } }, 'juno').transport, 'authored_dialogue_v1');
  }
  assert.equal(selectVoiceTransport({ ...direct(), companion_voice: Object.create({ juno: descriptor() }) }, 'juno').transport, 'realtime_webrtc_v1');
});

test('in-flight selection is an immutable copy when cards or config change', () => {
  const capabilities = { ...direct(), companion_voice: { juno: descriptor() } };
  let companion = 'juno';
  const attempt = { voiceTransport: selectVoiceTransport(capabilities, companion) };
  companion = 'mia';
  capabilities.companion_voice.juno.streamed = false;
  capabilities.companion_voice.juno.policy_version = 'later-policy';
  assert(Object.isFrozen(attempt.voiceTransport));
  assert.deepEqual(attempt.voiceTransport, { companionId: 'juno', ...descriptor(), manualTurns: true });
  assert.equal(selectVoiceTransport(capabilities, companion).transport, 'realtime_webrtc_v1');
});

test('a valid nonstreamed authored descriptor cannot inherit a global stream flag', () => {
  const selected = selectVoiceTransport({ ...direct(), authored_dialogue_stream_v1: true,
    companion_voice: { juno: { ...descriptor(), streamed: false } } }, 'juno');
  assert.equal(selected.transport, 'authored_dialogue_v1');
  assert.equal(selected.streamed, false);
});

test('only published region identifiers are snapshotted; invalid optional metadata never downgrades Juno', () => {
  const supported = ['ap-northeast-1', 'ap-northeast-2', 'ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'ca-central-1',
    'us-east-1', 'us-west-1', 'us-west-2', 'eu-central-1', 'eu-central-2', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'sa-east-1'];
  for (const invocation_region of supported) {
    assert.equal(validInvocationRegion(invocation_region), invocation_region);
    const capabilities = { ...direct(), companion_voice: { juno: { ...descriptor(), invocation_region } } };
    const selected = selectVoiceTransport(capabilities, 'juno');
    capabilities.companion_voice.juno.invocation_region = 'us-west-2';
    assert.equal(selected.invocation_region, invocation_region);
    assert.equal(selectVoiceTransport(capabilities, 'mia').invocation_region, undefined);
  }
  for (const invocation_region of [undefined, null, '', 'any', 'us-east-2', 'AP-NORTHEAST-1', ' ap-northeast-1', 'ap-northeast-1&extra=1', { region: 'ap-northeast-1' }]) {
    assert.equal(validInvocationRegion(invocation_region), undefined);
    assert.deepEqual(selectVoiceTransport({ ...direct(), companion_voice: { juno: { ...descriptor(), invocation_region } } }, 'juno'),
      { companionId: 'juno', ...descriptor(), manualTurns: true });
  }
});

test('regional query preserves endpoint and existing parameters without accepting arbitrary routes or options', () => {
  const selected = selectVoiceTransport({ ...direct(), companion_voice: { juno: { ...descriptor(), invocation_region: 'ap-northeast-1' } } }, 'juno');
  for (const endpoint of ['context', 'voice', 'turn', 'synthesis', 'response', 'cancel', 'playback']) {
    const path = '/functions/v1/coach/dialogue-' + endpoint;
    const result = authoredInvocationPath(path + '?keep=a%20b&same=1&same=2&forceFunctionRegion=us-west-2#fragment', selected);
    const url = new URL(result, 'https://service.example');
    assert.equal(url.origin, 'https://service.example'); assert.equal(url.pathname, path);
    assert.equal(url.searchParams.get('keep'), 'a b'); assert.deepEqual(url.searchParams.getAll('same'), ['1', '2']);
    assert.deepEqual(url.searchParams.getAll('forceFunctionRegion'), ['ap-northeast-1']); assert.equal(url.hash, '#fragment');
  }
  for (const path of ['/functions/v1/coach/voice', '/functions/v1/coach/config', '/rest/v1/sessions',
    'https://other.example/functions/v1/coach/dialogue-response', '//other.example/functions/v1/coach/dialogue-response',
    '/functions/v1/coach/dialogue-response/../voice', '/functions/v1/coach/dialogue-unknown']) assert.equal(authoredInvocationPath(path, selected), path);
  const path = '/functions/v1/coach/dialogue-response?keep=1';
  for (const transport of [undefined, { ...selected, companionId: 'mia' }, { ...selected, companionId: 'alex' },
    { ...selected, transport: 'realtime_webrtc_v1' }, { ...selected, invocation_region: 'ap-northeast-1&secret=x' }]) {
    assert.equal(authoredInvocationPath(path, transport), path);
  }
  assert.equal(selectVoiceTransport({ authored_dialogue_v1: true, invocation_region: 'ap-northeast-1' }, 'juno').invocation_region, undefined);
});
