-- A cancelled generation is not an assistant message the caller heard. Keep
-- one optional, server-verified attempt observation separate from qualified
-- history, checkpoints and durable playback receipts. Existing rows/columns and
-- public RPC signatures remain unchanged. Business conflicts remain PT409.
create function loop_private.authored_verify_sources_base(t public.authored_dialogue_turns) returns void
language plpgsql stable security definer set search_path='' as $$
declare x record;f jsonb;suppressed boolean;begin
 f:=case when t.memory_mode='omitted' then '[]'::jsonb else loop_private.authored_facts(t.user_id,t.companion_id) end;
 suppressed:=t.memory_mode='omitted' or coalesce((public.learning_voice_context(t.user_id,t.companion_id)->>'suppress_memory')::boolean,true);
 if md5(f::text) is distinct from t.source_manifest->>'facts_hash' or to_jsonb(suppressed) is distinct from t.source_manifest->'suppressed'
 then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
 for x in select key,value from jsonb_each_text(t.source_manifest->'sources') loop
  if x.value is distinct from loop_private.authored_source_stamp(t.user_id,t.companion_id,x.key::uuid) then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
 end loop;
 if t.assistant_event_digest is not null and not exists(select 1 from public.transcript_events e where e.id=t.assistant_event_id and e.user_id=t.user_id and e.session_id=t.session_id
  and e.speaker='assistant' and loop_private.conversation_event_digest(e)=t.assistant_event_digest and loop_private.authored_sha(e.text)=t.written_text_sha256)
 then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
 if t.source_manifest->'event_digests' is distinct from loop_private.authored_event_digests(t.user_id,t.session_id,t.history_ids||t.current_user_ids)
 then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
end;$$;

