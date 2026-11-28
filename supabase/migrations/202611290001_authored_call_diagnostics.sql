-- Optional authored lifecycle receipts share the existing diagnostics queue,
-- account checks, batch cap and immutable ACK. Older latency receipts still work.
create function loop_private.call_diagnostic_integer_valid(v jsonb, minimum numeric, maximum numeric)
returns boolean language plpgsql immutable set search_path='' as $$
declare n numeric;
begin
 if jsonb_typeof(v) is distinct from 'number' then return false; end if;
 n:=(v #>> '{}')::numeric;
 return n between minimum and maximum and trunc(n)=n;
end $$;
revoke all on function loop_private.call_diagnostic_integer_valid(jsonb,numeric,numeric) from public,anon,authenticated;
grant execute on function loop_private.call_diagnostic_integer_valid(jsonb,numeric,numeric) to service_role;

create function loop_private.call_authored_latency_context_valid(p_context jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare
 k text; step jsonb; step_kind text; previous numeric:=0; terminal numeric;
 outcome text:=p_context->>'outcome'; cancel_status text:=p_context->>'cancel_status';
 milestones constant text[]:=array['request_ms','text_ready_ms','audio_received_ms','first_audio_ms','terminal_ms','cancel_ack_ms'];
 keys constant text[]:=array['turn_key','purpose','start_basis','measurement','outcome','reason','cancel_status',
   'transition_count','transitions','server_total_ms','server_author_ms','server_synthesis_ms','generation',
   'source_sample_rate','context_sample_rate','source_frame','rendered_frames'];
begin
 if jsonb_typeof(p_context) is distinct from 'object' then return false; end if;
 if not p_context ?& array['turn_key','purpose','start_basis','measurement','outcome','terminal_ms','transition_count','transitions']
  or exists(select 1 from jsonb_object_keys(p_context) x where not x=any(keys||milestones)) then return false; end if;
 if jsonb_typeof(p_context->'turn_key')<>'string'
  or p_context->>'turn_key' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
  or coalesce(p_context->>'purpose','') not in ('startup','reply','hint')
  or p_context->>'start_basis' is distinct from 'output_requested'
  or p_context->>'measurement' is distinct from 'authored_lifecycle'
  or coalesce(outcome,'') not in ('played_through','estimated_drain','cancelled_locally','failed','invalidated') then return false; end if;
 if outcome in ('played_through','estimated_drain') then
  if p_context ? 'reason' then return false; end if;
 elsif coalesce(p_context->>'reason','') not in ('accepted_turn','explicit_stop','authority_revoked','budget_exhausted',
  'connection_changed','page_hidden','scope_changed','call_end','context_failed','invalid_audio','response_failed','other') then return false;
 end if;
 if outcome='cancelled_locally' then
  if coalesce(cancel_status,'') not in ('unconfirmed','cancelled','already_cancelled','stale')
   or (p_context ? 'cancel_ack_ms')<>(cancel_status<>'unconfirmed') then return false; end if;
 elsif p_context ?| array['cancel_status','cancel_ack_ms'] then return false;
 end if;
 foreach k in array milestones loop
  if not p_context ? k then continue; end if;
  if not loop_private.call_diagnostic_integer_valid(p_context->k,previous,7200000) then return false; end if;
  previous:=(p_context->>k)::numeric;
 end loop;
 terminal:=(p_context->>'terminal_ms')::numeric;
 foreach k in array array['server_total_ms','server_author_ms','server_synthesis_ms'] loop
  if p_context ? k and not loop_private.call_diagnostic_integer_valid(p_context->k,0,180000) then return false; end if;
 end loop;
 foreach k in array array['source_sample_rate','context_sample_rate'] loop
  if p_context ? k and not loop_private.call_diagnostic_integer_valid(p_context->k,8000,192000) then return false; end if;
 end loop;
 if p_context ? 'generation' and not loop_private.call_diagnostic_integer_valid(p_context->'generation',0,9007199254740991) then return false; end if;
 if (p_context ? 'source_frame')<>(p_context ? 'rendered_frames') then return false; end if;
 if p_context ? 'source_frame' and (not p_context ? 'context_sample_rate'
  or not loop_private.call_diagnostic_integer_valid(p_context->'source_frame',0,8388608)
  or not loop_private.call_diagnostic_integer_valid(p_context->'rendered_frames',0,100000000)) then return false; end if;
 if not loop_private.call_diagnostic_integer_valid(p_context->'transition_count',0,1000000)
  or jsonb_typeof(p_context->'transitions') is distinct from 'array' then return false; end if;
 if jsonb_array_length(p_context->'transitions')<>least(6,(p_context->>'transition_count')::integer) then return false; end if;
 previous:=0;
 for step in select value from jsonb_array_elements(p_context->'transitions') loop
  if jsonb_typeof(step) is distinct from 'object' then return false; end if;
  if exists(select 1 from jsonb_object_keys(step) x where not x=any(array['kind','at_ms','decision_epoch','decision','source_frame','context_state'])) then return false; end if;
  step_kind:=coalesce(step->>'kind','');
  if step_kind not in ('pause_requested','pause_applied','resume_applied','context_interrupted','context_blocked','candidate_decision')
   or not loop_private.call_diagnostic_integer_valid(step->'at_ms',previous,terminal) then return false; end if;
  previous:=(step->>'at_ms')::numeric;
  if step ? 'source_frame' and not loop_private.call_diagnostic_integer_valid(step->'source_frame',0,8388608) then return false; end if;
  if step ? 'context_state' and coalesce(step->>'context_state','') not in ('running','suspended','interrupted','closed') then return false; end if;
  if step ? 'decision_epoch' and (step_kind not in ('pause_requested','pause_applied','candidate_decision')
   or not loop_private.call_diagnostic_integer_valid(step->'decision_epoch',0,9007199254740991)) then return false; end if;
  if step_kind='candidate_decision' then
   if not step ? 'decision_epoch' or coalesce(step->>'decision','') not in ('accepted_turn','rejected_noise','rejected_echo',
    'unconfirmed_input','uncertain','asr_failed','dismissed_by_user') then return false; end if;
  elsif step ? 'decision' then return false;
  end if;
 end loop;
 return true;
end $$;
revoke all on function loop_private.call_authored_latency_context_valid(jsonb) from public,anon,authenticated;
grant execute on function loop_private.call_authored_latency_context_valid(jsonb) to service_role;

create or replace function loop_private.call_latency_context_valid(p_context jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare k text; v jsonb;
begin
 if p_context is null or jsonb_typeof(p_context)<>'object' or not p_context ?& array['turn_key','purpose','start_basis','measurement'] then return false; end if;
 if p_context->>'measurement'='authored_lifecycle' then
  return loop_private.call_authored_latency_context_valid(p_context);
 end if;
 for k,v in select key,value from jsonb_each(p_context) loop
  case k
   when 'turn_key' then
    if jsonb_typeof(v)<>'string' or v #>> '{}' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' then return false; end if;
   when 'purpose' then if jsonb_typeof(v)<>'string' or v #>> '{}' not in ('startup','reply','hint') then return false; end if;
   when 'start_basis' then if jsonb_typeof(v)<>'string' or v #>> '{}' not in ('speech_stop_received','request_sent') then return false; end if;
   when 'measurement' then if jsonb_typeof(v)<>'string' or v #>> '{}' not in ('provider_output_started','remote_stream_samples','native_render','source_saved') then return false; end if;
   when 'request_ms','transcription_ms','save_ack_ms','provider_output_ms','first_audio_ms' then
    if jsonb_typeof(v)<>'number' then return false; end if;
    if (v #>> '{}')::numeric not between 0 and 120000 or trunc((v #>> '{}')::numeric)<>(v #>> '{}')::numeric then return false; end if;
   else return false;
  end case;
 end loop;
 if p_context->>'measurement'='provider_output_started' and not p_context ? 'provider_output_ms' then return false; end if;
 if p_context->>'measurement' in ('remote_stream_samples','native_render') and not p_context ? 'first_audio_ms' then return false; end if;
 if p_context->>'measurement'='source_saved' and not p_context ? 'save_ack_ms' then return false; end if;
 return true;
end $$;
