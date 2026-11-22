// The stored marker selects a voice mode; it is never user-facing copy.
export const MIA_ROLEPLAY_SCENARIO = 'Mia voice roleplay v1 — scene supplied during the call';

export function isMiaRoleplaySession(session) {
  return session?.companion_id === 'mia' && session.scenario === MIA_ROLEPLAY_SCENARIO;
}

export function scenarioLabel(session) {
  return isMiaRoleplaySession(session) ? '역할극' : session?.scenario || '';
}

// Published Edge invocation regions; "any" means automatic selection, not a pin.
// https://supabase.com/docs/guides/functions/regional-invocation
const invocationRegions = new Set(['ap-northeast-1', 'ap-northeast-2', 'ap-south-1', 'ap-southeast-1', 'ap-southeast-2',
  'ca-central-1', 'us-east-1', 'us-west-1', 'us-west-2', 'eu-central-1', 'eu-central-2', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'sa-east-1']);
export function validInvocationRegion(value) { return typeof value === 'string' && invocationRegions.has(value) ? value : undefined; }
const companionIds = new Set(['alex', 'mia', 'juno']);
const authoredPaths = new Set(['context', 'voice', 'turn', 'synthesis', 'response', 'cancel', 'playback'].map(name => '/functions/v1/coach/dialogue-' + name));
export function authoredInvocationPath(path, transport) {
  const region = companionIds.has(transport?.companionId) && transport?.transport === 'authored_dialogue_v1'
    ? validInvocationRegion(transport.invocation_region) : undefined;
  // Only known relative application endpoints are eligible. Never accept an
  // origin, route, headers or arbitrary request options from the descriptor.
  if (!region || typeof path !== 'string' || !authoredPaths.has(path.split(/[?#]/, 1)[0])) return path;
  const url = new URL(path, 'https://invocation.invalid');
  url.searchParams.set('forceFunctionRegion', region);
  return url.pathname + url.search + url.hash;
}

// Snapshot only the selected companion's advertised transport. Metadata is
// descriptive; the server remains responsible for authorizing every request.
export function selectVoiceTransport(capabilities = {}, companionId) {
  const scoped = companionIds.has(companionId) && Object.hasOwn(capabilities?.companion_voice || {}, companionId)
    ? capabilities.companion_voice[companionId] : null;
  const metadata = ['policy_version', 'author_model', 'author_reasoning', 'synthesis_model'];
  if (scoped && !Array.isArray(scoped) && scoped.transport === 'authored_dialogue_v1'
    && typeof scoped.streamed === 'boolean'
    && metadata.every(key => typeof scoped[key] === 'string' && scoped[key].trim().length > 0)) {
    return Object.freeze({
      companionId, transport: scoped.transport, streamed: scoped.streamed, manualTurns: true,
      policy_version: scoped.policy_version, author_model: scoped.author_model,
      author_reasoning: scoped.author_reasoning, synthesis_model: scoped.synthesis_model,
      ...(validInvocationRegion(scoped.invocation_region) ? { invocation_region: scoped.invocation_region } : {}),
    });
  }
  // Older servers advertise one global mode. Explicit realtime keeps its
  // existing priority over stale global authored capabilities.
  const authored = !capabilities?.realtime_streaming_v1 && capabilities?.authored_dialogue_v1 === true;
  return Object.freeze({
    companionId, transport: authored ? 'authored_dialogue_v1' : 'realtime_webrtc_v1',
    streamed: authored && capabilities?.authored_dialogue_stream_v1 === true,
    manualTurns: authored || capabilities?.manual_turns_v1 === true,
  });
}
