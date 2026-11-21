import assert from 'node:assert/strict';
import test from 'node:test';
import { selectVoiceTransport } from '../web/conversation-mode.js';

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
