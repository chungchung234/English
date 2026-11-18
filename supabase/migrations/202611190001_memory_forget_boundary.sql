-- Spoken forget already saves a durable source boundary for shared exchanges.
-- Apply the same boundary to legacy recall and handoff generation: a later
-- replacement fact must not make earlier raw quotations eligible again.
-- Keep history_cutoff, current profile values and global suppression unchanged;
-- conversations created after the boundary remain eligible under existing rules.
create or replace function loop_private.memory_eligible(p_user_id uuid,p_companion_id text) returns setof public.analyses
language sql stable security definer set search_path='' as $$
 select distinct on(a.session_id) a.* from public.analyses a join public.sessions s on s.id=a.session_id and s.user_id=a.user_id
 where a.user_id=p_user_id and a.kind='session' and s.companion_id=p_companion_id
 and not exists(select 1 from public.memory_session_exclusions e where e.user_id=p_user_id and e.companion_id=p_companion_id and e.session_id=s.id)
 and not exists(select 1 from public.memory_state st where st.user_id=p_user_id and st.companion_id=p_companion_id
  and s.created_at<=greatest(st.history_cutoff,st.conversation_forget_after))
 order by a.session_id,a.created_at desc,a.id desc
$$;

-- Structured slots intentionally survive edits to other slots. Their source
-- quotations do not: one occupation quote may also contain a forgotten city.
-- Retain values, tombstones and speech dates, but omit raw-source provenance
-- whenever the original call is outside the same history eligibility boundary.
create or replace function loop_private.memory_facts(p_user_id uuid,p_companion_id text) returns jsonb
language sql stable security definer set search_path='' as $$
 with latest as materialized (
 select distinct on(a.session_id) a.* from public.analyses a join public.sessions s on s.id=a.session_id and s.user_id=a.user_id
 where a.user_id=p_user_id and a.kind='session' and s.companion_id=p_companion_id
 and not exists(select 1 from public.memory_session_exclusions e where e.user_id=p_user_id and e.companion_id=p_companion_id and e.session_id=s.id)
 and exists(select 1 from public.learning_feedback f where f.analysis_id=a.id and f.complete_version and f.transcript_digest=public.learning_transcript_digest(s.id))
 and not exists(select 1 from public.analyses newer where newer.session_id=a.session_id and newer.kind='session' and (newer.created_at,newer.id)>(a.created_at,a.id))
 and not exists(select 1 from public.learning_source_holds h where h.user_id=p_user_id and h.session_id=s.id)
 and not exists(select 1 from public.learning_sources src join public.learning_state_items item on item.id=src.item_id where src.user_id=p_user_id and src.session_id=s.id and item.status='excluded')
 order by a.session_id,a.created_at desc,a.id desc
 ), facts as (
 select f.item,a.id analysis_id,a.session_id,max(e.timestamp) spoken_at from latest a
 cross join lateral jsonb_array_elements(case when jsonb_typeof(a.content->'memory_facts')='array' then a.content->'memory_facts' else '[]'::jsonb end) f(item)
 join public.transcript_events e on e.user_id=p_user_id and e.session_id=a.session_id and e.speaker='user' and e.id=any(a.source_event_ids)
 and (f.item->'evidence_ids') ? e.id::text and char_length(f.item->>'quote')>0 and position(f.item->>'quote' in e.text)>0
 where f.item->>'key' in ('name','occupation','location','goal','interest','preference') and jsonb_typeof(f.item->'value')='string' and char_length(f.item->>'value')<=240
 group by f.item,a.id,a.session_id
 ), slots as (select distinct on(item->>'key') * from facts order by item->>'key',spoken_at desc,analysis_id desc), combined as (
 select item->>'key' key,
 jsonb_build_object('key',item->>'key','value',item->>'value','forgotten',item->>'value'='','quote',item->>'quote','evidence_ids',item->'evidence_ids','session_id',session_id,'spoken_at',spoken_at)
 - case when exists(select 1 from public.memory_state st join public.sessions s on s.id=slots.session_id and s.user_id=st.user_id and s.companion_id=st.companion_id
   where st.user_id=p_user_id and st.companion_id=p_companion_id and s.created_at<=greatest(st.history_cutoff,st.conversation_forget_after))
  then array['quote','evidence_ids','session_id'] else array[]::text[] end fact
 from slots where not exists(select 1 from public.memory_fact_overrides o where o.user_id=p_user_id and o.companion_id=p_companion_id and o.key=item->>'key')
 union all select o.key,jsonb_build_object('key',o.key,'value',o.value,'forgotten',o.value='','manual',true,'updated_at',o.updated_at) from public.memory_fact_overrides o where o.user_id=p_user_id and o.companion_id=p_companion_id
 ) select coalesce(jsonb_agg(fact order by key),'[]'::jsonb) from combined
$$;

create or replace function loop_private.conversation_eligible(p_user_id uuid,p_companion_id text)
returns setof public.sessions language sql stable security definer set search_path='' as $$
 select s.* from public.sessions s where s.user_id=p_user_id and s.companion_id=p_companion_id
 and s.status='ended' and not s.record_incomplete and s.created_at<=now() and s.ended_at<=now()
 and exists(select 1 from public.transcript_events e where e.user_id=p_user_id and e.session_id=s.id and e.speaker='user' and btrim(e.text)<>'')
 and not exists(select 1 from public.memory_session_exclusions x where x.user_id=p_user_id and x.companion_id=p_companion_id and x.session_id=s.id)
 and not exists(select 1 from public.memory_state m where m.user_id=p_user_id and m.companion_id=p_companion_id
  and s.created_at<=greatest(m.history_cutoff,m.conversation_forget_after))
 and not exists(select 1 from public.learning_source_holds h where h.user_id=p_user_id and h.session_id=s.id)
 and not exists(select 1 from public.learning_sources src join public.learning_state_items i on i.id=src.item_id where src.user_id=p_user_id and src.session_id=s.id and i.status='excluded')
 and not coalesce((public.learning_voice_context(p_user_id,p_companion_id)->>'suppress_memory')::boolean,true)
$$;
