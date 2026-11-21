// The stored marker selects a voice mode; it is never user-facing copy.
export const MIA_ROLEPLAY_SCENARIO = 'Mia voice roleplay v1 — scene supplied during the call';

export function isMiaRoleplaySession(session) {
  return session?.companion_id === 'mia' && session.scenario === MIA_ROLEPLAY_SCENARIO;
}

export function scenarioLabel(session) {
  return isMiaRoleplaySession(session) ? '역할극' : session?.scenario || '';
}

// Snapshot only the selected companion's advertised transport. Metadata is
// descriptive; the server remains responsible for authorizing every request.
export function selectVoiceTransport(capabilities = {}, companionId) {
  const scoped = companionId === 'juno' && Object.hasOwn(capabilities?.companion_voice || {}, 'juno')
    ? capabilities.companion_voice.juno : null;
  const metadata = ['policy_version', 'author_model', 'author_reasoning', 'synthesis_model'];
  if (scoped && !Array.isArray(scoped) && scoped.transport === 'authored_dialogue_v1'
    && typeof scoped.streamed === 'boolean'
    && metadata.every(key => typeof scoped[key] === 'string' && scoped[key].trim().length > 0)) {
    return Object.freeze({
      companionId, transport: scoped.transport, streamed: scoped.streamed, manualTurns: true,
      policy_version: scoped.policy_version, author_model: scoped.author_model,
      author_reasoning: scoped.author_reasoning, synthesis_model: scoped.synthesis_model,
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
