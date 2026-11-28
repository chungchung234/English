import buildVAD, { VADMode } from '@ozymandiasthegreat/vad/lib/embedded.js';

const RATE = 16000, FRAME = 320, WINDOW = 6, REQUIRED = 4, UPDATE_MS = 100;
const ECHO_WINDOW_MS = 60, ECHO_LAG_MS = 300, ECHO_CORRELATION = .92;
const ECHO_SEARCH_RATE = 4000, ECHO_PEAKS = 4, MIN_VARIANCE = 1e-10;
const ECHO_EXPLAINED_VARIANCE = ECHO_CORRELATION ** 2;
let vadClass;
const loadVAD = () => vadClass ||= buildVAD();
const sample = value => Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;

// Find candidate delays on box-filtered PCM, then verify the strongest peaks
// on the original waveform. Smoothing proposes delays; only the wideband
// match can exclude voice. The search and its scratch space have fixed bounds.
function createEchoSearch(sampleRate) {
  const length = Math.round(sampleRate * ECHO_WINDOW_MS / 1000);
  const maxLag = Math.round(sampleRate * ECHO_LAG_MS / 1000);
  const stride = Math.max(1, Math.round(sampleRate / ECHO_SEARCH_RATE));
  const groups = Math.floor(length / (2 * stride)), maxGroups = Math.ceil(maxLag / stride);
  const coarseMic = new Float64Array(groups), coarseRef = new Float64Array(2 * groups + maxGroups);
  const scores = new Float64Array(maxGroups + 1), residual = new Float64Array(length);
  let previousPath = null, previousReflection = null;

  function average(input, start, output, count, step = stride) {
    for (let group = 0; group < count; group++) {
      let sum = 0;
      for (let i = 0; i < stride; i++) sum += input[start + i] ?? 0;
      output[group] = sum / stride;
      start += step;
    }
  }

  function findPath(mic, reference) {
    const zeroLagStart = reference.length - length;
    if (mic.length < length || zeroLagStart < 0) return { score: 0, lag: null };
    const start = mic.length - length, maximum = Math.min(maxLag, zeroLagStart);
    let sumX = 0, energyX = 0;
    for (let i = 0; i < length; i++) { const x = mic[start + i]; sumX += x; energyX += x * x; }
    const varianceX = energyX - sumX * sumX / length, meanX = sumX / length;
    if (varianceX < length * MIN_VARIANCE) return { score: 0, lag: null };
    function verify(lag) {
      const integerLag = Math.floor(lag), fraction = lag - integerLag, yStart = zeroLagStart - integerLag;
      let sumY = 0, energyY = 0, dot = 0;
      for (let i = 0; i < length; i++) {
        const value = reference[yStart + i];
        const y = fraction ? value + fraction * (reference[yStart + i - 1] - value) : value;
        sumY += y; energyY += y * y; dot += mic[start + i] * y;
      }
      const varianceY = energyY - sumY * sumY / length, covariance = dot - meanX * sumY;
      return varianceY < length * MIN_VARIANCE ? 0 : covariance * covariance / (varianceX * varianceY);
    }
    const coarseMaximum = Math.ceil(maximum / stride);
    // Keep the fine delay grid even when sketching only every other group;
    // otherwise an off-grid delay can hide behind a periodic speech peak.
    average(mic, start, coarseMic, groups, 2 * stride);
    average(reference, zeroLagStart - coarseMaximum * stride, coarseRef, 2 * groups + coarseMaximum);
    let sum = 0, energy = 0;
    for (const x of coarseMic) { sum += x; energy += x * x; }
    if (energy - sum * sum / groups < groups * MIN_VARIANCE) return { score: 0, lag: null };
    const coarseMean = sum / groups;
    for (let i = 0; i < groups; i++) coarseMic[i] -= coarseMean;
    for (const parity of [0, 1]) {
      sum = energy = 0;
      for (let i = 0; i < groups; i++) { const y = coarseRef[parity + 2 * i]; sum += y; energy += y * y; }
      for (let offset = parity; offset <= coarseMaximum; offset += 2) {
        const variance = energy - sum * sum / groups;
        let dot = 0;
        if (variance >= groups * MIN_VARIANCE) {
          for (let i = 0; i < groups; i++) dot += coarseMic[i] * coarseRef[offset + 2 * i];
        }
        scores[offset] = dot ? dot * dot / variance : 0;
        const outgoing = coarseRef[offset], incoming = coarseRef[offset + 2 * groups] ?? 0;
        sum += incoming - outgoing;
        energy += incoming * incoming - outgoing * outgoing;
      }
    }

    let best = 0, bestLag = null;
    for (let peak = 0; peak < ECHO_PEAKS; peak++) {
      let offset = -1, strongest = 0;
      for (let i = 0; i <= coarseMaximum; i++) {
        if (scores[i] > strongest) { offset = i; strongest = scores[i]; }
      }
      if (offset === -1) break;
      scores.fill(0, Math.max(0, offset - 1), Math.min(coarseMaximum + 1, offset + 2));
      const candidate = (coarseMaximum - offset) * stride;
      const first = Math.max(0, candidate - stride), last = Math.min(maximum, candidate + stride);
      for (let lag = first; lag <= last; lag++) {
        const score = verify(lag);
        if (score > best) { best = score; bestLag = lag; }
      }
      if (best >= 1 - 1e-9) break;
    }
    if (bestLag === null) return { score: 0, lag: null };

    // Independent capture and playback clocks need not align to a sample.
    // Refine around the strongest integer match by fitting a linear blend of
    // its adjacent reference samples. The same calculation accepts inverted echo.
    const integerLag = bestLag;
    for (let lag = Math.max(0, integerLag - 1); lag <= Math.min(integerLag, maximum - 1) && best < 1 - 1e-9; lag++) {
      const yStart = zeroLagStart - lag;
      let sumY = 0, sumD = 0, yy = 0, yd = 0, dd = 0, xy = 0, xd = 0;
      for (let i = 0; i < length; i++) {
        const x = mic[start + i], y = reference[yStart + i], delta = reference[yStart + i - 1] - y;
        sumY += y; sumD += delta; yy += y * y; yd += y * delta; dd += delta * delta; xy += x * y; xd += x * delta;
      }
      yy -= sumY * sumY / length; yd -= sumY * sumD / length; dd -= sumD * sumD / length;
      xy -= meanX * sumY; xd -= meanX * sumD;
      // Stationary point of squared correlation for y + fraction * delta.
      const fraction = (xy * yd - xd * yy) / (xd * yd - xy * dd);
      if (fraction > 0 && fraction < 1) {
        const varianceY = yy + 2 * fraction * yd + fraction * fraction * dd;
        const covariance = xy + fraction * xd;
        const score = varianceY < length * MIN_VARIANCE ? 0 : covariance * covariance / (varianceX * varianceY);
        if (score > best) { best = score; bestLag = lag + fraction; }
      }
    }
    return { score: best, lag: bestLag };
  }

  function delayedSamples(reference, lag) {
    const offset = Math.floor(lag), fraction = lag - offset, start = reference.length - length - offset;
    return i => {
      const y = reference[start + i];
      return fraction ? y + fraction * (reference[start + i - 1] - y) : y;
    };
  }

  function fitPaths(mic, reference, path, reflection = null, subtract = false) {
    const primary = delayedSamples(reference, path);
    const secondary = reflection === null ? null : delayedSamples(reference, reflection);
    const start = mic.length - length;
    let sumX = 0, sumA = 0, sumB = 0, xx = 0, aa = 0, bb = 0, xa = 0, xb = 0, ab = 0;
    for (let i = 0; i < length; i++) {
      const x = mic[start + i], a = primary(i), b = secondary ? secondary(i) : 0;
      sumX += x; sumA += a; sumB += b; xx += x * x; aa += a * a; bb += b * b;
      xa += x * a; xb += x * b; ab += a * b;
    }
    const meanX = sumX / length, meanA = sumA / length, minimum = length * MIN_VARIANCE;
    xx -= meanX * sumX; aa -= meanA * sumA; xa -= meanX * sumA;
    if (xx < minimum || aa < minimum) return 0;
    const gain = xa / aa, explained = gain * xa;
    if (subtract) {
      for (let i = 0; i < length; i++) residual[i] = mic[start + i] - meanX - gain * (primary(i) - meanA);
    }
    if (!secondary) return explained / xx;

    // Orthogonalize the second path before the joint fit. Near-duplicate
    // reference windows do not provide a stable, independent second estimate.
    bb -= sumB * sumB / length; ab -= meanA * sumB; xb -= meanX * sumB;
    const remainingVariance = bb - ab * ab / aa;
    if (remainingVariance < Math.max(minimum, bb * .001)) return explained / xx;
    const remainingCovariance = xb - gain * ab;
    return (explained + remainingCovariance * remainingCovariance / remainingVariance) / xx;
  }

  function isEcho(mic, reference) {
    // A stable acoustic path can be reused after verifying the current PCM.
    if (previousPath !== null && fitPaths(mic, reference, previousPath, previousReflection) >= ECHO_EXPLAINED_VARIANCE) return true;
    previousPath = previousReflection = null;
    const path = findPath(mic, reference);
    if (path.score >= ECHO_EXPLAINED_VARIANCE) { previousPath = path.lag; return true; }
    // With two uncorrelated paths, the larger projection must explain at least
    // half the variance required of the joint fit. Only investigate a second
    // path after that much direct evidence to avoid fitting weak coincidences.
    if (path.score < ECHO_EXPLAINED_VARIANCE / 2) return false;
    if (!fitPaths(mic, reference, path.lag, null, true)) return false;
    const reflection = findPath(residual, reference);
    if (reflection.lag !== null && fitPaths(mic, reference, path.lag, reflection.lag) >= ECHO_EXPLAINED_VARIANCE) {
      previousPath = path.lag; previousReflection = reflection.lag;
      return true;
    }
    return false;
  }

  return { findPath, isEcho, clear() {
    previousPath = previousReflection = null;
    coarseMic.fill(0); coarseRef.fill(0); scores.fill(0); residual.fill(0);
  } };
}

