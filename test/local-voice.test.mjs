// Real embedded libfvad classification on authored fixture PCM. These tests do
// not establish acoustic accuracy on users, microphones, noise, or speakerphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createLocalVoiceActivity, createLocalVoiceAnalyzer, normalizedEchoCorrelation } from '../web/local-voice.js';

function wav(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let rate, channels, bits, format, data;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const name = bytes.toString('ascii', offset, offset + 4), size = bytes.readUInt32LE(offset + 4);
    if (name === 'fmt ') { format = bytes.readUInt16LE(offset + 8); channels = bytes.readUInt16LE(offset + 10); rate = bytes.readUInt32LE(offset + 12); bits = bytes.readUInt16LE(offset + 22); }
    if (name === 'data') data = bytes.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + size % 2;
  }
  assert.equal(format, 1); assert.equal(channels, 1); assert.equal(bits, 16); assert(data);
  return { rate, samples: Float32Array.from({ length: data.length / 2 }, (_, index) => data.readInt16LE(index * 2) / 32768) };
}
const fixture = wav(await readFile(new URL('./fixtures/live-smoke-utterance.wav', import.meta.url)));
function resample(input, from, to) {
  return Float32Array.from({ length: Math.floor(input.length / from * to) }, (_, index) => {
    const point = index * from / to, left = Math.floor(point), fraction = point - left;
    return input[left] + ((input[left + 1] || 0) - input[left]) * fraction;
  });
}
function feed(analyzer, mic, rate, reference = null, chunk = 1024, start = 0) {
  for (let index = 0; index < mic.length; index += chunk) {
    const end = Math.min(index + chunk, mic.length);
    analyzer.push(mic.subarray(index, end), reference?.subarray(index, end), rate, start + end / rate * 1000);
  }
}
function delayed(reference, rate, ms, gain) {
  return Float32Array.from(reference, (_, index) => {
    const point = index - rate * ms / 1000;
    if (point < 0) return 0;
    const left = Math.floor(point), fraction = point - left;
    return gain * (reference[left] * (1 - fraction) + (reference[left + 1] ?? 0) * fraction);
  });
}
function white(length, amplitude = .1, seed = 123) {
  return Float32Array.from({ length }, () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 2 ** 32 * 2 - 1) * amplitude; });
}

test('real WASM accepts speech at 44.1k/48k across block boundaries and publishes bounded monotonic observations', async () => {
  for (const rate of [44100, 48000]) {
    const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
    try {
      const speech = resample(fixture.samples, fixture.rate, rate);
      feed(analyzer, speech, rate, null, 1024);
      assert(observations.length > 5, 'sustained authored speech should supply repeated local evidence');
      assert(observations[0] >= 100 && observations[0] < 1000, 'classification requires the short multi-frame window');
      for (let index = 1; index < observations.length; index++) assert(observations[index] - observations[index - 1] >= 99.99, 'callbacks must not exceed ten per second');
      assert(analyzer.recentVoice(observations.at(-1) - 1));
      const end = speech.length / rate * 1000;
      assert.equal(analyzer.recentVoice(end + 1), false, 'evidence cannot come from a future audio frame');
      feed(analyzer, new Float32Array(rate / 2), rate, null, 1024, end);
      assert.equal(analyzer.recentVoice(end + 350), false, 'silence cannot keep extending voice recency');
    } finally { analyzer.dispose(); }
    assert.equal(analyzer.recentVoice(0), false);
  }
});

test('quiet speech remains eligible; amplitude alone is not the positive decision', async () => {
  const rate = 48000, speech = Float32Array.from(resample(fixture.samples, fixture.rate, rate), value => value * .08);
  const rms = Math.sqrt(speech.reduce((total, value) => total + value * value, 0) / speech.length);
  assert(rms < .015, 'this fixture must exercise speech below a simple loud-input threshold');
  const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
  try { feed(analyzer, speech, rate, null, 997); assert(observations.length > 5); }
  finally { analyzer.dispose(); }
});

test('real classifier plus persistence and noise rejection ignores silence, a single impulse and stationary white noise', async () => {
  for (const rate of [44100, 48000]) for (const kind of ['silence', 'impulse', 'white']) {
    const input = kind === 'white' ? white(rate * 2) : new Float32Array(rate * 2);
    if (kind === 'impulse') input[Math.round(rate * .08)] = 1;
    const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
    try { feed(analyzer, input, rate); assert.deepEqual(observations, [], `${kind} at ${rate} must not create local voice evidence`); }
    finally { analyzer.dispose(); }
  }
});

