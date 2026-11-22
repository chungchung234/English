import { AppError, analysisSchema, mergeAnalyses, validateAnalysis, type TranscriptEvent } from './core.ts';

export const MIA_ROLEPLAY_SCENARIO = 'Mia voice roleplay v1 — scene supplied during the call';
export const MIA_ROLEPLAY_VERSION = 'mia-roleplay-v1';
export function isMiaRoleplaySession(session: { companion_id: string; scenario: string }): boolean {
  return session.companion_id === 'mia' && session.scenario === MIA_ROLEPLAY_SCENARIO;
}
// Compatibility exports; voice behavior lives in dedicated role renderers.
export { MIA_ROLEPLAY_POLICY } from './mia-voice.ts';
export { ALEX_COACH_POLICY } from './alex-voice.ts';

export const MIA_CHECKPOINT_POLICY = `This ongoing call is a fictional roleplay. Preserve the current roles of Mia and the caller, the current setting, established fictional facts, progress, explicit role swaps/restarts, and whether the caller is requesting help or has resumed the scene. Distinguish scene identities from real user facts. An explicit scene change replaces the previous scene rather than merging their characters or events. Retain only necessary fictional context and current requests. Do not turn a temporary help request into a teaching agenda or a fact about the caller's life.`;

export const MIA_REVIEW_POLICY = `MIA ROLEPLAY REVIEW OVERRIDE: Sessions whose mode is mia-roleplay-v1 are fictional rehearsals, not autobiographical conversations. Describe them as practice; never extract real user facts, forget markers, occupation, family or plans from these sessions. memory_facts MUST be an empty array. next_scenario MUST be an empty string; do not recommend or select another scenario.
Exclude setup, role assignment, scene changes, app/turn-control requests and uncertain fragments from corrections and strengths. When a turn mixes setup and acting, cite only a clearly identifiable in-scene quote; omit unclear cases. Explicit requests for a useful expression may remain in practice with learning.source_is_question=true and their exact question in learning.source_quote. This is requested help, not a learner mistake or evidence of independent use. Preserve meaning, usage, category and learning metadata in the existing review contract.
Do not claim mastery or progress because a supplied expression was repeated. Transcription timestamps can differ from actual speech order, and assistant text may contain unplayed interrupted audio. If assistance or ordering is unclear, omit the assessment. An in-scene utterance alone does not prove independence. For a mixed weekly sample, distinguish legacy conversations from roleplay instead of interpreting changes in tasks as improvement.`;

const invalid = (): never => { throw new AppError(502, 'INVALID_MODEL_OUTPUT', 'The roleplay review could not be supported by saved speech.'); };
export function miaAnalysisSchema(kind: 'session' | 'weekly') {
  const schema = analysisSchema(kind);
  schema.properties.next_scenario = { type: 'string', enum: [''] };
  schema.properties.memory_facts = { type: 'array', items: (schema.properties.memory_facts as { items: unknown }).items, maxItems: 0 };
  if (kind === 'session') {
    for (const key of ['strengths', 'corrections', 'practice'] as const) {
      const item = (schema.properties[key] as { items: { properties: Record<string, unknown>; required: string[] } }).items;
      Object.assign(item.properties, { quote: { type: 'string', maxLength: 1000 }, speech_context: { type: 'string', enum: key === 'practice' ? ['scene', 'assisted_scene', 'expression_request'] : key === 'strengths' ? ['scene'] : ['scene', 'assisted_scene'] } });
      item.required.push('quote', 'speech_context');
    }
    const scene = { type: 'object', additionalProperties: false, properties: { title: { type: 'string', maxLength: 160 }, quote: { type: 'string', maxLength: 1000 }, evidence_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 12 } }, required: ['title', 'quote', 'evidence_ids'] };
    schema.properties.roleplay = { type: 'object', additionalProperties: false, properties: { version: { type: 'string', enum: [MIA_ROLEPLAY_VERSION] }, scenes: { type: 'array', items: scene, maxItems: 4 } }, required: ['version', 'scenes'] };
    schema.required.push('roleplay');
  }
  return schema;
}

export function validateMiaAnalysis(value: unknown, events: TranscriptEvent[], kind: 'session' | 'weekly'): Record<string, unknown> {
  const content = validateAnalysis(value, events, kind, true);
  if (content.next_scenario !== '' || !Array.isArray(content.memory_facts) || content.memory_facts.length) return invalid();
  if (kind === 'weekly') return { ...content, memory_facts: [] };
  const sources = new Map(events.filter(event => event.speaker === 'user').map(event => [event.id, event.text]));
  const quote = (item: Record<string, unknown>, limit = 1000) => {
    if (typeof item.quote !== 'string' || !item.quote.trim() || item.quote.length > limit || !Array.isArray(item.evidence_ids) || !item.evidence_ids.length || item.evidence_ids.length > 12 || item.evidence_ids.some(id => typeof id !== 'string' || !sources.get(id)?.includes(item.quote as string))) return invalid();
  };
  const roleplay = content.roleplay as Record<string, unknown> | undefined;
  if (!roleplay || roleplay.version !== MIA_ROLEPLAY_VERSION || !Array.isArray(roleplay.scenes) || roleplay.scenes.length > 4) return invalid();
  for (const scene of roleplay.scenes) {
    if (!scene || typeof scene !== 'object' || typeof scene.title !== 'string' || !scene.title.trim() || scene.title.length > 160) return invalid();
    quote(scene);
  }
  for (const key of ['strengths', 'corrections', 'practice']) for (const item of content[key] as Record<string, unknown>[]) {
    quote(item);
    if (typeof item.speech_context !== 'string' || !['scene', 'assisted_scene', 'expression_request'].includes(item.speech_context)) return invalid();
    const learning = item.learning as Record<string, unknown> | undefined;
    if (item.speech_context === 'expression_request') {
      // The contextual quotation may include a turn-control prefix ("Pause.").
      // The requested expression's exact question must remain inside that same
      // verified quotation; the two source spans need not be identical.
      if (key !== 'practice' || learning?.source_is_question !== true || typeof learning.source_quote !== 'string'
        || !learning.source_quote.trim() || !(item.quote as string).includes(learning.source_quote)) return invalid();
    } else if (learning?.source_is_question === true) return invalid();
    if (key === 'corrections' && !(item.quote as string).includes(String(item.original))) return invalid();
    if (key === 'strengths' && item.speech_context === 'assisted_scene') return invalid();
  }
  return { ...content, memory_facts: [] };
}

export function mergeMiaAnalyses(parts: Record<string, unknown>[], events: TranscriptEvent[], kind: 'session' | 'weekly') {
  const merged = mergeAnalyses(parts, events, kind, true);
  return validateMiaAnalysis({ ...merged, next_scenario: '', memory_facts: [], ...(kind === 'session' ? { roleplay: { version: MIA_ROLEPLAY_VERSION, scenes: parts.flatMap(part => ((part.roleplay as { scenes?: unknown[] })?.scenes || [])).slice(0, 4) } } : {}) }, events, kind);
}