export function normalizedEchoCorrelation(mic, reference, sampleRate = RATE) {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) return { correlation: 0, lagMs: null };
  const { score, lag } = createEchoSearch(sampleRate).findPath(mic, reference);
  return { correlation: Math.sqrt(Math.min(1, score)), lagMs: lag === null ? null : lag / sampleRate * 1000 };
}

// The same local PCM path is used by AudioContext and the real-WASM fixtures.
// Buffers cover at most one resampling block and 360ms of echo reference. No
// audio, transcript, or feature vectors leave this analyzer or enter storage.
export async function createLocalVoiceAnalyzer({ onVoice = () => {} } = {}) {
  const VAD = await loadVAD();
  let classifier = new VAD(VADMode.AGGRESSIVE, RATE), disposed = false;
  let inputRate = null, position = 0, inputMic = [], inputReference = [], frameIndex = 0;
  const frameMic = new Float32Array(FRAME), frameReference = new Float32Array(FRAME);
  // libfvad's bridge copies the entire backing buffer. Keep a dedicated frame.
  const pcm = new Int16Array(FRAME);
  const micHistory = new Float32Array(RATE * ECHO_WINDOW_MS / 1000);
  const referenceHistory = new Float32Array(RATE * (ECHO_WINDOW_MS + ECHO_LAG_MS) / 1000);
  const echoSearch = createEchoSearch(RATE);
  let frames = 0, lastReferenceFrame = -Infinity, votes = [], floor = .00005;
  let lastVoice = -Infinity, lastPublished = -Infinity;
  function clearReference() {
    lastReferenceFrame = -Infinity;
    referenceHistory.fill(0); inputReference.fill(0); frameReference.fill(0); echoSearch.clear();
  }
  function resetEvidence() {
    position = 0; inputMic = []; inputReference = []; frameIndex = 0;
    frames = 0; votes = []; floor = .00005;
    micHistory.fill(0); frameMic.fill(0); pcm.fill(0); clearReference();
    lastVoice = -Infinity; lastPublished = -Infinity;
  }
  function classify(at) {
    let energy = 0, crossings = 0;
    for (let i = 0; i < FRAME; i++) {
      const value = frameMic[i];
      pcm[i] = value < 0 ? value * 32768 : value * 32767;
      energy += value * value;
      if (i && value * frameMic[i - 1] < 0) crossings++;
    }
    const classification = classifier.processFrame(pcm);
    if (classification < 0) throw Error('LOCAL_VAD_FAILED');
    const rms = Math.sqrt(energy / FRAME), randomNoise = crossings / FRAME > .38;
    // Aggressive fvad can accept stationary white noise. Reject its high zero-
    // crossing pattern separately; energy is only a weak floor, never a voice
    // classifier. These engineering bounds are not universal acoustic optima.
    if (!classification || randomNoise) floor = floor * .95 + Math.min(rms, .001) * .05;
    frames++;
    if (frameReference.some(value => Math.abs(value) > .00001)) lastReferenceFrame = frames;
    micHistory.copyWithin(0, FRAME); micHistory.set(frameMic, micHistory.length - FRAME);
    referenceHistory.copyWithin(0, FRAME); referenceHistory.set(frameReference, referenceHistory.length - FRAME);
    const echo = classification && !randomNoise && rms > .00002 && frames * FRAME >= micHistory.length &&
      (frames - lastReferenceFrame) * FRAME < referenceHistory.length &&
      echoSearch.isEcho(micHistory, referenceHistory);
    const voiced = classification === 1 && !randomNoise && !echo && rms > Math.max(.00002, floor * 1.2);
    votes.push(voiced); if (votes.length > WINDOW) votes.shift();
    const qualified = votes.length === WINDOW && votes.filter(Boolean).length >= REQUIRED;
    if (qualified && voiced) {
      lastVoice = Math.max(lastVoice, at);
      if (lastVoice - lastPublished >= UPDATE_MS) {
        lastPublished = lastVoice;
        try { onVoice(lastVoice); } catch { /* Observation cannot change audio. */ }
      }
    }
  }
  function push(mic, reference, sampleRate, at) {
    if (disposed || !Number.isFinite(at)) return;
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw Error('LOCAL_VAD_RATE');
    if (inputRate !== sampleRate) { resetEvidence(); inputRate = sampleRate; }
    for (let i = 0; i < mic.length; i++) { inputMic.push(sample(mic[i])); inputReference.push(sample(reference?.[i] || 0)); }
    const step = sampleRate / RATE;
    while (position + 1 < inputMic.length) {
      const left = Math.floor(position), fraction = position - left;
      frameMic[frameIndex] = inputMic[left] + (inputMic[left + 1] - inputMic[left]) * fraction;
      frameReference[frameIndex] = inputReference[left] + (inputReference[left + 1] - inputReference[left]) * fraction;
      frameIndex++;
      if (frameIndex === FRAME) {
        const frameAt = at - (inputMic.length - position - 1) / sampleRate * 1000;
        classify(frameAt); frameIndex = 0;
      }
      position += step;
    }
    const consumed = Math.min(Math.floor(position), inputMic.length);
    inputMic.splice(0, consumed); inputReference.splice(0, consumed); position -= consumed;
  }
  return {
    push,
    recentVoice: since => !disposed && Number.isFinite(since) && lastVoice >= since,
    reset() { if (!disposed) { resetEvidence(); classifier.destroy(); classifier = new VAD(VADMode.AGGRESSIVE, RATE); } },
    clearReference,
    dispose() { if (disposed) return; disposed = true; resetEvidence(); classifier.destroy(); classifier = null; },
  };
}