test('only speaker echo at off-grid and fractional delays is excluded across capture rates', async () => {
  for (const [rate, cases] of [
    [8000, [[80.125, .3]]],
    [44100, [[79, .25], [80.25, -.25], [80.5, .1], [80.75, .25]]],
    [48000, [[79, .25], [80.125, .25], [80.25, -.25], [81, .5], [299.875, -.09], [300, .25]]],
    [96000, [[80.125, .3]]],
  ]) {
    const reference = resample(fixture.samples, fixture.rate, rate);
    for (const [lag, gain] of cases) {
      const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
      try {
        feed(analyzer, delayed(reference, rate, lag, gain), rate, reference, 997);
        assert.deepEqual(observations, [], `echo at ${rate} Hz / ${lag} ms / ${gain} gain`);
      } finally { analyzer.dispose(); }
    }
  }
});

test('two strong delayed copies of playback do not qualify as caller speech', async () => {
  for (const [rate, gains] of [[44100, [-.15, .15]], [48000, [.10, .15]]]) {
    const reference = resample(fixture.samples, fixture.rate, rate), direct = delayed(reference, rate, 79, .25);
    for (const gain of gains) {
      const reflection = delayed(reference, rate, 90, gain);
      const mic = Float32Array.from(direct, (value, index) => value + reflection[index]);
      const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
      try {
        feed(analyzer, mic, rate, reference);
        assert.deepEqual(observations, [], `pure echo at ${rate} Hz with ${gain} reflection gain`);
      } finally { analyzer.dispose(); }
    }
  }
});

test('quiet independent speech and double-talk remain eligible during direct and reflected playback', async () => {
  const rate = 48000, reference = resample(fixture.samples, fixture.rate, rate), echo = delayed(reference, rate, 80.125, .25);
  const reflection = delayed(reference, rate, 90, .15);
  // Use different words of the same synthetic voice to overlap the two signals.
  const speech = Float32Array.from(reference, (_, index) => (reference[index + Math.round(rate * 1.4)] ?? 0) * .08);
  const mixture = Float32Array.from(echo, (value, index) => value + speech[index]);
  const reflectedMixture = Float32Array.from(mixture, (value, index) => value + reflection[index]);
  for (const mic of [speech, mixture, reflectedMixture]) {
    const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
    try {
      feed(analyzer, mic, rate, reference);
      const overlaps = observations.filter(time => {
        const end = Math.floor(rate * time / 1000);
        return echo.subarray(end - rate * .06, end).some(value => Math.abs(value) > .025);
      });
      assert(overlaps.length > 2, 'voice observations must include overlap with active playback');
    }
    finally { analyzer.dispose(); }
  }
});

test('reference history covers trailing echo during silence and clears on a stream change', async () => {
  const rate = 48000, delay = 300, reference = resample(fixture.samples, fixture.rate, rate).slice(0, 2 * rate);
  const paddedReference = new Float32Array(reference.length + rate * delay / 1000);
  paddedReference.set(reference);
  const echo = delayed(paddedReference, rate, delay, .25);
  for (const clear of [false, true]) {
    const observations = [], analyzer = await createLocalVoiceAnalyzer({ onVoice: time => observations.push(time) });
    try {
      feed(analyzer, echo.subarray(0, reference.length), rate, reference);
      assert.deepEqual(observations, []);
      if (clear) analyzer.clearReference();
      feed(analyzer, echo.subarray(reference.length), rate, null, 1024, 2000);
      if (clear) assert(observations.length > 0, 'new stream input cannot be matched against a removed reference');
      else assert.deepEqual(observations, [], 'speaker tail can still be matched when reference samples become silent');
    } finally { analyzer.dispose(); }
  }
});

test('normalized echo search verifies full-waveform matches at exact and fractional sample offsets', () => {
  const rate = 16000, reference = white(6400, .4);
  for (const lag of [0, 79, 80.03125, 80.125, 299.96875, 300]) {
    const result = normalizedEchoCorrelation(delayed(reference, rate, lag, -.1), reference, rate);
    assert(result.correlation > .99, `correlation at ${lag} ms was ${result.correlation}`);
    assert(Math.abs(result.lagMs - lag) < .02, `reported ${result.lagMs} ms for ${lag} ms`);
  }
  assert(normalizedEchoCorrelation(delayed(reference, rate, 320, .1), reference, rate).correlation < .5);
  assert.equal(normalizedEchoCorrelation(new Float32Array(960), new Float32Array(5760)).correlation, 0);
  assert(normalizedEchoCorrelation(reference, white(reference.length, .1, 987), rate).correlation < .5);
});