-- This helper is private and flat: it verifies the previous turn's original
-- source manifest, never that turn's own last_attempt. No generated wording is
-- replayed, and no assistant text gains playback or memory eligibility.
create function loop_private.authored_interrupted_attempt(c public.authored_dialogue_calls,previous_generation bigint,accepted_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare q public.authored_dialogue_turns%rowtype;begin
 select * into q from public.authored_dialogue_turns where user_id=c.user_id and session_id=c.session_id
 and companion_id=c.companion_id and call_epoch=c.call_epoch and authority_generation=c.authority_generation
 and turn_generation=previous_generation and memory_mode=c.memory_mode and memory_revision is not distinct from c.memory_revision
 and purpose='reply' and status='cancelled' and playback_receipt_id is null
 and written_text_sha256 is not null and assistant_event_digest is not null;
 if q.id is null or cardinality(q.current_user_ids)=0 or not(q.current_user_ids<@accepted_ids) then return null;end if;
 if c.retired_before is not null and exists(select 1 from public.transcript_events
  where user_id=c.user_id and session_id=c.session_id and id=any(q.history_ids||q.current_user_ids||array[q.assistant_event_id])
  and timestamp<=c.retired_before) then return null;end if;
 begin
  perform loop_private.authored_verify_sources_base(q);
 exception when sqlstate 'PT409' or sqlstate '22023' then
  -- Optional, stale observations must not break an otherwise valid new turn.
  if sqlerrm in ('DIALOGUE_SOURCE_CHANGED','DIALOGUE_INVALID_SOURCE_IDS') then return null;end if;
  raise;
 end;
 return jsonb_build_object('version','interrupted-attempt-v1','turn_id',q.id,'turn_generation',q.turn_generation,
  'current_user_ids',to_jsonb(q.current_user_ids),'written_text_sha256',q.written_text_sha256,'assistant_event_digest',q.assistant_event_digest,
  'state','generated_then_cancelled','playback','completion_unconfirmed');
end;$$;

-- All existing dispatch, completion and publication paths already call this
-- verifier. Once an observation is selected, a source change fails closed; it
-- cannot silently select another previous turn or change a reserved request.
create or replace function loop_private.authored_verify_sources(t public.authored_dialogue_turns) returns void
language plpgsql stable security definer set search_path='' as $$
declare c public.authored_dialogue_calls%rowtype;attempt jsonb;begin
 perform loop_private.authored_verify_sources_base(t);
 if not(t.source_manifest ? 'last_attempt') then return;end if;
 select * into c from public.authored_dialogue_calls where session_id=t.session_id and user_id=t.user_id;
 if c.session_id is null or c.call_epoch<>t.call_epoch or c.authority_generation<>t.authority_generation
 or c.companion_id<>t.companion_id or c.memory_mode<>t.memory_mode or c.memory_revision is distinct from t.memory_revision
 then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
 attempt:=loop_private.authored_interrupted_attempt(c,t.turn_generation-1,t.history_ids||t.current_user_ids);
 if attempt is null or attempt is distinct from t.source_manifest->'last_attempt'
 then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
end;$$;

create or replace function public.authored_dialogue_begin(p_user_id uuid,p_session_id uuid,p_call_epoch bigint,p_authority_generation bigint,p_expected_generation bigint,p_turn_nonce uuid,
 p_purpose text,p_current_user_ids uuid[],p_history_ids uuid[],p_expected_memory_revision bigint,p_playback_epoch bigint,p_context jsonb,p_opening jsonb,p_policy_fingerprint text,
 p_hint text,p_pending_playbacks jsonb,p_checkpoint_covered_ids uuid[],p_speech_speed numeric,p_source_event_digests jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare c public.authored_dialogue_calls%rowtype;t public.authored_dialogue_turns%rowtype;q public.authored_dialogue_turns%rowtype;
 manifest jsonb;attempt jsonb;digest text;hist uuid[];current_ids uuid[];coverage uuid[];begin
 c:=loop_private.authored_lock_call(p_user_id,p_session_id);
 if c.call_epoch<>p_call_epoch or c.authority_generation<>p_authority_generation or c.memory_revision is distinct from p_expected_memory_revision then raise exception 'DIALOGUE_STALE_AUTHORITY' using errcode='PT409';end if;
 if p_turn_nonce is null or p_playback_epoch is null or p_playback_epoch<0 or p_expected_generation is null or p_expected_generation<0
 or p_purpose is null or p_purpose not in ('startup','reply','hint') or (p_purpose='startup' and (p_opening is null or p_opening='null'::jsonb)) or (p_purpose='reply' and cardinality(p_current_user_ids)=0) or (p_purpose<>'reply' and cardinality(p_current_user_ids)<>0)
 or (p_purpose='hint' and p_hint is distinct from 'next_sentence') or (p_purpose<>'hint' and p_hint is not null)
 or not loop_private.authored_ids(p_current_user_ids) or not loop_private.authored_ids(p_history_ids) or p_current_user_ids&&p_history_ids
 or not loop_private.authored_ids(p_checkpoint_covered_ids) or p_speech_speed not between 0.5 and 1.5 or p_speech_speed*20<>round(p_speech_speed*20) or p_speech_speed is null or p_policy_fingerprint is null or length(p_policy_fingerprint)<>64
 then raise exception 'DIALOGUE_INVALID_REQUEST' using errcode='22023';end if;
 digest:=loop_private.authored_sha(jsonb_build_array(p_call_epoch,p_authority_generation,p_expected_generation,p_turn_nonce,p_purpose,p_current_user_ids,p_history_ids,
  p_expected_memory_revision,p_playback_epoch,p_context,p_opening,p_policy_fingerprint,p_hint,p_checkpoint_covered_ids,p_speech_speed,p_source_event_digests)::text);
 select * into t from public.authored_dialogue_turns where user_id=p_user_id and session_id=p_session_id and call_epoch=p_call_epoch and turn_nonce=p_turn_nonce;
 if t.id is not null then
  if t.request_digest<>digest then raise exception 'DIALOGUE_NONCE_CHANGED' using errcode='PT409';end if;
  if t.status='cancelled' then raise exception 'DIALOGUE_CANCELLED' using errcode='PT409';end if;
  perform loop_private.authored_verify_sources(t);
  return jsonb_build_object('turn',to_jsonb(t),'assistant_event',(select to_jsonb(e) from public.transcript_events e where e.id=t.assistant_event_id));
 end if;
 if exists(select 1 from public.authored_dialogue_cancellations where user_id=p_user_id and session_id=p_session_id and call_epoch=p_call_epoch and turn_nonce=p_turn_nonce)
 then raise exception 'DIALOGUE_CANCELLED' using errcode='PT409';end if;
 if c.turn_generation<>p_expected_generation then raise exception 'DIALOGUE_STALE_GENERATION' using errcode='PT409';end if;
 perform public.authored_dialogue_batchplaybacks(p_user_id,p_session_id,p_call_epoch,p_authority_generation,coalesce(p_pending_playbacks,'[]'));
 hist:=loop_private.authored_history(p_user_id,c,p_history_ids);
 perform loop_private.authored_event_digests(p_user_id,p_session_id,p_current_user_ids);
 if exists(select 1 from public.transcript_events where id=any(p_current_user_ids) and (speaker<>'user' or (c.retired_before is not null and timestamp<=c.retired_before))) then raise exception 'DIALOGUE_INVALID_CURRENT_SPEECH';end if;
 select coalesce(array_agg(e.id order by e.timestamp,e.id),'{}'::uuid[]) into current_ids from public.transcript_events e where e.id=any(p_current_user_ids);
 coverage:=case when c.checkpoint is null then '{}'::uuid[] else array(select jsonb_array_elements_text(c.checkpoint->'covered_ids'))::uuid[] end;
 if coverage is distinct from p_checkpoint_covered_ids or hist[1:cardinality(coverage)] is distinct from coverage
 or (c.checkpoint is not null and c.checkpoint->'source_digest' is distinct from loop_private.authored_event_digests(p_user_id,p_session_id,coverage)) then raise exception 'DIALOGUE_CHECKPOINT_WITHDRAWN' using errcode='PT409';end if;
 if p_source_event_digests is distinct from loop_private.authored_event_digests(p_user_id,p_session_id,hist||current_ids) then raise exception 'DIALOGUE_SOURCE_CHANGED' using errcode='PT409';end if;
 manifest:=loop_private.authored_validate_context(p_user_id,p_session_id,c.companion_id,c.memory_mode,c.memory_revision,p_context,p_opening,c.checkpoint)
  ||jsonb_build_object('event_digests',loop_private.authored_event_digests(p_user_id,p_session_id,hist||current_ids));
 -- An optional generation observation is separate from played history. Select
 -- only the immediately preceding turn, after pending receipts and admission.
 if p_purpose='reply' then
  attempt:=loop_private.authored_interrupted_attempt(c,p_expected_generation,hist||current_ids);
  if attempt is not null then manifest:=manifest||jsonb_build_object('last_attempt',attempt);end if;
 end if;
 -- Provider reasoning/IDs are never persisted or replayed. The author gets
 -- fresh qualified plaintext plus a source-validated conversation checkpoint.
 update public.authored_dialogue_calls set turn_generation=turn_generation+1,updated_at=now() where session_id=p_session_id returning * into c;
 insert into public.authored_dialogue_turns(user_id,session_id,companion_id,call_epoch,authority_generation,turn_generation,playback_epoch,turn_nonce,purpose,hint,memory_mode,memory_revision,
 policy_fingerprint,current_user_ids,history_ids,request_digest,context_digest,source_manifest,synthesis_settings)
 values(p_user_id,p_session_id,c.companion_id,p_call_epoch,p_authority_generation,c.turn_generation,p_playback_epoch,p_turn_nonce,p_purpose,p_hint,c.memory_mode,c.memory_revision,
 p_policy_fingerprint,current_ids,hist,digest,loop_private.authored_sha(jsonb_build_array(p_context,p_opening,attempt)::text),manifest,jsonb_build_object('speed',p_speech_speed)) returning * into t;
 return jsonb_build_object('turn',to_jsonb(t),'opaque_history','{}'::jsonb);
end;$$;

revoke all on function loop_private.authored_verify_sources_base(public.authored_dialogue_turns),
 loop_private.authored_interrupted_attempt(public.authored_dialogue_calls,bigint,uuid[]) from public,anon,authenticated,service_role;
-- CREATE OR REPLACE above retains the existing verifier/begin ownership and ACL.