export function createLocalVoiceActivity({ onVoice = () => {}, onReferenceAudio = () => {}, onState = () => {}, now = () => performance.now(),
  AudioContextConstructor = globalThis.AudioContext || globalThis.webkitAudioContext } = {}) {
  let context = null, merger = null, processor = null, silent = null, microphone = null, reference = null;
  let microphoneStream = null, referenceStream = null, analyzer = null, disposed = false, failed = false, status = null;
  const ignore = promise => { try { promise?.catch?.(() => {}); } catch { /* Best effort release. */ } };
  const disconnect = node => { try { node?.disconnect(); } catch { /* Detached already. */ } };
  function report(value) {
    if (disposed || status === value) return;
    status = value;
    if (value !== 'ready') { try { analyzer?.reset(); } catch { /* Failure remains unavailable. */ } }
    try { onState({ status: value }); } catch { /* Diagnostics cannot interrupt a call. */ }
  }
  function release() {
    if (processor) processor.onaudioprocess = null;
    if (context) context.onstatechange = null;
    for (const node of [microphone, reference, merger, processor, silent]) disconnect(node);
    microphone = reference = merger = processor = silent = null;
    microphoneStream = referenceStream = null;
    try { analyzer?.dispose(); } catch { /* Already released. */ } analyzer = null;
    try { if (context?.state !== 'closed') ignore(context?.close()); } catch { /* Context creation may have failed. */ }
  }
  function unavailable() { if (disposed) return; failed = true; report('unavailable'); release(); }
  let resumption;
  try {
    if (typeof AudioContextConstructor !== 'function') throw Error('LOCAL_AUDIO_UNAVAILABLE');
    context = new AudioContextConstructor();
    // Invoke resume before the first await, while the initiating click still
    // has user activation. The graph produces only zeros at the destination.
    resumption = Promise.resolve(context.resume());
    resumption.catch(() => {});
    merger = context.createChannelMerger(2);
    processor = context.createScriptProcessor(1024, 2, 1);
    processor.channelInterpretation = 'discrete';
    silent = context.createGain(); silent.gain.value = 0;
    merger.connect(processor); processor.connect(silent); silent.connect(context.destination);
    processor.onaudioprocess = event => {
      try {
        for (let i = 0; i < event.outputBuffer.numberOfChannels; i++) event.outputBuffer.getChannelData(i).fill(0);
        if (disposed || failed || status !== 'ready' || !analyzer || !microphone) return;
        const mic = event.inputBuffer.getChannelData(0);
        const ref = reference && event.inputBuffer.numberOfChannels > 1 ? event.inputBuffer.getChannelData(1) : null;
        const at = now();
        // Observe decoded remote-stream samples in the existing native graph.
        // Only a monotonic timestamp leaves this callback, never its samples.
        // This is not a physical speaker, post-volume or human-hearing receipt.
        if (Number.isFinite(at) && ref?.some(value => Number.isFinite(value) && Math.abs(value) > .00001)) {
          try { onReferenceAudio(at); } catch { /* Telemetry cannot change capture or playback. */ }
        }
        analyzer.push(mic, ref, context.sampleRate, at);
      } catch { unavailable(); }
    };
    context.onstatechange = () => {
      if (disposed || failed) return;
      if (context.state === 'closed') unavailable();
      else if (context.state !== 'running') report('suspended');
      else if (analyzer) report('ready');
    };
  } catch { failed = true; }
  const ready = failed ? Promise.resolve().then(() => { unavailable(); return false; }) :
    Promise.all([createLocalVoiceAnalyzer({ onVoice: time => { if (!disposed && !failed && status === 'ready') onVoice(time); } })
      .then(built => { if (disposed || failed) { built.dispose(); return null; } analyzer = built; return built; }), resumption])
      .then(([built]) => {
        if (disposed || failed || !built) { built?.dispose(); return false; }
        if (context.state !== 'running') { report('suspended'); return false; }
        report('ready'); return true;
      }).catch(() => { unavailable(); return false; });
  function attach(stream) {
    if (disposed || failed || !context || stream === microphoneStream) return;
    disconnect(microphone); microphone = null; microphoneStream = null;
    try {
      analyzer?.reset();
      if (!stream?.getAudioTracks().some(track => track.readyState !== 'ended')) throw Error('LOCAL_AUDIO_TRACK');
      microphone = context.createMediaStreamSource(stream); microphone.connect(merger, 0, 0); microphoneStream = stream;
    } catch { unavailable(); }
  }
  function attachReference(stream) {
    if (disposed || failed || !context || stream === referenceStream) return;
    disconnect(reference); reference = null; referenceStream = null; analyzer?.clearReference();
    try {
      if (stream?.getAudioTracks().some(track => track.readyState !== 'ended')) {
        reference = context.createMediaStreamSource(stream); reference.connect(merger, 0, 1); referenceStream = stream;
      }
    } catch { /* Missing reference leaves local classification available. */ }
  }
  return {
    ready, attach, attachReference,
    recentVoice: since => !disposed && !failed && status === 'ready' && Boolean(analyzer?.recentVoice(since)),
    dispose() { if (disposed) return; disposed = true; release(); },
  };
}