function fakeAudio(options = {}) {
  const contexts = [];
  class Node {
    constructor() { this.connections = []; this.disconnected = 0; }
    connect(...args) { this.connections.push(args); return args[0]; }
    disconnect() { this.disconnected++; this.connections = []; }
  }
  class Context {
    constructor() { this.state = options.state || 'running'; this.sampleRate = 48000; this.destination = {}; this.sources = []; this.closed = 0; contexts.push(this); }
    resume() {
      this.resumeCalled = true;
      if (options.rejectResume) return Promise.reject(Error('autoplay denied'));
      if (options.deferResume) return new Promise(resolve => { this.resolveResume = () => { this.state = 'running'; resolve(); }; });
      this.state = 'running'; return Promise.resolve();
    }
    createChannelMerger(count) { this.mergerCount = count; return this.merger = new Node(); }
    createScriptProcessor(...args) { this.processorArgs = args; return this.processor = new Node(); }
    createGain() { this.silent = new Node(); this.silent.gain = { value: 1 }; return this.silent; }
    createMediaStreamSource(stream) { const source = new Node(); source.stream = stream; this.sources.push(source); return source; }
    close() { this.closed++; this.state = 'closed'; this.onstatechange?.(); return Promise.resolve(); }
    setState(value) { this.state = value; this.onstatechange?.(); }
  }
  const track = { readyState: 'live', stopped: 0, stop() { this.stopped++; } };
  const referenceTrack = { ...track, stopped: 0 };
  return { Context, contexts, track, referenceTrack, stream: { getAudioTracks: () => [track] }, referenceStream: { getAudioTracks: () => [referenceTrack] } };
}
function process(context, mic, reference = null) {
  const output = new Float32Array(mic.length).fill(1);
  context.processor.onaudioprocess?.({ inputBuffer: { numberOfChannels: 2, getChannelData: index => index ? reference || new Float32Array(mic.length) : mic },
    outputBuffer: { numberOfChannels: 1, getChannelData: () => output } });
  assert(output.every(value => value === 0), 'the analysis graph must never play its microphone input');
}

test('AudioContext graph resumes in the initiating call, remains silent, and releases only owned resources', async () => {
  const fake = fakeAudio(), states = [], observations = []; let time = 0;
  const activity = createLocalVoiceActivity({ AudioContextConstructor: fake.Context, now: () => time, onVoice: value => observations.push(value), onState: value => states.push(value.status) });
  assert.equal(fake.contexts.length, 1); assert.equal(fake.contexts[0].resumeCalled, true, 'resume must happen synchronously before WASM awaits');
  activity.attach(fake.stream); activity.attachReference(fake.referenceStream);
  assert.equal(await activity.ready, true);
  const context = fake.contexts[0]; assert.deepEqual(context.processorArgs, [1024, 2, 1]); assert.equal(context.mergerCount, 2);
  assert.deepEqual(context.sources.map(source => source.connections[0].slice(1)), [[0, 0], [0, 1]]);
  assert.equal(context.silent.gain.value, 0);
  const speech = resample(fixture.samples, fixture.rate, 48000);
  for (let index = 0; index < speech.length; index += 1024) { const end = Math.min(index + 1024, speech.length); time = end / 48; process(context, speech.subarray(index, end)); }
  assert(observations.length > 5); assert(activity.recentVoice(time - 150));
  activity.attachReference(null); assert(context.sources[1].disconnected > 0);
  activity.dispose(); activity.dispose();
  assert.equal(context.closed, 1); assert.equal(context.processor.onaudioprocess, null);
  assert(context.sources.every(source => source.disconnected > 0));
  assert.equal(fake.track.stopped, 0); assert.equal(fake.referenceTrack.stopped, 0);
  assert.equal(activity.recentVoice(0), false); assert.deepEqual(states, ['ready']);
});

