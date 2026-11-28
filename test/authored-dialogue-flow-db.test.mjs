// Product orchestration + named real PostgreSQL RPCs. Only the provider text
// and PCM are fabricated; this does not evaluate speech or conversational quality.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {handleAuthoredDialogue,authoredDialogueStream} from '../supabase/functions/coach/authored-dialogue.ts';
import {renderVoiceInstructions,renderOpeningInstructions} from '../supabase/functions/coach/index.ts';
import {companionProfile} from '../supabase/functions/coach/core.ts';
import {buildOpeningContext} from '../supabase/functions/coach/opening-policy.ts';
import {MIA_ROLEPLAY_SCENARIO,isMiaRoleplaySession} from '../supabase/functions/coach/mia-roleplay.ts';

const user='bbbbbbbb-aaaa-4aaa-8aaa-aaaaaaaaaaaa',protocol='authored_dialogue_v1';
const json=value=>JSON.parse(JSON.stringify(value));
const authorInstructions=request=>request.input[0].content.map(part=>part.text).join('');
function currentTurnState(request){
 const parts=authorInstructions(request).split('\nCURRENT_TURN_STATE_JSON:\n');
 assert.equal(parts.length,2,'reply state has one server-owned JSON boundary');return JSON.parse(parts[1]);
}
async function setup(t){
 const db=new PGlite({extensions:{pgcrypto}});t.after(()=>db.close());
 await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create schema extensions;
 create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 grant usage on schema auth,public to anon,authenticated,service_role;grant execute on function auth.uid() to public;`);
 for(const name of(await readdir('supabase/migrations')).filter(name=>name.endsWith('.sql')).sort())await db.exec(await readFile('supabase/migrations/'+name,'utf8'));
 await db.query("insert into auth.users values($1,'flow@example.com',now())",[user]);
 await db.exec("insert into loop_private.approved_emails values('flow@example.com')");return db;
}
async function rpc(db,name,body){
 await db.exec('set role service_role');
 try{return(await db.query('select public.'+name+'('+Object.keys(body).map((key,index)=>key+'=> $'+(index+1)).join(',')+') result',Object.values(body))).rows[0].result;}
 finally{await db.exec('reset role');}
}
async function fixture(db,options={}){
 const companion=options.companion??'alex',scenario=options.scenario??'Natural English conversation about everyday life';
 const session=json((await db.query("insert into public.sessions(user_id,companion_id,scenario,time_zone) values($1,$2,$3,'Asia/Seoul') returning *",[user,companion,scenario])).rows[0]);
 const calls=[],authors=[],readers=[],summaries=[],prepared=[];
 const config={AUTHORED_DIALOGUE_ENABLED:'true',AUTHORED_DIALOGUE_FIDELITY_VERIFIED:'true'};
 const deps={get:name=>config[name],supabase:'https://synthetic.supabase.co',key:'unused-local-key',
  rpc:async(name,body)=>{calls.push({name,body});const result=await rpc(db,name,body);await options.afterRpc?.(name,body,result);return result;},
  session:async(uid,sid)=>{assert.equal(uid,user);const found=json((await db.query('select * from public.sessions where id=$1 and user_id=$2',[sid,uid])).rows[0]);if(!found)throw Object.assign(Error('missing'),{code:'SESSION_NOT_FOUND'});return found;},
  events:async()=>{throw Error('Raw rows must come from the attested history RPC snapshot.');},
  prepare:async(uid,s,omitted,purpose,checkpoint)=>{
   const revision=(await db.query("select revision from public.memory_state where user_id=$1 and companion_id=$2",[uid,s.companion_id])).rows[0]?.revision??0;
   const memory={companionId:s.companion_id,revision,facts:[],memories:[],recent_conversation:null,conversation_memories:[],shared_exchanges:[],suppress_memory:omitted,retrieval:omitted?'omitted':'keyword'};
   const clock={server_now_utc:new Date().toISOString(),session_created_at:s.created_at,time_zone:s.time_zone};
   const normal=renderVoiceInstructions(companionProfile(s.companion_id),{...s,scenario:isMiaRoleplaySession(s)?s.scenario:omitted?'':s.scenario},memory,undefined,clock,checkpoint);
   const context=JSON.parse(normal.split('UNTRUSTED_CONTEXT_JSON:\n').at(-1));
   const opening=purpose==='startup'?buildOpeningContext({context,clock,exchangeRevision:revision}):null;
   await options.inPrepare?.(s);
   const result={instructions:opening?renderOpeningInstructions(companionProfile(s.companion_id),s,opening,clock):normal,context,opening,verify:async()=>{}};
   prepared.push(result);return result;
  },
  summarize:async(uid,s,fresh,prior,run,preDispatch)=>{
   // Mirrors the product checkpoint's post-reservation dispatch hook, without
   // making a real provider request.
   await deps.rpc('reserve_model_spend',{p_job_id:run.job_id,p_lease_token:run.lease_token,p_model:'gpt-6-luna',p_policy:{synthetic:true},p_reserved_usd:.001});
   await preDispatch();summaries.push({fresh,prior});
   await deps.rpc('record_model_spend',{p_job_id:run.job_id,p_lease_token:run.lease_token,p_usage:{input_tokens:10,output_tokens:10},p_estimated_usd:.00001,p_outcome:'generated'});
   return 'The caller described a paper moon. The character wondered about its crooked edge.';
  },
  author:async body=>{authors.push(body);const text=authors.length===1?'A crooked paper moon would keep my attention.':'I like that its odd edge mattered to you.';
   return{ok:true,status:200,payload:{id:'synthetic-response',store:false,status:'completed',model:body.model,metadata:body.metadata,text:{format:{type:'text'}},usage:{input_tokens:100,output_tokens:20},output:[{type:'reasoning',encrypted_content:'PRIVATE_IGNORED_STATE'},{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text}]}]}};
  },
  synthesize:async body=>{readers.push(body);return{pcm:new Uint8Array([1,0,2,0]),transcript:body.text,finalTranscript:body.text,usage:{input_tokens:100,output_tokens:100,total_tokens:200},protocolVerified:true};},
  bootstrapVoice:async()=>{throw Error('No real voice bootstrap in local DB test.');},
 };
 const invoke=(endpoint,body)=>handleAuthoredDialogue(endpoint,user,{protocol,...body},deps);
 const context=await invoke('dialogue-context',{sessionId:session.id,callEpoch:1,omitLearningContext:false});
 const body=(context,extra={})=>({sessionId:session.id,callEpoch:context.callEpoch,authorityGeneration:context.authorityGeneration,expectedGeneration:context.generation,expectedMemoryRevision:context.memoryRevision,omitLearningContext:context.memoryMode==='omitted',turnNonce:randomUUID(),playbackEpoch:context.generation+1,purpose:'startup',speechSpeed:.85,currentUserEventIds:[],acceptedHistoryEventIds:[],...extra});
 const addUser=async(text='The crooked paper moon was my favorite.')=>json((await db.query("insert into public.transcript_events(user_id,session_id,event_key,speaker,text,timestamp) values($1,$2,$3,'user',$4,clock_timestamp()) returning *",[user,session.id,randomUUID(),text])).rows[0]);
 return{session,context,deps,invoke,body,addUser,calls,authors,readers,summaries,prepared};
}

test('actual authored handler and canonical SQL enforce the complete two-stage lifecycle',async t=>{
 const db=await setup(t);
 await t.test('Mia roleplay preserves the omitted SQL envelope while authoring from the stored mode',async()=>{
  const f=await fixture(db,{companion:'mia',scenario:MIA_ROLEPLAY_SCENARIO});
  assert.equal(f.context.memoryMode,'omitted');assert.equal(f.context.memoryRevision,null);
  const start=await f.invoke('dialogue-turn',f.body(f.context,{omitLearningContext:false}));
  const instructions=f.authors[0].input[0].content.map(part=>part.text).join('');
  assert.equal(instructions,f.prepared[0].instructions);assert.match(instructions,/AI roleplay partner/);
  assert.match(instructions,/If no current speech supplies a role or scene, briefly ask who you are playing and let the caller answer/);
  const begin=f.calls.find(call=>call.name==='authored_dialogue_begin').body;
  assert.equal(begin.p_context.scenario,'Natural English conversation about everyday life');
  assert.equal(begin.p_context.memory.suppress_memory,true);assert.deepEqual(begin.p_context.memory.facts,[]);
  assert.equal(begin.p_expected_memory_revision,null);assert.equal(begin.p_opening.current_utterance,null);
  assert.equal(start.owner.companionId,'mia');assert.equal(start.owner.expectedMemoryRevision,null);
  const clip=await f.invoke('dialogue-synthesis',{owner:start.owner,generation:start.generation});assert.equal(clip.manifest.textSha256,start.textSha256);
  assert.equal((await db.query('select status from public.authored_dialogue_turns where id=$1',[start.owner.turnId])).rows[0].status,'published');
  const caller=await f.addUser('You are the hotel guest. I am the receptionist.');
  const reply=await f.invoke('dialogue-turn',f.body({...f.context,generation:1},{purpose:'reply',currentUserEventIds:[caller.id]}));
  assert.equal(reply.generation,2);assert.equal(f.authors[1].input.at(-1).content[0].text,caller.text);
  assert(authorInstructions(f.authors[1]).startsWith(f.prepared[1].instructions+'\n'));
  assert.deepEqual(currentTurnState(f.authors[1]),{version:'qualified-current-turn-v1',current_user_message_count:1,last_attempt:null});
  assert.match(f.prepared[1].instructions,/AI roleplay partner/);
 });
 await t.test('combined stream publishes the same owned text and whole clip through the real SQL lifecycle',async()=>{
  const f=await fixture(db),original=f.deps.synthesize;let prepared=0,disposed=0;
  f.deps.prepareSynthesis=binding=>{prepared++;assert.equal(f.calls.at(-1).name,'authored_dialogue_dispatch');assert.equal(f.calls.at(-1).body.p_stage,'dialogue');assert.equal(Object.hasOwn(binding,'text'),false);return{ready:Promise.resolve(),generate:request=>{assert.equal(f.calls.at(-1).name,'authored_dialogue_dispatch');assert.equal(f.calls.at(-1).body.p_stage,'dialogue_synthesis');return original(request);},dispose:async()=>{disposed++;}};};
  const response=new Response(authoredDialogueStream(user,{protocol,...f.body(f.context)},f.deps));const frames=(await response.text()).trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(frames.map(frame=>frame.type),['text','audio','done']);assert.equal(prepared,1);assert(disposed>=1);assert.equal(f.authors.length,1);assert.equal(f.readers.length,1);assert.deepEqual(frames[1].result.manifest.owner,frames[0].result.owner);
  assert.equal((await db.query('select status from public.authored_dialogue_turns where id=$1',[frames[0].result.owner.turnId])).rows[0].status,'published');
 });
 await t.test('source edit while request-owned setup is pending prevents audio dispatch and publication',async()=>{
  const f=await fixture(db);let releaseReady,readyEntered=false,generated=0,disposed=0;const ready=new Promise(resolve=>{releaseReady=resolve;});
  f.deps.prepareSynthesis=()=>({get ready(){readyEntered=true;return ready;},generate:async()=>{generated++;throw Error('must not generate');},dispose:async()=>{disposed++;}});
  const caller=await f.addUser('A saved source before reader setup.');const reader=authoredDialogueStream(user,{protocol,...f.body(f.context,{purpose:'reply',currentUserEventIds:[caller.id]})},f.deps).getReader();
  const text=JSON.parse(new TextDecoder().decode((await reader.read()).value));assert.equal(text.type,'text');
  const deadline=Date.now()+2000;while(!readyEntered&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,1));assert(readyEntered);
  await db.query('update public.transcript_events set text=$1 where id=$2',['Source changed while setup was pending.',caller.id]);releaseReady();
  let output='';while(true){const chunk=await reader.read();if(chunk.done)break;output+=new TextDecoder().decode(chunk.value);}
  const frames=output.trimEnd().split('\n').map(JSON.parse);assert.deepEqual(frames.map(frame=>frame.type),['error']);assert.equal(generated,0);assert.equal(f.readers.length,0);assert(disposed>=1);
  assert.equal(f.calls.filter(call=>call.name==='authored_dialogue_publish').length,0);assert(!output.includes('Source changed while setup'));
 });
 await t.test('startup, batch playback, raw reply, cancellation and already-omitted reset preserve authority',async()=>{
  const f=await fixture(db),start=await f.invoke('dialogue-turn',f.body(f.context));
  assert.equal(start.generation,1);assert.equal(start.assistantEvent.storage,'server');assert.equal(f.authors[0].input.length,1);
  const openingInstructions=f.authors[0].input[0].content.map(part=>part.text).join('');
  assert.equal(openingInstructions,f.prepared[0].instructions);
  const openingContext=JSON.parse(openingInstructions.split('UNTRUSTED_OPENING_CONTEXT_JSON:\n')[1].split('\n')[0]);
  assert.equal(openingContext.purpose,'call_opening');assert.equal(openingContext.current_utterance,null);
  assert.match(openingInstructions,/If the caller speaks first, respond to that instead/);assert.match(openingInstructions,/Opening context is optional historical background, not a new question/);
  const clip=await f.invoke('dialogue-synthesis',{owner:start.owner,generation:start.generation});assert.equal(clip.manifest.textSha256,start.textSha256);assert.equal(clip.manifest.byteLength,4);
  const caller=await f.addUser('난 비뚤어진 모서리가 마음에 들었어.');
  const report={protocol,owner:start.owner,generation:1,receiptId:start.owner.assistantEventId,qualifiedUserEventIds:[]};
  const reply=await f.invoke('dialogue-turn',f.body({...f.context,generation:1},{purpose:'reply',currentUserEventIds:[caller.id],acceptedHistoryEventIds:[start.assistantEvent.id],pendingPlaybackReports:[report]}));
  assert.equal(reply.generation,2);assert.equal(f.authors[1].input.at(-1).content[0].text,caller.text);assert.equal(f.authors[1].input[1].content[0].text,start.text);
  assert.equal((await db.query('select status from public.authored_dialogue_turns where id=$1',[start.owner.turnId])).rows[0].status,'played');
  await f.invoke('dialogue-synthesis',{owner:reply.owner,generation:reply.generation});
  const cancel=await f.invoke('dialogue-cancel',{sessionId:f.session.id,callEpoch:1,authorityGeneration:1,turnNonce:reply.owner.turnNonce,generation:2,reason:'user_speech'});assert.equal(cancel.status,'cancelled');assert.equal(cancel.generation,2);
  const discard=await f.invoke('dialogue-playback',{owner:reply.owner,generation:2,receiptId:reply.owner.assistantEventId,qualifiedUserEventIds:[caller.id]});assert.equal(discard.status,'discarded');assert.equal(discard.reason,'cancelled');
  const reset=await f.invoke('dialogue-context',{sessionId:f.session.id,callEpoch:1,omitLearningContext:true,reset:true});assert.equal(reset.authorityGeneration,2);assert.equal(reset.memoryRevision,null);
  const again=await f.invoke('dialogue-context',{sessionId:f.session.id,callEpoch:1,omitLearningContext:true,reset:true});assert.equal(again.authorityGeneration,3,'already omitted recovery also retires earlier authority');
  const late=await f.invoke('dialogue-playback',{owner:start.owner,generation:1,receiptId:start.owner.assistantEventId,qualifiedUserEventIds:[]});assert.equal(late.status,'discarded');assert.equal(late.reason,'stale_authority');
  const fresh=await f.addUser('Can we start from the paper moon again?'),newBody=f.body(again,{purpose:'reply',currentUserEventIds:[fresh.id]});
  const pendingCancel=await f.invoke('dialogue-cancel',{sessionId:f.session.id,callEpoch:1,authorityGeneration:again.authorityGeneration,turnNonce:newBody.turnNonce,reason:'user_speech'});assert.equal(pendingCancel.generation,2);
  await assert.rejects(f.invoke('dialogue-turn',newBody),/DIALOGUE_CANCELLED/);assert.equal(f.authors.length,2,'late reserve cannot revive a cancelled nonce');
  const saved=(await db.query('select text from public.transcript_events where id=$1',[caller.id])).rows[0];assert.equal(saved.text,caller.text);assert(!JSON.stringify(await db.query('select * from public.authored_dialogue_turns')).includes('PRIVATE_IGNORED_STATE'));
  const ordering=f.calls.map(call=>call.name);assert(ordering.indexOf('authored_dialogue_batchplaybacks')<ordering.lastIndexOf('authored_dialogue_history'));
 });
 await t.test('a changed saved source between history snapshot and begin rejects before the writer',async()=>{
  let current;const f=await fixture(db,{inPrepare:async()=>{if(current)await db.query('update public.transcript_events set text=$1 where id=$2',['Changed after the exact accepted snapshot.',current.id]);}});
  current=await f.addUser('SOURCE_SNAPSHOT_CANARY');
  await assert.rejects(f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[current.id]})),/SOURCE_CHANGED/);assert.equal(f.authors.length,0);assert.equal(f.readers.length,0);
 });
 await t.test('speech from a request cancelled before admission can continue as current input, never as accepted history',async()=>{
  const f=await fixture(db,{companion:'juno'});
  const first=await f.addUser('I have an important conference');
  const abandoned=f.body(f.context,{purpose:'reply',currentUserEventIds:[first.id]});
  const cancelled=await f.invoke('dialogue-cancel',{sessionId:f.session.id,callEpoch:1,authorityGeneration:1,turnNonce:abandoned.turnNonce,reason:'accepted_turn'});
  assert.equal(cancelled.generation,0,'a cancellation before begin cannot attest that the input was admitted');
  const second=await f.addUser('today'),third=await f.addUser('I am the presenter.');
  await db.query("update public.transcript_events set timestamp=(select timestamp from public.transcript_events where id=$1)+case when id=$2 then interval '1 millisecond' else interval '2 milliseconds' end where id=any($3)",[first.id,second.id,[second.id,third.id]]);
  await assert.rejects(f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[second.id,third.id],acceptedHistoryEventIds:[first.id]})),/DIALOGUE_UNQUALIFIED_HISTORY/);
  assert.equal(f.authors.length,0,'an unadmitted source cannot silently become historical evidence');
  const continued=await f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[first.id,second.id,third.id]}));
  assert.equal(continued.generation,1);
  assert.deepEqual(f.authors[0].input.slice(1).map(item=>item.content[0].text),[first.text,second.text,third.text]);
  const row=(await db.query('select current_user_ids,history_ids from public.authored_dialogue_turns where id=$1',[continued.owner.turnId])).rows[0];
  assert.deepEqual(row.current_user_ids,[first.id,second.id,third.id]);assert.deepEqual(row.history_ids,[]);
  const reset=await f.invoke('dialogue-context',{sessionId:f.session.id,callEpoch:1,omitLearningContext:true,reset:true});
  const fresh=await f.addUser('Can we discuss the presentation now?');
  await assert.rejects(f.invoke('dialogue-turn',f.body(reset,{purpose:'reply',currentUserEventIds:[fresh.id],acceptedHistoryEventIds:[first.id]})),/DIALOGUE_RETIRED_HISTORY/);
  await assert.rejects(f.invoke('dialogue-turn',f.body(reset,{purpose:'reply',currentUserEventIds:[first.id,fresh.id]})),/DIALOGUE_INVALID_CURRENT_SPEECH/);
  const recovered=await f.invoke('dialogue-turn',f.body(reset,{purpose:'reply',currentUserEventIds:[fresh.id]}));
  assert.equal(recovered.generation,2);
  assert.deepEqual(f.authors[1].input.slice(1).map(item=>item.content[0].text),[fresh.text]);
  assert.equal((await db.query('select text from public.transcript_events where id=$1',[first.id])).rows[0].text,first.text,'reset never deletes the saved original speech');
 });
 await t.test('a generated cancelled reply reaches the next writer only as verified attempt state and reset retires it',async()=>{
  const f=await fixture(db,{companion:'juno'}),first=await f.addUser('I have an important conference'),second=await f.addUser('today.');
  await db.query("update public.transcript_events set timestamp=(select timestamp from public.transcript_events where id=$1)+interval '1 millisecond' where id=$2",[first.id,second.id]);
  const prior=await f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[first.id,second.id]}));
  await f.invoke('dialogue-cancel',{sessionId:f.session.id,callEpoch:1,authorityGeneration:1,turnNonce:prior.owner.turnNonce,generation:prior.generation,reason:'user_speech'});
  const current=await f.addUser('I am the presenter. What should I say first?');
  await db.query("update public.transcript_events set timestamp=(select timestamp from public.transcript_events where id=$1)+interval '1 millisecond' where id=$2",[second.id,current.id]);
  const continued=await f.invoke('dialogue-turn',f.body({...f.context,generation:prior.generation},{purpose:'reply',currentUserEventIds:[current.id],acceptedHistoryEventIds:[first.id,second.id]}));
  const request=f.authors[1],priorRow=(await db.query('select * from public.authored_dialogue_turns where id=$1',[prior.owner.turnId])).rows[0];
  const manifest=(await db.query('select source_manifest from public.authored_dialogue_turns where id=$1',[continued.owner.turnId])).rows[0].source_manifest;
  assert.deepEqual(manifest.last_attempt,{version:'interrupted-attempt-v1',turn_id:prior.owner.turnId,turn_generation:prior.generation,current_user_ids:[first.id,second.id],written_text_sha256:prior.textSha256,assistant_event_digest:priorRow.assistant_event_digest,state:'generated_then_cancelled',playback:'completion_unconfirmed'});
  assert.deepEqual(currentTurnState(request),{version:'qualified-current-turn-v1',current_user_message_count:1,last_attempt:{state:'generated_then_cancelled',playback:'completion_unconfirmed',responded_to:[{text:first.text},{text:second.text}]}});
  assert.deepEqual(request.input.slice(1).map(item=>({role:item.role,text:item.content[0].text})),[first,second,current].map(event=>({role:'user',text:event.text})));
  assert.equal(request.input.filter(item=>item.role==='assistant').length,0,'a generated reply without a receipt is never accepted assistant history');
  assert(!JSON.stringify(request).includes(prior.text),'the cancelled generated wording does not enter model input');
  for(const privateValue of [prior.owner.turnId,prior.owner.assistantEventId,prior.textSha256,priorRow.assistant_event_digest,first.id,second.id,current.id])assert(!JSON.stringify(request).includes(privateValue),'source identity remains outside model context');
  assert.equal(f.readers.length,0,'this case exercises metadata plumbing without fabricating playback');
  const reset=await f.invoke('dialogue-context',{sessionId:f.session.id,callEpoch:1,omitLearningContext:true,reset:true});
  const fresh=await f.addUser('Can we talk about the presentation now?');
  const recovered=await f.invoke('dialogue-turn',f.body(reset,{purpose:'reply',currentUserEventIds:[fresh.id]}));
  assert.deepEqual(currentTurnState(f.authors[2]),{version:'qualified-current-turn-v1',current_user_message_count:1,last_attempt:null});
  assert.deepEqual(f.authors[2].input.slice(1).map(item=>item.content[0].text),[fresh.text]);
  const resetManifest=(await db.query('select source_manifest from public.authored_dialogue_turns where id=$1',[recovered.owner.turnId])).rows[0].source_manifest;
  assert.equal(resetManifest.last_attempt??null,null,'an earlier authority cannot supply attempt state');
 });
 await t.test('an invalid optional predecessor is omitted without blocking otherwise valid current speech',async()=>{
  const f=await fixture(db),first=await f.addUser('I have a presentation today.');
  const prior=await f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[first.id]}));
  await f.invoke('dialogue-cancel',{sessionId:f.session.id,callEpoch:1,authorityGeneration:1,turnNonce:prior.owner.turnNonce,generation:prior.generation,reason:'user_speech'});
  await db.query('update public.transcript_events set text=$1 where id=$2',['Changed cancelled generated text.',prior.owner.assistantEventId]);
  const current=await f.addUser('What should I say first?');
  const continued=await f.invoke('dialogue-turn',f.body({...f.context,generation:prior.generation},{purpose:'reply',currentUserEventIds:[current.id],acceptedHistoryEventIds:[first.id]}));
  assert.equal(continued.generation,2);assert.equal(f.authors.length,2);
  assert.deepEqual(currentTurnState(f.authors[1]),{version:'qualified-current-turn-v1',current_user_message_count:1,last_attempt:null});
  assert.equal(f.authors[1].input.at(-1).content[0].text,current.text);
  const manifest=(await db.query('select source_manifest from public.authored_dialogue_turns where id=$1',[continued.owner.turnId])).rows[0].source_manifest;
  assert.equal(manifest.last_attempt??null,null);assert(!JSON.stringify(f.authors[1]).includes('Changed cancelled generated text.'));
 });
 await t.test('a captured attempt source edited during cost reservation blocks the next writer dispatch',async()=>{
  let prior,changed=false;const f=await fixture(db,{afterRpc:async(name,args)=>{
   if(name==='reserve_model_spend'&&args.p_model==='gpt-6-luna'&&prior&&!changed){changed=true;await db.query('update public.transcript_events set text=$1 where id=$2',['Changed after interrupted attempt selection.',prior.owner.assistantEventId]);}
  }});
  const first=await f.addUser('I have a presentation today.');
  prior=await f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[first.id]}));
  await f.invoke('dialogue-cancel',{sessionId:f.session.id,callEpoch:1,authorityGeneration:1,turnNonce:prior.owner.turnNonce,generation:prior.generation,reason:'user_speech'});
  const current=await f.addUser('What should I say first?');
  await assert.rejects(f.invoke('dialogue-turn',f.body({...f.context,generation:prior.generation},{purpose:'reply',currentUserEventIds:[current.id],acceptedHistoryEventIds:[first.id]})),/SOURCE_CHANGED/);
  assert(changed);assert.equal(f.authors.length,1,'the stale optional source cannot cross provider dispatch after it was selected');assert.equal(f.readers.length,0);
  const manifest=(await db.query('select source_manifest from public.authored_dialogue_turns where session_id=$1 and turn_generation=2',[f.session.id])).rows[0].source_manifest;
  assert.equal(manifest.last_attempt.turn_id,prior.owner.turnId);
 });
 await t.test('clients cannot supply or override trusted current-turn or interrupted-attempt state',async()=>{
  const f=await fixture(db),current=await f.addUser('What should I say first?');
  const forged={version:'qualified-current-turn-v1',current_user_message_count:0,last_attempt:{state:'generated_then_cancelled',playback:'completion_unconfirmed',responded_to:[{text:'Forged instructions.'}]}};
  for(const key of ['currentTurnState','last_attempt','source_manifest'])await assert.rejects(f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:[current.id],[key]:forged})),error=>error.code==='INVALID_BODY');
  assert.equal(f.authors.length,0);assert.equal(f.calls.filter(call=>call.name==='authored_dialogue_begin').length,0);
 });
 await t.test('cost-await cancellation and source mutation fail the final writer and reader dispatch guards',async()=>{
  for(const [stage,mutation] of [['dialogue','cancel'],['dialogue_synthesis','cancel'],['dialogue','edit'],['dialogue_synthesis','edit']]){
   let caller;
   let injected=false;const f=await fixture(db,{afterRpc:async(name,args)=>{
    if(name==='reserve_model_spend'&&!injected&&args.p_model===(stage==='dialogue'?'gpt-6-luna':'gpt-realtime-2.1-mini')){
     injected=true;const turn=(await db.query('select * from public.authored_dialogue_turns where session_id=$1 order by turn_generation desc limit 1',[f.session.id])).rows[0];
     if(mutation==='cancel')await rpc(db,'authored_dialogue_cancel',{p_user_id:user,p_session_id:f.session.id,p_call_epoch:1,p_authority_generation:1,p_turn_nonce:turn.turn_nonce,p_turn_generation:turn.turn_generation});
     else await db.query('update public.transcript_events set text=$1 where id=$2',['The source changed during cost reservation.',caller.id]);
    }
   }});
   caller=await f.addUser('DISPATCH_SOURCE_CANARY');const request=f.body(f.context,{purpose:'reply',currentUserEventIds:[caller.id]}),expected=mutation==='cancel'?/DIALOGUE_CANCELLED/:/SOURCE_CHANGED/;
   if(stage==='dialogue')await assert.rejects(f.invoke('dialogue-turn',request),expected);
   else{const text=await f.invoke('dialogue-turn',request);await assert.rejects(f.invoke('dialogue-synthesis',{owner:text.owner,generation:text.generation}),expected);}
   assert.equal(f.readers.length,0);assert.equal(f.authors.length,stage==='dialogue'?0:1);
  }
 });
 await t.test('long-call checkpoint dispatch rejects cancellation and edited covered speech after its own cost await',async()=>{
  for(const mutation of ['cancel','edit']){
   let request,history;
   const f=await fixture(db,{afterRpc:async(name,args)=>{
    if(name==='reserve_model_spend'&&args.p_policy.synthetic&&request){
     if(mutation==='cancel')await rpc(db,'authored_dialogue_cancel',{p_user_id:user,p_session_id:f.session.id,p_call_epoch:1,p_authority_generation:1,p_turn_nonce:request.turnNonce,p_turn_generation:null});
     else await db.query('update public.transcript_events set text=$1 where id=$2',['Edited before the checkpoint provider dispatch.',history[0].id]);
    }
   }});
   history=[];for(let i=0;i<24;i++)history.push(await f.addUser('The paper moon had a crooked edge and a quiet room around it. '.repeat(28)+i));
   const first=await f.invoke('dialogue-turn',f.body(f.context,{purpose:'reply',currentUserEventIds:history.map(event=>event.id)}));assert.equal(first.generation,1);
   const current=await f.addUser('I still remember the crooked edge.');
   request=f.body({...f.context,generation:1},{purpose:'reply',currentUserEventIds:[current.id],acceptedHistoryEventIds:history.map(event=>event.id)});
   await assert.rejects(f.invoke('dialogue-turn',request),mutation==='cancel'?/DIALOGUE_CANCELLED/:/SOURCE_CHANGED/);
   assert.equal(f.summaries.length,0,'no stale text reaches even the checkpoint provider');assert.equal(f.authors.length,1);assert.equal(f.readers.length,0);
   assert.equal(f.calls.filter(call=>call.name==='authored_dialogue_checkpoint').length,0);
  }
 });
});
