// Only reviewed columns become narrative. Never project credentials, permission flags or executable code.
const columns: Record<string, string> = {
  lived_day_summaries: 'factual_summary felt_summary decisions_summary unresolved_summary',
  experiential_reflections: 'synthesis lessons_json',
  roadmap_developmental_records: 'category summary',
  context_facets: 'label tone warmth humor directness boundaries',
  conversation_state: 'conversation_summary active_topics_json',
  roadmap_mood_state: 'dimensions_json',
  sovereignty_decisions: 'decision reason_summary',
  action_deliberations: 'question verdict pros_json cons_json',
  executive_themes: 'title motivation success_criteria',
  self_profile: 'profile_json',
  self_state: 'mood energy on_my_mind emotional_note',
  relationship_states: 'state_json relationship_json closeness trust warmth tension felt_safety notes unresolved_json boundaries_json',
  relationship_state_history: 'before_json after_json reason_codes_json',
  trust_ledger: 'trust_reason confidence',
  relationship_repairs: 'trigger my_need their_need acknowledgement behavior_change residue repair_type repair_action outcome_json lesson status',
  person_aliases: 'alias alias_text normalized_alias alias_normalized',
  person_snapshots: 'snapshot_json model_json snapshot mood energy vibe notes',
  social_stance_history: 'stance_text polarity stance_json previous_stance new_stance before_json after_json reason_codes_json',
  affect_state:
    'mood valence arousal energy stress state_json activation social_energy attachment_security concern playfulness irritation desire_for_contact need',
  appraisal_events: 'appraisal need changes_json appraisal_json valence relevance meaning_json reason_codes_json',
  experience_appraisals:
    'observed_json perceived_json inferred_json desires_json uncertainty_json appraisal_json felt_json meaning_json expectation surprise current_meaning',
  action_outcomes: 'expected_effect observed_effect response_type lesson',
  choice_outcomes: 'observed_summary valence expected_outcome actual_outcome observed_outcome outcome_json lesson',
  delivery_receipts: 'platform state transport_status delivery_status channel transport delivered_at status',
  consequential_choices:
    'action_mode position_summary desire_summary other_want_summary choice_summary values_json outcome_status choice_json selected_action chosen_action predicted_outcome reasoning_json',
  knowledge_claims: 'claim_text subject predicate object_text confidence',
  curiosities: 'question topic curiosity status finding',
  learned_action_policies: 'action_type samples expected_json last_lesson policy_json condition_json action_json trigger_pattern lesson',
  autobiographical_episodes: 'title summary expectation surprise felt_json conclusion current_meaning',
  person_models: 'summary needs patterns watch_for mood_trend',
  lived_events: 'content',
  raw_events: 'content',
  roadmap_relationship_claims: 'claim_text statement value_json text status',
  roadmap_affect_causes: 'cause reason summary intensity influences_json',
  social_thread_events: 'event_type content summary user_excerpt assistant_excerpt',
};
const safeFields = new Set(
  'preferred_name affection affection_style_with_verified_owner comfort_style conflict_style coding_task_collaboration_style curiosity_level dislikes humor_style initiative_level never_pretend_to_know voice_traits name identity values preferences traits personality purpose voice boundaries beliefs style interests goals mood energy warmth trust closeness respect familiarity tension affinity comfort confidence valence arousal emotion emotions meaning feeling feelings concern change expectation reaction summary lesson action outcome context state status notes description reason reasons relationship self_concept character communication_style'.split(
    ' ',
  ),
);
export function profileCoverage(row: Record<string, unknown>) {
  if (typeof row.profile_json !== 'string') return { fields: 0, readable: 0, invalid: 1 };
  try {
    const obj = JSON.parse(row.profile_json);
    if (!obj || Array.isArray(obj) || typeof obj !== 'object') throw Error('Malformed profile');
    const fields = Object.entries(obj);
    return { fields: fields.length, readable: fields.filter(([k, v]) => safeFields.has(k) && flatten(v)).length, invalid: 0 };
  } catch {
    return { fields: 0, readable: 0, invalid: 1 };
  }
}
function flatten(x: unknown, depth = 0): string {
  if (depth > 4) return '';
  if (Array.isArray(x))
    return x
      .slice(0, 40)
      .map((v) => flatten(v, depth + 1))
      .filter(Boolean)
      .join(', ');
  if (x && typeof x === 'object')
    return Object.entries(x)
      .filter(([k]) => safeFields.has(k))
      .map(([k, v]) => {
        const s = flatten(v, depth + 1);
        return s ? k + ' = ' + s : '';
      })
      .filter(Boolean)
      .join(', ');
  return typeof x === 'string' || typeof x === 'number' || typeof x === 'bigint' || typeof x === 'boolean' ? String(x).trim() : '';
}
export function projection(table: string, row: Record<string, unknown>) {
  if (/_self_state$/.test(table)) table = 'self_state';
  const keys = Object.hasOwn(columns, table) ? columns[table].split(' ') : [];
  return keys
    .flatMap((k) => {
      let v = row[k];
      if (v == null) return [];
      if (k.endsWith('_json')) {
        try {
          v = JSON.parse(String(v));
        } catch {
          return [];
        }
      }
      const s = flatten(v);
      return s ? [k.replace(/_json$/, '') + ' = ' + s] : [];
    })
    .join('\n');
}