test('suspended contexts supply no recency, then require fresh evidence when running resumes', async () => {
  const fake = fakeAudio(), states = []; let time = 0;
  const activity = createLocalVoiceActivity({ AudioContextConstructor: fake.Context, now: () => time, onState: value => states.push(value.status) });
  activity.attach(fake.stream); await activity.ready;
  const context = fake.contexts[0], speech = resample(fixture.samples, fixture.rate, 48000);
  for (let index = 0; index < speech.length; index += 1024) { const end = Math.min(index + 1024, speech.length); time = end / 48; process(context, speech.subarray(index, end)); }
  assert(activity.recentVoice(time - 150));
  context.setState('suspended'); assert.equal(activity.recentVoice(0), false);
  context.setState('running'); assert.equal(activity.recentVoice(0), false, 'old voice cannot revive on a state change');
  assert.deepEqual(states, ['ready', 'suspended', 'ready']); activity.dispose();
});

test('remote sample observations report timestamps only, require an attached live reference, and never control capture', async () => {
  const fake = fakeAudio(), observed = [], states = []; let time = 100;
  const activity = createLocalVoiceActivity({ AudioContextConstructor: fake.Context, now: () => time,
    onReferenceAudio: (...values) => { observed.push(values); throw Error('observational failure'); },
    onState: value => states.push(value.status) });
  activity.attach(fake.stream); await activity.ready;
  const context = fake.contexts[0], quiet = new Float32Array(1024), signal = new Float32Array(1024).fill(.01);
  process(context, quiet, signal); assert.equal(observed.length, 0, 'an unattached reference is not an output observation');
  activity.attachReference(fake.referenceStream);
  process(context, quiet, quiet); assert.equal(observed.length, 0, 'zero samples are not decoded output');
  process(context, quiet, signal); assert.deepEqual(observed, [[100]], 'raw PCM and stream identifiers never reach observers');
  time += 25; process(context, quiet, signal); assert.deepEqual(observed, [[100], [125]]);
  assert.deepEqual(states, ['ready'], 'throwing observation cannot invalidate local analysis');
  context.setState('suspended'); process(context, quiet, signal); assert.equal(observed.length, 2);
  context.setState('running'); activity.attachReference(null); process(context, quiet, signal); assert.equal(observed.length, 2);
  activity.dispose(); assert.equal(context.processor.onaudioprocess, null); assert.equal(observed.length, 2);
  assert.equal(fake.track.stopped, 0); assert.equal(fake.referenceTrack.stopped, 0);
});

test('constructor/resume failures and disposal before late initialization never revive local evidence or stop tracks', async () => {
  const failedStates = [], unsupported = createLocalVoiceActivity({ AudioContextConstructor: class { constructor() { throw Error('disabled'); } }, onState: value => failedStates.push(value.status) });
  assert.equal(await unsupported.ready, false); assert.deepEqual(failedStates, ['unavailable']); unsupported.dispose();
  const rejected = fakeAudio({ rejectResume: true }), rejectedStates = [];
  const unavailable = createLocalVoiceActivity({ AudioContextConstructor: rejected.Context, onState: value => rejectedStates.push(value.status) });
  unavailable.attach(rejected.stream); assert.equal(await unavailable.ready, false);
  assert.deepEqual(rejectedStates, ['unavailable']); assert.equal(rejected.contexts[0].closed, 1); assert.equal(rejected.track.stopped, 0);
  const late = fakeAudio({ deferResume: true, state: 'suspended' }), lateStates = [];
  const disposed = createLocalVoiceActivity({ AudioContextConstructor: late.Context, onState: value => lateStates.push(value.status) });
  disposed.attach(late.stream); disposed.dispose(); late.contexts[0].resolveResume();
  assert.equal(await disposed.ready, false); assert.equal(disposed.recentVoice(0), false); assert.deepEqual(lateStates, []);
  assert.equal(late.contexts[0].closed, 1); assert.equal(late.track.stopped, 0);
});

test('WASM denial becomes unavailable rather than changing microphone ownership or rejecting ready', async () => {
  const instantiate = WebAssembly.instantiate, fake = fakeAudio(), states = [];
  try {
    WebAssembly.instantiate = async () => { throw Error('CSP denies WASM'); };
    const isolated = await import('../web/local-voice.js?wasm-denied');
    const activity = isolated.createLocalVoiceActivity({ AudioContextConstructor: fake.Context, onState: value => states.push(value.status) });
    activity.attach(fake.stream); assert.equal(await activity.ready, false);
    assert.deepEqual(states, ['unavailable']); assert.equal(fake.track.stopped, 0); assert.equal(fake.contexts[0].closed, 1);
    activity.dispose();
  } finally { WebAssembly.instantiate = instantiate; }
});
