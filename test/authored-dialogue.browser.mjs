// Full application with real Chromium AudioContext/AudioWorklet and local VAD
// WASM. Auth, database, writer, synthesis, RTC and ASR packets are synthetic.
// Synthetic tone and speech PCM exercise native rendering and turn control.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { MIA_ROLEPLAY_SCENARIO } from '../web/conversation-mode.js';
const project='https://authored-test.supabase.co',uid='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const protocol='authored_dialogue_v1',policy={type:'semantic_vad',eagerness:'low',create_response:false,interrupt_response:false};
const instructions='ASR connection only. Never create a response. Caller dialogue authority is maintained separately.';
const wav=await readFile(new URL('./fixtures/live-smoke-utterance.wav',import.meta.url));
let speechRate,speechData;
for(let offset=12;offset+8<=wav.length;){const size=wav.readUInt32LE(offset+4),name=wav.toString('ascii',offset,offset+4),start=offset+8;if(name==='fmt ')speechRate=wav.readUInt32LE(start+4);if(name==='data')speechData=wav.subarray(start,start+size);offset=start+size+size%2;}
const speech=Array.from({length:speechData.length/2},(_,i)=>speechData.readInt16LE(i*2)/32768);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const outputPcm=Buffer.alloc(24000*15*2);for(let i=0;i<outputPcm.length/2;i++)outputPcm.writeInt16LE(Math.round(Math.sin(i*2*Math.PI*220/24000)*1200),i*2);
const shortPcm=outputPcm.subarray(0,24000*2);
const speechPcm=Buffer.alloc(Math.floor(speech.length*24000/speechRate)*2);
for(let i=0;i<speechPcm.length/2;i++){
 const position=i*speechRate/24000,index=Math.floor(position),fraction=position-index;
 const sample=(1-fraction)*speech[index]+fraction*(speech[index+1]??0);
 speechPcm.writeInt16LE(Math.round(sample*32767),i*2);
}
const root=fileURLToPath(new URL('../',import.meta.url)),directory=await mkdtemp(path.join(tmpdir(),'authored-browser-'));
// AudioWorklet module fetches must reach a real HTTP server. Page.route does
// not reliably intercept this execution context and would hide asset failures.
const server=createServer(async(request,response)=>{
 const pathname=new URL(request.url,'http://127.0.0.1').pathname;
 if(!pathname.startsWith('/authored-built/')){response.writeHead(404);response.end();return;}
 const name=decodeURIComponent(pathname.slice('/authored-built/'.length))||'index.html';
 if(name.includes('..')){response.writeHead(404);response.end();return;}
 try{const bytes=await readFile(path.join(directory,'dist',name));response.writeHead(200,{'Content-Type':{'.html':'text/html','.js':'text/javascript','.webp':'image/webp','.svg':'image/svg+xml','.png':'image/png'}[path.extname(name)]||'application/octet-stream'});response.end(bytes);}
 catch{response.writeHead(404);response.end();}
});
let base,browser,script;
const eventually=async(check,label,timeout=15000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}assert.fail(label);};
const scopedVoice=(companion,region)=>({transport:'authored_dialogue_v1',streamed:true,policy_version:`2026-11-22-${companion}-authored-v1`,author_model:'gpt-6.1-sol',author_reasoning:'low',synthesis_model:'gpt-realtime-2.1-mini',...(region===undefined?{}:{invocation_region:region})});
const results=[],screens=[];const documentHeight=height=>height-105;
async function layout(page,state){
 const viewport=page.viewportSize();
 await page.evaluate(()=>{window.fixture.fonts=[...document.querySelectorAll('#live-call h1,#live-call h2,#live-call h3,#live-call p,#live-call button,#live-call span,#live-call small,#live-call label')].map(node=>({node,inline:node.style.fontSize}));});
 for(const size of [{width:390,height:844},{width:320,height:568}]){
  await page.setViewportSize(size);await page.evaluate(()=>{for(const {node,inline}of window.fixture.fonts)node.style.fontSize=inline;const sizes=window.fixture.fonts.map(({node})=>({node,size:parseFloat(getComputedStyle(node).fontSize)}));for(const{node,size}of sizes)node.style.fontSize=size*1.25+'px';document.querySelector('#live-call').scrollTop=0;});
  const file=`test-results/authored-${state}-${size.width}.png`;await page.screenshot({path:file,fullPage:true});
  const value=await page.evaluate(()=>{const box=id=>{const node=document.getElementById(id),r=node.getBoundingClientRect();return {y:r.y,bottom:r.bottom,visible:!!node.getClientRects().length,text:node.textContent};};const node=document.getElementById('manual-reply'),r=node.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);const live=document.getElementById('live-call');return{overflow:document.documentElement.scrollWidth>innerWidth,reply:box('manual-reply'),stop:box('stop-response'),end:box('end-call'),replyHit:hit===node||node.contains(hit),scrollable:live.scrollHeight>live.clientHeight};});
  screens.push({state,...size,textScale:1.25,screenshot:file,...value});assert.equal(value.overflow,false);assert(value.reply.visible&&value.reply.y>=0&&value.reply.bottom<=size.height&&value.replyHit,`${state} primary action visible ${size.width}`);assert(value.stop.visible&&value.stop.bottom<=value.end.y,'stop remains above hangup');
  if(size.width===320){
   if(await page.locator('.notice-dismiss').isVisible())await page.locator('.notice-dismiss').click();
   await page.evaluate(()=>{const live=document.getElementById('live-call');live.scrollTop=live.scrollHeight;});
   const secondary=await page.evaluate(()=>['#call-quick-help summary','.transcript-details summary'].map(selector=>{const node=document.querySelector(selector),r=node.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {selector,y:r.y,bottom:r.bottom,hit:hit===node||node.contains(hit)};}));
   for(const item of secondary)assert(item.y>=0&&item.bottom<documentHeight(size.height)&&item.hit,'help and transcript must be reachable by scrolling');
   const scrolled=`test-results/authored-${state}-scroll-320.png`;await page.screenshot({path:scrolled,fullPage:true});screens.push({state:'resume-scrolled',...size,textScale:1.25,screenshot:scrolled,secondary});
  }
 }
 await page.evaluate(()=>{for(const{node,inline}of window.fixture.fonts)node.style.fontSize=inline;});await page.setViewportSize(viewport);
}
async function budgetLayout(page){
 const originalViewport=page.viewportSize();
 const selectors='#live-call h1,#live-call p,#live-call button,#live-call span,#live-call small,#notice .notice-message';
 await page.evaluate(selectors=>{window.fixture.budgetFonts=[...document.querySelectorAll(selectors)].map(node=>({node,inline:node.style.fontSize}));},selectors);
 for(const size of [{width:390,height:844},{width:320,height:568}]){
  await page.setViewportSize(size);await page.evaluate(()=>{for(const{node,inline}of window.fixture.budgetFonts)node.style.fontSize=inline;const values=window.fixture.budgetFonts.map(({node})=>({node,size:parseFloat(getComputedStyle(node).fontSize)}));for(const{node,size}of values)node.style.fontSize=size*1.25+'px';document.getElementById('live-call').scrollTop=0;});
  const file=`test-results/authored-budget-${size.width}.png`;await page.screenshot({path:file,fullPage:true});
  const value=await page.evaluate(()=>{const node=document.getElementById('end-call'),r=node.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2),notice=document.getElementById('notice').getBoundingClientRect();return{overflow:document.documentElement.scrollWidth>innerWidth,end:{y:r.y,bottom:r.bottom,hit:hit===node||node.contains(hit),disabled:node.disabled},notice:{y:notice.y,bottom:notice.bottom,visible:!!document.getElementById('notice').getClientRects().length},status:document.getElementById('call-status').textContent};});
  assert.equal(value.overflow,false);assert(value.end.y>=0&&value.end.bottom<=size.height&&value.end.hit&&!value.end.disabled,'budget hangup remains visible');assert(value.notice.visible&&value.notice.y>=0&&value.notice.bottom<=value.end.y,'visible budget notice stays above hangup');screens.push({state:'budget',...size,textScale:1.25,screenshot:file,...value});
 }
 await page.evaluate(()=>{for(const{node,inline}of window.fixture.budgetFonts)node.style.fontSize=inline;});await page.setViewportSize(originalViewport);
}
async function setup({holdPolicy=false,holdRaw=false,holdOld=false,badManifest=false,short=false,weak=false,failPrune=0,budgetCode=null,recoveryFailures=0,keyedJuno=false,keyedCompanion=keyedJuno?'juno':null,advertiseOthers=false,invocationRegion,expectedRegion=null,networkFailure=false,playbackFailures=0,postTextFailure=false,echoRate=null}={}){
 const context=await browser.newContext({permissions:['microphone'],viewport:{width:390,height:844},reducedMotion:'reduce'});
 await context.addInitScript(({speech,speechRate,holdPolicy,instructions,weak,failPrune,postTextFailure,echoRate})=>{
  window.fixture={nodes:[],pcmEvents:[],detectors:[],messages:[],holdPolicy,instructions,weak,failPrune,nodeErrors:[],moduleErrors:[],audioContexts:[]};
  if(postTextFailure){
   const nativeFetch=window.fetch.bind(window);let intercepted=false;
   window.fetch=async(input,options)=>{
    const response=await nativeFetch(input,options),url=new URL(typeof input==='string'?input:input.url,location.href);
    if(intercepted||!url.pathname.endsWith('/coach/dialogue-response'))return response;intercepted=true;
    const frames=(await response.text()).trimEnd().split('\n'),encode=value=>new TextEncoder().encode(value+'\n');
    // Split this one synthetic HTTP response into actual native stream reads:
    // authored text first, then the server watchdog error, then late PCM.
    const stream=new ReadableStream({start(controller){
     controller.enqueue(encode(frames[0]));
     window.fixture.failSynthesis=()=>controller.enqueue(encode(frames[1]));
     window.fixture.releaseLateSynthesis=()=>{try{controller.enqueue(encode(frames.slice(2).join('\n')));controller.close();}catch{window.fixture.lateSynthesisRejected=true;}};
    },cancel(){window.fixture.synthesisStreamCancelled=true;}});
    return new Response(stream,{status:response.status,headers:response.headers});
   };
  }
  const NativeContext=window.AudioContext;window.AudioContext=new Proxy(NativeContext,{construct(Target,args){const context=Reflect.construct(Target,echoRate?[{...args[0],sampleRate:echoRate}]:args);window.fixture.audioContexts.push(context);const close=context.close.bind(context);context.close=()=>{if(window.fixture.trackAuthClose&&window.fixture.nodes.some(node=>node.context===context))sessionStorage.setItem('authored-auth-close-count',String(Number(sessionStorage.getItem('authored-auth-close-count')||0)+1));return close();};const add=context.audioWorklet.addModule.bind(context.audioWorklet);context.audioWorklet.addModule=(...params)=>add(...params).catch(error=>{window.fixture.moduleErrors.push({name:error.name,message:error.message,params});throw error;});return context;}});
  const NativeNode=window.AudioWorkletNode;window.AudioWorkletNode=new Proxy(NativeNode,{construct(Target,args){let node;try{node=Reflect.construct(Target,args);}catch(error){window.fixture.nodeErrors.push({name:error.name,message:error.message});throw error;}const fixtureNodeIndex=window.fixture.nodes.length;window.fixture.nodes.push(node);node.port.addEventListener('message',event=>window.fixture.pcmEvents.push({...event.data,fixtureNodeIndex,fixtureReceivedAt:performance.now()}));node.port.start();return node;}});
  if(weak)AudioContext.prototype.getOutputTimestamp=undefined;
  const create=AudioContext.prototype.createScriptProcessor;
  AudioContext.prototype.createScriptProcessor=function(...args){
   const node=create.apply(this,args);
   if(echoRate&&args[0]===1024&&args[1]===2){
    // Channel 1 receives native post-gain output. Replace only channel 0
    // with a controlled microphone signal containing two reflections.
    const rate=this.sampleRate,history=new Float32Array(Math.ceil(rate*.09)+2);
    const echo=window.fixture.echo={rate,enabled:false,referenceFrames:0,twoPathFrames:0};
    const delayed=position=>{
     if(position<0)return 0;
     const index=Math.floor(position),fraction=position-index;
     return history[index%history.length]*(1-fraction)+history[(index+1)%history.length]*fraction;
    };
    let frame=0;
    const nativeHandler=Object.getOwnPropertyDescriptor(ScriptProcessorNode.prototype,'onaudioprocess');
    Object.defineProperty(node,'onaudioprocess',{configurable:true,set(handler){
     nativeHandler.set.call(node,handler&&function(event){
      const mic=event.inputBuffer.getChannelData(0),ref=event.inputBuffer.getChannelData(1);
      for(let i=0;i<mic.length;i++,frame++){
       history[frame%history.length]=ref[i];
       if(Math.abs(ref[i])>.001)echo.referenceFrames++;
       const first=echo.enabled ? .25*delayed(frame-rate*.079) : 0;
       const second=echo.enabled ? .15*delayed(frame-rate*.09) : 0;
       if(Math.abs(first)>.0001&&Math.abs(second)>.0001)echo.twoPathFrames++;
       mic[i]=first+second;
      }
      handler.call(this,event);
     });
    }});
    return node;
   }
   let callback;Object.defineProperty(node,'onaudioprocess',{configurable:true,get:()=>callback,set:value=>{callback=value;}});window.fixture.detectors.push(node);return node;
  };
  window.feedLocalAudio=async()=>{const node=[...window.fixture.detectors].reverse().find(node=>typeof node.onaudioprocess==='function'&&node.context.state==='running');if(!node)throw Error('Missing local analyzer');const rate=node.context.sampleRate,size=1024;for(let offset=0;offset<rate*.7;offset+=size){const mic=new Float32Array(size),ref=new Float32Array(size),out=new Float32Array(size);for(let i=0;i<size;i++){const pos=(offset+i)*speechRate/rate,left=Math.floor(pos),fraction=pos-left;mic[i]=(speech[left]||0)+((speech[left+1]||0)-(speech[left]||0))*fraction;}node.onaudioprocess({inputBuffer:{numberOfChannels:2,getChannelData:index=>index===0?mic:ref},outputBuffer:{numberOfChannels:1,getChannelData:()=>out}});await new Promise(resolve=>setTimeout(resolve,20));}};
  window.RTCPeerConnection=class{
   constructor(){window.fixture.peer=this;this.connectionState='new';this.tracks=[];}
   addTrack(track){this.tracks.push(track);}
   emit(event){this.dc.onmessage?.({data:JSON.stringify(event)});}
   createDataChannel(){return this.dc={readyState:'open',send:raw=>{const event=JSON.parse(raw);window.fixture.messages.push(event);if(event.type==='session.update'&&event.session?.audio?.input?.turn_detection){const ack={type:'session.updated',session:{audio:{input:{turn_detection:event.session.audio.input.turn_detection}}}};if(window.fixture.holdPolicy)window.fixture.releasePolicy=()=>{window.fixture.holdPolicy=false;this.emit(ack);};else queueMicrotask(()=>this.emit(ack));}if(event.type==='conversation.item.delete')queueMicrotask(()=>{if(window.fixture.failPrune>0){window.fixture.failPrune--;this.emit({type:'error',error:{event_id:event.event_id,code:'delete_unavailable'}});}else this.emit({type:'conversation.item.deleted',item_id:event.item_id});});}};}
   async createOffer(){return{type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};}async setLocalDescription(){}
   async setRemoteDescription(){this.remote=new MediaStream([this.tracks[0].clone()]);this.ontrack?.({streams:[this.remote],track:this.remote.getAudioTracks()[0]});this.emit({type:'session.created',session:{instructions:window.fixture.instructions,audio:{input:{turn_detection:{type:'server_vad',create_response:true,interrupt_response:true}}}}});this.connectionState='connected';this.onconnectionstatechange?.();this.dc.onopen?.();}
   close(){this.connectionState='closed';this.dc.readyState='closed';this.remote?.getTracks().forEach(track=>track.stop());}
  };
 },{speech,speechRate,holdPolicy,instructions,weak,failPrune,postTextFailure,echoRate});
 const page=await context.newPage();page.setDefaultTimeout(15000);
 const sessions=[],saved=new Map(),turns=[],syntheses=[],responses=[],cancels=[],reports=[],contexts=[],errors=[],routeErrors=[],diagnostics=[],consoleErrors=[],requestedUrls=[];let generation=0,authorityGeneration=1,memoryRevision=0,releaseRaw,scopedDisabled=false;
 const rawAck=new Promise(resolve=>{releaseRaw=resolve;});if(!holdRaw)releaseRaw();
 const oldQueue={sessionId:randomUUID(),eventId:randomUUID(),requests:0,acknowledged:false,released:false};
 const oldAck=new Promise(resolve=>{oldQueue.release=()=>{oldQueue.released=true;resolve();};});if(!holdOld)oldQueue.release();
 if(holdOld)sessions.push({id:oldQueue.sessionId,user_id:uid,companion_id:'alex',scenario:'Synthetic older pending session',status:'ended',created_at:new Date(Date.now()-60000).toISOString(),ended_at:new Date(Date.now()-30000).toISOString()});
 const recovery={failures:recoveryFailures,holdNext:false,release:null};
 page.on('pageerror',error=>errors.push(error.message));page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});
 await page.route(project+'/**',async route=>{const request=route.request(),url=new URL(request.url()),body=request.postData()?request.postDataJSON():{};let data=[];
  try{
   requestedUrls.push(url.href);
   assert.equal(url.searchParams.get('forceFunctionRegion'),/\/coach\/dialogue-/.test(url.pathname)?expectedRegion:null,'only the selected companion authored endpoints retain their snapshotted region');
   assert.equal(request.headers()['x-region'],undefined,'query routing does not add a CORS header');
   if(url.pathname==='/auth/v1/user')data={id:uid};else if(url.pathname==='/auth/v1/settings')data={external:{google:false,kakao:false}};
   else if(url.pathname.endsWith('/coach/config'))data=keyedCompanion
    ?{voice_transport:'realtime_webrtc_v1',capabilities:{manual_turns_v1:true,realtime_streaming_v1:true,authored_dialogue_v1:false,authored_dialogue_stream_v1:false},companion_voice:{...(advertiseOthers?Object.fromEntries(['alex','mia','juno'].filter(id=>id!==keyedCompanion).map(id=>[id,scopedVoice(id,'eu-west-1')])):{}),[keyedCompanion]:scopedVoice(keyedCompanion,invocationRegion)}}
    :scopedDisabled?{voice_transport:'realtime_webrtc_v1',capabilities:{manual_turns_v1:true,realtime_streaming_v1:true,authored_dialogue_v1:false,authored_dialogue_stream_v1:false}}
    :{capabilities:{manual_turns_v1:true,authored_dialogue_v1:true,authored_dialogue_stream_v1:true}};
   else if(url.pathname.endsWith('/coach/voice'))throw Error('Selected authored calls must not silently fall back to direct realtime.');
   else if(url.pathname.endsWith('/coach/memory'))data={memories:[]};else if(url.pathname.endsWith('/coach/memory-prepare'))data={status:'unavailable'};
   else if(url.pathname.endsWith('/coach/dialogue-context')){contexts.push(body);if(body.reset&&recovery.failures>0){recovery.failures--;return route.fulfill({status:503,json:{error:{code:'UPSTREAM_UNAVAILABLE',message:'Synthetic authority refresh failure.'}}});}if(body.reset&&recovery.holdNext){recovery.holdNext=false;await new Promise(resolve=>{recovery.release=resolve;});}if(body.omitLearningContext){authorityGeneration++;memoryRevision=null;}data={protocol,callEpoch:body.callEpoch,authorityGeneration,generation,memoryRevision,memoryMode:body.omitLearningContext?'omitted':'included',companionId:sessions[0].companion_id};}
   else if(url.pathname.endsWith('/coach/dialogue-voice')){assert.equal(body.protocol,protocol);data={sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',voice_instructions:instructions,opening_instructions:instructions,memory_revision:null,voice_policy_version:'asr-fixture',audio_policy:{turn_control:'manual_turns_v1',turn_detection:policy,expected_noise_reduction:'far_field',microphone_mode:'unknown'}};}
   else if(url.pathname.endsWith('/coach/dialogue-response')){
    responses.push(structuredClone(body));if(networkFailure)return route.abort('failed');assert.equal(body.expectedGeneration,generation);for(const id of [...body.currentUserEventIds,...body.acceptedHistoryEventIds])assert(saved.has(id));
    for(const id of body.acceptedHistoryEventIds)if(saved.get(id)?.speaker==='user')assert(turns.some(turn=>turn.currentUserEventIds.includes(id)),'user history requires an earlier writer admission, not only raw-save acknowledgement');
    turns.push(structuredClone(body));if(budgetCode&&turns.length>=2)return route.fulfill({status:429,json:{error:{code:budgetCode,message:'Synthetic budget exhausted.'}}});
    generation++;const id=randomUUID(),text='Synthetic authored reply with its own perspective.';
    const owner={scope:project+'|'+uid,sessionId:body.sessionId,companionId:sessions[0].companion_id,callEpoch:body.callEpoch,turnNonce:body.turnNonce,turnId:randomUUID(),assistantEventId:id,authorityGeneration:body.authorityGeneration,expectedMemoryRevision:body.expectedMemoryRevision,playbackEpoch:body.playbackEpoch};
    const assistantEvent={id,session_id:body.sessionId,event_key:'authored:'+body.turnNonce,speaker:'assistant',text,occurred_at:new Date().toISOString(),storage:'server'};saved.set(id,assistantEvent);
    const written={protocol,owner,generation,text,textSha256:digest(text),assistantEvent};
    const pcm=echoRate?speechPcm:short?shortPcm:outputPcm;
    syntheses.push({protocol,owner:structuredClone(owner),generation});
    const audio={manifest:{version:'verified-pcm-candidate-v1',owner,textSha256:digest(text),pcmSha256:badManifest?'0'.repeat(64):digest(pcm),format:'pcm_s16le',sampleRate:24000,channels:1,sourceFrames:pcm.length/2,byteLength:pcm.length,synthesisId:randomUUID(),transcriptVerification:{status:'matched',policyVersion:'lexical-fidelity-v1',approvedTextSha256:digest(text)},synthesisSpeed:.85},pcmBase64:pcm.toString('base64')};
    return route.fulfill({status:200,headers:{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store'},body:[{type:'text',result:written},...(postTextFailure&&responses.length===1?[{type:'error',error:{code:'SYNTHESIS_UNAVAILABLE',message:'Synthetic reader stopped making progress.'}}]:[]),{type:'audio',result:audio},{type:'done',timings:{totalMs:2,authorMs:1,synthesisMs:1}}].map(frame=>JSON.stringify(frame)+'\n').join('')});
   }
   else if(url.pathname.endsWith('/coach/dialogue-turn')||url.pathname.endsWith('/coach/dialogue-synthesis'))throw Error('Stream-capable client must not fall back to split generation requests.');
   else if(url.pathname.endsWith('/coach/dialogue-cancel')){cancels.push(body);generation++;data={protocol,...body,cancelled:true,status:'cancelled',generation};}
   else if(url.pathname.endsWith('/coach/dialogue-playback')){const written=turns.find(turn=>turn.turnNonce===body.owner.turnNonce);assert(written);const sources=new Set([...written.currentUserEventIds,...written.acceptedHistoryEventIds]);assert(body.qualifiedUserEventIds.every(id=>sources.has(id)),'playback caller IDs must belong to the writer source tuple');reports.push(structuredClone(body));if(playbackFailures-->0)return route.fulfill({status:503,json:{error:{code:'UPSTREAM_UNAVAILABLE',message:'Synthetic playback ACK failure.'}}});data={protocol,owner:body.owner,generation:body.generation,receiptId:body.receiptId,status:'recorded',reason:null};}
   else if(url.pathname.endsWith('/rpc/finish_session')){data=sessions.find(session=>session.id===body.p_session_id);data.status='ended';data.ended_at=new Date().toISOString();}
   else if(url.pathname.endsWith('/coach/review'))return route.fulfill({status:503,json:{error:{code:'UPSTREAM_UNAVAILABLE',message:'No model output in fixture.'}}});
   else if(url.pathname.endsWith('/rpc/append_events')){if(body.p_session_id===oldQueue.sessionId){oldQueue.requests++;await oldAck;oldQueue.acknowledged=true;}else await rawAck;for(const event of body.p_events)saved.set(event.id,{...event,session_id:body.p_session_id});data={inserted:body.p_events.length,event_ids:body.p_events.map(event=>event.id)};}
   else if(url.pathname.endsWith('/rpc/record_call_diagnostics')){diagnostics.push(...body.p_events);data={event_ids:(body.p_events||[]).map(row=>row.event_id)};}
   else if(url.pathname.endsWith('/rpc/learning_snapshot'))data={items:[],recommended_item_ids:[],next_plan:null,feedback:[]};
   else if(url.pathname.endsWith('/rpc/learning_enhancement_snapshot'))data={reviews:[],schedules:[],recalls:[],usage:[],weekly_goals:[],imports:[],personalized_item_ids:[],recommendation_reasons:{}};
   else if(url.pathname.endsWith('/rpc/learning_record_event'))data={saved:true};
   else if(url.pathname==='/rest/v1/sessions'){if(request.method()==='POST'){const row={...body,status:'active',created_at:new Date().toISOString()};sessions.unshift(row);data=[row];}else data=sessions;}
   else if(url.pathname==='/rest/v1/transcript_events')data=[...saved.values()].map(row=>({...row,timestamp:row.occurred_at}));
   await route.fulfill({json:data,headers:Array.isArray(data)?{'Content-Range':`0-${Math.max(0,data.length-1)}/${data.length}`,'Access-Control-Expose-Headers':'Content-Range'}:{}});
  }catch(error){routeErrors.push(error.stack);await route.fulfill({status:500,json:{message:'Fixture failed'}});}
 });
 await page.goto(base+'/authored-built/',{waitUntil:'domcontentloaded'});await page.evaluate(({project,uid})=>localStorage.setItem('loop.auth:'+project,JSON.stringify({access_token:'fixture-jwt',refresh_token:'fixture-refresh',expires_at:Math.floor(Date.now()/1000)+3600,user:{id:uid}})),{project,uid});await page.reload({waitUntil:'domcontentloaded'});await page.locator('#workspace').waitFor({state:'visible'});
 if(holdOld){
  const row={id:oldQueue.eventId,scope:project+'|'+uid,sessionId:oldQueue.sessionId,event:{id:oldQueue.eventId,event_key:'user:older-pending:0',speaker:'user',text:'A synthetic earlier source awaiting its original ACK.',occurred_at:new Date(Date.now()-45000).toISOString()}};
  await page.evaluate(async row=>{const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('loop-outbox-v1',1);request.onupgradeneeded=()=>request.result.createObjectStore('pending',{keyPath:'id'});request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});try{await new Promise((resolve,reject)=>{const tx=db.transaction('pending','readwrite');tx.objectStore('pending').put(row);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}finally{db.close();}window.dispatchEvent(new Event('online'));},row);
  await eventually(()=>oldQueue.requests===1,'older session append is held before current call');
 }
 if(keyedCompanion)await page.locator(`[data-companion="${keyedCompanion}"]`).click();
 await page.locator('#start-call').click();
 const emit=event=>page.evaluate(event=>window.fixture.peer.emit(event),event),local=()=>page.evaluate(()=>window.feedLocalAudio());
 const input=async(id,transcript,failed=false)=>{await emit({type:'input_audio_buffer.speech_stopped',item_id:id});await emit({type:'input_audio_buffer.committed',item_id:id});await emit(failed?{type:'conversation.item.input_audio_transcription.failed',item_id:id,error:{code:'fixture_failure'}}:{type:'conversation.item.input_audio_transcription.completed',item_id:id,transcript});};
 return {context,page,sessions,saved,turns,syntheses,responses,cancels,reports,contexts,errors,routeErrors,diagnostics,consoleErrors,requestedUrls,releaseRaw,emit,local,input,recovery,oldQueue,disableJuno:()=>{keyedCompanion=null;scopedDisabled=true;}};
}
try{
 // Bind first so the exact Worklet CSP/build URL uses the OS-assigned port.
 await new Promise((resolve,reject)=>{server.once('error',error=>reject(Error(`Authored fixture HTTP server failed (${error.code||error.name}).`,{cause:error})));server.listen(0,'127.0.0.1',resolve);});
 const address=server.address();assert(address&&typeof address==='object'&&Number.isInteger(address.port)&&address.port>0,'actual fixture listener port required');
 base=`http://127.0.0.1:${address.port}`;
 await Promise.all(['web','src','scripts'].map(name=>cp(path.join(root,name),path.join(directory,name),{recursive:true})));
await cp(path.join(root,'package.json'),path.join(directory,'package.json'));await symlink(path.join(root,'node_modules'),path.join(directory,'node_modules'),'dir');
execFileSync('npm',['run','build','--','--require-config'],{cwd:directory,stdio:'pipe',env:{...process.env,BUILD_SITE_URL:base+'/authored-built/',PUBLIC_SUPABASE_URL:project,PUBLIC_SUPABASE_KEY:'sb_publishable_fixture',GITHUB_SHA:'',CI_COMMIT_SHA:'',VERCEL_GIT_COMMIT_SHA:'',BUILD_SOURCEVERSION:''}});
const html=await readFile(path.join(directory,'dist/index.html'),'utf8');script=html.match(/src="(assets\/app\.[a-f0-9]{12}\.js)" integrity="sha256-([^"]+)"/);
assert(script);assert.equal(createHash('sha256').update(await readFile(path.join(directory,'dist',script[1]))).digest('base64'),script[2]);
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--enable-unsafe-swiftshader','--use-angle=swiftshader','--autoplay-policy=no-user-gesture-required']});
 await mkdir('test-results',{recursive:true});
 const f=await setup({holdPolicy:true,holdRaw:true,holdOld:true,failPrune:1,keyedJuno:true,invocationRegion:'ap-northeast-1',expectedRegion:'ap-northeast-1'});
 await eventually(()=>f.page.evaluate(()=>!!window.fixture.releasePolicy),'policy command sent');assert.equal(f.turns.length,0);assert.equal(await f.page.locator('#call-timer').textContent(),'00:00');
 await f.page.evaluate(()=>window.fixture.releasePolicy());try{await eventually(()=>f.page.evaluate(()=>window.fixture.pcmEvents.some(event=>event.kind==='started')),'native authored PCM starts');}catch(error){console.error(JSON.stringify({turns:f.turns,syntheses:f.syntheses,cancels:f.cancels,contexts:f.contexts,errors:f.errors,routeErrors:f.routeErrors,diagnostics:f.diagnostics,consoleErrors:f.consoleErrors,view:await f.page.evaluate(()=>({status:document.getElementById('call-status').textContent,notice:document.getElementById('notice').textContent,events:window.fixture.pcmEvents,messages:window.fixture.messages,contexts:window.fixture.audioContexts.map(context=>context.state),nodeErrors:window.fixture.nodeErrors,moduleErrors:window.fixture.moduleErrors,body:document.body.dataset}))},null,2));throw error;}
 assert.equal(f.sessions[0].companion_id,'juno');assert.equal(await f.page.evaluate(()=>window.fixture.nodes.some(node=>node instanceof AudioWorkletNode)),true,'Juno scoped routing uses the native verified PCM worklet');
 assert.equal(f.turns.length,1);assert.equal(f.turns[0].purpose,'startup');assert.deepEqual(f.turns[0].currentUserEventIds,[]);
 assert.equal(f.responses.length,1,'startup uses one combined response HTTP request');assert.equal(f.oldQueue.requests,1);assert.equal(f.oldQueue.acknowledged,false,'startup never joins the unrelated held append ACK');
 assert.equal(await f.page.evaluate(()=>window.fixture.messages.filter(event=>event.type==='response.create').length),0);assert.equal(await f.page.evaluate(()=>document.getElementById('remote-audio').srcObject),null);
 results.push({case:'Juno scoped transport overrides global realtime, native PCM respects policy ACK and bypasses unrelated pending save',passed:true});
 await f.emit({type:'input_audio_buffer.speech_started',item_id:'noise'});await f.local();await eventually(()=>f.page.evaluate(()=>window.fixture.pcmEvents.some(event=>event.kind==='pause_applied')),'qualified candidate pauses');
 const before=await f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='pause_applied').at(-1).cursor);
 await f.input('noise','');await eventually(()=>f.page.evaluate(()=>window.fixture.pcmEvents.some(event=>event.kind==='resume_applied')),'empty ASR resumes same PCM');
 const resumed=await f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='resume_applied').at(-1).cursor);assert.equal(resumed.sourceFrame,before.sourceFrame);assert.equal(resumed.phaseNumerator,before.phaseNumerator);assert.equal(f.syntheses.length,1);assert.equal(f.cancels.length,0);assert(!/다시 연결|확인하지 못/.test(await f.page.locator('#call-status').textContent()),'optional ASR buffer cleanup failure cannot block the reply');
 results.push({case:'empty ASR resumes exact cursor without generation',passed:true});
 await f.emit({type:'input_audio_buffer.speech_started',item_id:'uncertain'});await f.local();await f.input('uncertain','',true);
 await eventually(()=>f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='resume_applied').length>=2),'failed ASR releases the paused cursor automatically');
 assert.equal(await f.page.locator('#manual-reply').isVisible(),false);assert.equal(f.syntheses.length,1);assert.equal(f.cancels.length,0);
 results.push({case:'failed ASR releases the same PCM automatically',passed:true});
 await f.page.evaluate(()=>window.fixture.nodes.at(-1).context.suspend());
 await eventually(async()=>await f.page.locator('#manual-reply').textContent()==='이어 듣기','suspended output context offers explicit resume');await layout(f.page,'resume');
 await f.page.locator('#manual-reply').click();await eventually(()=>f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='resume_applied').length>=3),'gesture resumes suspended output');
 assert.equal(f.syntheses.length,1);results.push({case:'suspended audio context explicit same-buffer resume',passed:true});
 await f.emit({type:'input_audio_buffer.speech_started',item_id:'real-user'});await f.local();await f.input('real-user','A current synthetic caller thought.');await eventually(()=>f.cancels.length===1,'real speech cancels old output');await new Promise(resolve=>setTimeout(resolve,150));assert.equal(f.turns.length,1,'raw server ACK must precede writer');
 const startupTrace=()=>f.diagnostics.find(row=>row.code==='AUTHORED_LIFECYCLE'&&row.latency_context?.turn_key===f.turns[0].turnNonce);
 await eventually(startupTrace,'native authored lifecycle reaches the account diagnostics RPC');
 const {session_id:observedSession,latency_context:observed}=startupTrace();
 assert.equal(observedSession,f.sessions[0].id);assert.equal(observed.outcome,'cancelled_locally');assert.equal(observed.reason,'accepted_turn');assert.equal(observed.cancel_status,'cancelled');
 assert(observed.audio_received_ms<=observed.first_audio_ms&&observed.first_audio_ms<=observed.terminal_ms&&observed.terminal_ms<=observed.cancel_ack_ms);
 assert(observed.source_frame>0&&observed.context_sample_rate>0);
 assert(observed.transitions.some(step=>step.kind==='context_interrupted'&&step.context_state==='suspended'));
 assert(observed.transitions.some(step=>step.kind==='resume_applied'&&step.context_state==='running'));
 assert(!JSON.stringify(observed).includes('real-user'));
 await f.emit({type:'input_audio_buffer.speech_started',item_id:'continued-user'});await f.local();await f.input('continued-user','And this is the rest of my question.');await eventually(()=>f.cancels.length===2,'continuing caller speech cancels the request still waiting for its raw ACK');
 assert.equal(f.turns.length,1,'neither caller fragment has entered the writer history yet');f.releaseRaw();await eventually(()=>f.turns.length===2,'both saved caller fragments receive one reply');assert.equal(f.turns[1].purpose,'reply');assert.equal(f.turns[1].currentUserEventIds.length,2);assert.equal(f.turns[1].acceptedHistoryEventIds.length,0,'unadmitted caller fragments and cancelled AI text cannot enter writer history');
 assert.deepEqual(f.turns[1].currentUserEventIds.map(id=>f.saved.get(id).text),['A current synthetic caller thought.','And this is the rest of my question.']);
 assert.equal(f.oldQueue.acknowledged,false,'current saved source and reply proceed before unrelated old-session ACK');assert.equal(f.responses.length,2);
 f.oldQueue.release();await eventually(()=>f.oldQueue.acknowledged,'older source is eventually ACKed without blocking current reply');assert(f.saved.has(f.oldQueue.eventId),'priority isolation retains and later saves the older source');
 await eventually(()=>f.page.evaluate(()=>window.fixture.messages.some(event=>event.type==='conversation.item.delete'&&event.item_id==='real-user')),'saved caller provider buffer pruned');
 const priorUser=f.turns[1].currentUserEventIds[0];
 await f.emit({type:'input_audio_buffer.speech_started',item_id:'after-prune'});await f.local();const priorNodeCount=await f.page.evaluate(()=>window.fixture.nodes.length);await f.input('after-prune','Another current caller thought after transient buffer pruning.');await eventually(()=>f.turns.length===3,'later writer can use saved source after provider pruning');assert(f.turns[2].acceptedHistoryEventIds.includes(priorUser),'server-backed qualified caller survives transient provider deletion');
 // The writer HTTP receipt precedes native load/start. Test active-playback
 // teardown only after this new owned source starts, so an earlier queued
 // started receipt is not misclassified as post-pagehide revival.
 await eventually(()=>f.page.evaluate(count=>{const fixture=window.fixture;return fixture.nodes.length>count&&fixture.pcmEvents.some(event=>event.kind==='started'&&event.fixtureNodeIndex===fixture.nodes.length-1);},priorNodeCount),'latest owned source starts before page lifecycle teardown');
 assert.equal(f.reports.length,0,'interrupted output has no completed playback report');
 results.push({case:'accepted speech cancellation, raw ACK and transient provider pruning',passed:true});assert.deepEqual(f.errors,[]);assert.deepEqual(f.routeErrors,[]);
 const starts=await f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length);
 await f.page.evaluate(()=>{window.fixture.hiddenAt=performance.now();window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});
 if(await f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length)!==starts)console.error(JSON.stringify(await f.page.evaluate(()=>({stage:'lifecycle receipt mismatch',hiddenAt:window.fixture.hiddenAt,nodes:window.fixture.nodes.length,receipts:window.fixture.pcmEvents.filter(event=>['started','loaded'].includes(event.kind))}))));
 assert.equal(await f.page.locator('#mute-call').isDisabled(),true);assert.equal(await f.page.locator('#manual-reply').textContent(),'대화 다시 연결');assert.equal(await f.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),starts);
 results.push({case:'page lifecycle cannot revive old playback or microphone',passed:true});
 await Promise.all([f.page.waitForEvent('domcontentloaded'),f.page.evaluate(project=>{sessionStorage.setItem('authored-auth-close-count','0');window.fixture.trackAuthClose=true;localStorage.removeItem('loop.auth:'+project);const channel=new BroadcastChannel('loop.auth:'+project);channel.postMessage({event:'SIGNED_OUT',session:null});setTimeout(()=>channel.close(),1000);},project)]);
 assert(Number(await f.page.evaluate(()=>sessionStorage.getItem('authored-auth-close-count')))>=1,'account transition closes native playback before reload');
 results.push({case:'real SDK cross-tab signout closes owned audio before reload',passed:true});await f.context.close();
 for(const companion of ['alex','mia']){
  const scoped=await setup({short:true,keyedCompanion:companion,advertiseOthers:true,invocationRegion:'ap-northeast-1',expectedRegion:'ap-northeast-1'});
  await eventually(()=>scoped.reports.length===1,`${companion} scoped startup reaches native playback and receipt`);
  assert.equal(scoped.sessions[0].companion_id,companion);assert.equal(scoped.contexts[0].omitLearningContext,companion==='mia');assert.equal(scoped.turns[0].omitLearningContext,companion==='mia');assert.equal(scoped.turns[0].expectedMemoryRevision,companion==='mia'?null:0);
  if(companion==='mia')assert.equal(scoped.sessions[0].scenario,MIA_ROLEPLAY_SCENARIO);else assert.notEqual(scoped.sessions[0].scenario,MIA_ROLEPLAY_SCENARIO);
  assert.equal(scoped.turns[0].purpose,'startup');assert(scoped.reports.every(value=>value.owner.companionId===companion));assert.equal(await scoped.page.evaluate(()=>window.fixture.messages.filter(event=>event.type==='response.create').length),0);assert.equal(await scoped.page.evaluate(()=>document.getElementById('remote-audio').srcObject),null);
  const screenshot=`test-results/authored-scoped-${companion}-390.png`;await scoped.page.screenshot({path:screenshot,fullPage:true});screens.push({state:`scoped-${companion}`,width:390,height:844,screenshot});
  await scoped.emit({type:'input_audio_buffer.speech_started',item_id:companion+'-saved-caller'});await scoped.local();await scoped.input(companion+'-saved-caller',companion==='mia'?"You are a receptionist. I cannot find my reservation.":"How can I say that I changed my mind politely?");
  await eventually(()=>scoped.reports.length===2,`${companion} saved caller speech gets a distinct verified reply`);
  assert.equal(scoped.responses.length,2);assert.equal(scoped.responses[1].currentUserEventIds.length,1);assert.equal(scoped.responses[1].omitLearningContext,companion==='mia');assert(scoped.responses[1].acceptedHistoryEventIds.includes(scoped.reports[0].owner.assistantEventId),'only completed startup playback enters the next history');assert(scoped.reports.every(value=>value.owner.companionId===companion));
  await scoped.page.locator('#end-call').click();await eventually(()=>scoped.sessions[0].status==='ended',`${companion} scoped call ends`);assert.deepEqual(scoped.routeErrors,[]);assert.deepEqual(scoped.errors,[]);await scoped.context.close();results.push({case:`${companion} uses its own scoped transport and memory mode through startup, saved speech, native playback and end`,passed:true});
 }
 const switched=await setup({keyedJuno:true,holdPolicy:true,invocationRegion:'ap-northeast-1',expectedRegion:'ap-northeast-1'});await eventually(()=>switched.page.evaluate(()=>!!window.fixture.releasePolicy),'Juno policy acknowledgement is held while connecting');
 assert.equal(switched.sessions[0].companion_id,'juno');
 await switched.page.locator('#cancel-connection').click();await switched.page.locator('[data-companion="mia"]').click();
 await switched.page.evaluate(()=>window.fixture.releasePolicy());await new Promise(resolve=>setTimeout(resolve,250));
 assert.equal(switched.turns.length,0,'late Juno policy ACK cannot start a reply after switching to Mia');assert.equal(await switched.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),0);assert.equal(await switched.page.locator('[data-companion="mia"]').getAttribute('aria-pressed'),'true');
 await eventually(()=>switched.sessions[0].status==='ended','cancelled Juno session is closed');assert.deepEqual(switched.errors,[]);assert.deepEqual(switched.routeErrors,[]);await switched.context.close();results.push({case:'cancelled Juno connection and card switch ignore late authored completion',passed:true});
 const network=await setup({keyedJuno:true,invocationRegion:'ap-northeast-1',expectedRegion:'ap-northeast-1',networkFailure:true});
 await eventually(async()=>await network.page.locator('#manual-reply').textContent()==='대화 다시 연결','regional network failure offers explicit recovery');await new Promise(resolve=>setTimeout(resolve,350));
 assert.equal(network.responses.length,1,'generation network failure cannot automatically retry in this or another region');assert.equal(network.turns.length,0);assert.equal(await network.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),0);assert.deepEqual(network.routeErrors,[]);assert.deepEqual(network.errors,[]);await network.context.close();results.push({case:'regional generation failure never retries or falls back automatically',passed:true});
 const stalled=await setup({keyedJuno:true,short:true,postTextFailure:true});await eventually(()=>stalled.saved.size===1,'watchdog fixture preserves its authored text before synthesis fails');const failedText=[...stalled.saved.values()][0];
 await eventually(async()=>await stalled.page.locator(`#transcript [data-id="${failedText.id}"]`).count()===1,'canonical text reaches the application before the delayed stream error');assert.equal(stalled.reports.length,0);assert.equal(await stalled.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),0);
 await stalled.page.evaluate(()=>window.fixture.failSynthesis());await eventually(async()=>await stalled.page.locator('#manual-reply').textContent()==='대화 다시 연결','post-text synthesis failure exposes explicit recovery');
 assert.equal(await stalled.page.evaluate(()=>window.fixture.peer.tracks.every(track=>!track.enabled)),true);assert.equal(await stalled.page.locator('#end-call').isEnabled(),true);assert.equal(await stalled.page.locator('#mute-call').isDisabled(),true);assert.equal(await stalled.page.locator('#hint-call').isDisabled(),true);assert.equal(await stalled.page.evaluate(()=>window.fixture.synthesisStreamCancelled),true);
 await stalled.page.locator('#manual-reply').click();await eventually(()=>stalled.contexts.length===2&&stalled.page.evaluate(()=>window.fixture.peer.tracks.every(track=>track.enabled)),'explicit recovery obtains fresh authority and re-enables microphone');assert.equal(stalled.contexts[1].reset,true);assert.equal(stalled.responses.length,1,'neither failure nor recovery automatically regenerates the reply');
 await stalled.page.evaluate(()=>window.fixture.releaseLateSynthesis());await new Promise(resolve=>setTimeout(resolve,150));assert.equal(await stalled.page.evaluate(()=>window.fixture.lateSynthesisRejected),true,'cancelled native stream rejects late audio and done frames even after recovery');assert.equal(await stalled.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),0);assert.equal(stalled.reports.length,0);
 await stalled.emit({type:'input_audio_buffer.speech_started',item_id:'after-reader-stall'});await stalled.local();await stalled.input('after-reader-stall','A fresh caller thought after explicitly reconnecting.');await eventually(()=>stalled.responses.length===2&&stalled.page.evaluate(()=>window.fixture.pcmEvents.some(event=>event.kind==='started')),'only fresh saved speech receives new native PCM');
 assert(!stalled.responses[1].acceptedHistoryEventIds.includes(failedText.id),'unplayed authored text cannot enter the next qualified history');assert.equal(stalled.responses[1].pendingPlaybackReports?.length||0,0);assert.equal(stalled.responses[1].currentUserEventIds.length,1);assert(stalled.saved.has(failedText.id),'failure retains the original text without fabricating playback');assert(!stalled.reports.some(report=>report.owner.assistantEventId===failedText.id));
 await stalled.page.locator('#end-call').click();await eventually(()=>stalled.sessions[0].status==='ended','the recovered call can still end normally');assert.deepEqual(stalled.routeErrors,[]);assert.deepEqual(stalled.errors,[]);await stalled.context.close();results.push({case:'post-text synthesis error blocks PCM and history, cancels late frames, and requires explicit recovery before fresh speech',passed:true});
 const bad=await setup({badManifest:true,recoveryFailures:1,keyedJuno:true});await eventually(async()=>await bad.page.locator('#manual-reply').textContent()==='대화 다시 연결','manifest mismatch recovery');assert.equal(await bad.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),0);assert.equal(bad.reports.length,0);
 const failureCopy='답변을 준비하지 못했어요. 대화를 다시 연결하거나 통화를 마쳐 주세요.';
 assert.equal(await bad.page.locator('#notice .notice-message').textContent(),failureCopy);
 await bad.page.locator('#manual-reply').click();await eventually(async()=>bad.contexts.length===2&&!await bad.page.locator('#manual-reply').isDisabled(),'failed authority refresh settles');
 assert.equal(await bad.page.locator('#notice .notice-message').textContent(),failureCopy,'failed recovery keeps its warning');
 await bad.page.evaluate(()=>window.fixture.peer.onconnectionstatechange());
 assert.equal(await bad.page.locator('#notice .notice-message').textContent(),failureCopy,'redundant connected event is not a successful authority recovery');assert.equal(await bad.page.evaluate(()=>window.fixture.peer.tracks.every(track=>!track.enabled)),true);
 await bad.page.locator('#manual-reply').click();await eventually(()=>bad.contexts.length===3&&bad.page.evaluate(()=>window.fixture.peer.tracks.every(track=>track.enabled)),'fresh authority restores microphone');
 assert.equal(await bad.page.locator('#notice').isVisible(),false,'the recovered failure warning clears immediately at fresh authority, not six seconds later');assert.equal(bad.contexts[2].omitLearningContext,true);assert.equal(bad.contexts[2].reset,true);assert.equal(Object.hasOwn(bad.contexts[0],'reset'),false);assert.equal(bad.turns.length,1,'refresh cannot automatically re-generate greeting');
 // A new failure gets its own notice. While its recovery is awaiting an ACK,
 // queued ASR can raise a newer, unrelated missing-record warning.
 await bad.emit({type:'input_audio_buffer.speech_started',item_id:'new-failed-reply'});await bad.local();await bad.input('new-failed-reply','A synthetic caller thought before another invalid clip.');
 await eventually(async()=>await bad.page.locator('#manual-reply').textContent()==='대화 다시 연결'&&await bad.page.locator('#notice .notice-message').textContent()===failureCopy,'second owned failure warning');
 bad.recovery.holdNext=true;await bad.page.locator('#manual-reply').click();await eventually(()=>typeof bad.recovery.release==='function','recovery ACK held');
 await bad.emit({type:'conversation.item.input_audio_transcription.failed',item_id:'late-missing-asr',error:{code:'fixture_failure'}});
 const newerCopy='일부 발화의 전사에 실패했습니다. 해당 발화는 기록되지 않았습니다.';assert.equal(await bad.page.locator('#notice .notice-message').textContent(),newerCopy);
 bad.recovery.release();await eventually(()=>bad.page.evaluate(()=>window.fixture.peer.tracks.every(track=>track.enabled)),'recovery with newer warning succeeds');assert.equal(await bad.page.locator('#notice .notice-message').textContent(),newerCopy,'successful recovery cannot erase a newer ASR warning');
 await bad.page.evaluate(()=>window.fixture.peer.onconnectionstatechange());assert.equal(await bad.page.locator('#notice .notice-message').textContent(),newerCopy,'redundant connected event preserves a newer ASR warning');
 assert.equal(bad.turns.length,2,'recovery never replays or retries either failed reply');
 await bad.page.evaluate(()=>{const peer=window.fixture.peer;peer.connectionState='disconnected';peer.onconnectionstatechange();});
 await bad.emit({type:'conversation.item.input_audio_transcription.failed',item_id:'late-reconnect-asr',error:{code:'fixture_failure'}});
 await bad.page.evaluate(()=>{const peer=window.fixture.peer;peer.connectionState='connected';peer.onconnectionstatechange();});
 assert.equal(await bad.page.locator('#notice .notice-message').textContent(),newerCopy,'connected cannot erase a newer warning that replaced its own transport notice');
 await bad.page.evaluate(()=>{const peer=window.fixture.peer;peer.connectionState='disconnected';peer.onconnectionstatechange();peer.connectionState='connected';peer.onconnectionstatechange();});
 assert.equal(await bad.page.evaluate(()=>window.fixture.peer.tracks.every(track=>!track.enabled)),true,'RTC reconnect cannot bypass retired writer authority');assert.equal(await bad.page.locator('#notice').isVisible(),false,'connected clears only its own transport reconnect notice');
 assert.equal(await bad.page.locator('#mute-call').isDisabled(),true,'mute cannot bypass writer recovery');
 assert.equal(bad.turns.length,2);assert.deepEqual(bad.errors,[]);assert.deepEqual(bad.routeErrors,[]);await bad.context.close();results.push({case:'bad PCM recovery clears only its own notice after fresh authority',passed:true});
 const strong=await setup({short:true});await eventually(()=>strong.reports.length===1,'real output-position playback report',20000);assert.equal(strong.reports[0].qualifiedUserEventIds.length,0);assert.equal(strong.turns.length,1);assert.deepEqual(strong.errors,[]);assert.deepEqual(strong.routeErrors,[]);await strong.context.close();results.push({case:'native output timestamp permits strong report',passed:true});
 for(const rate of [44100,48000]){
  const fixture=await setup({echoRate:rate,keyedJuno:true});
  await fixture.page.waitForFunction(()=>window.fixture.echo?.referenceFrames>3000);
  await fixture.page.evaluate(()=>{window.fixture.echo.enabled=true;});
  for(const [index,text] of ['Hey','Yep','My'].entries()){
   const id='echo-'+index;
   await fixture.emit({type:'input_audio_buffer.speech_started',item_id:id});
   await fixture.page.waitForTimeout(380);
   await fixture.input(id,text);
   await eventually(()=>[...fixture.saved.values()].filter(row=>row.speaker==='user'&&row.text===text).length===1,'raw echo ASR persists exactly once');
  }
  await eventually(()=>fixture.reports.length===1,'native startup completion survives echo');
  const {echo,pcmEvents}=await fixture.page.evaluate(()=>({echo:window.fixture.echo,pcmEvents:window.fixture.pcmEvents}));
  assert.equal(echo.rate,rate);
  assert(echo.twoPathFrames>3500,'the native graph delivered both synthetic reflections');
  assert.equal(fixture.cancels.length,0,'echo must not cancel the active reply');
  assert.equal(fixture.responses.length,1,'echo must not create any replacement reply');
  assert(!pcmEvents.some(event=>event.kind==='pause_applied'),'echo must not pause native output');
  assert.equal(pcmEvents.find(event=>event.kind==='render_drained')?.sourceFrames,speechPcm.length/2);
  assert.equal(fixture.reports[0].owner.turnNonce,fixture.responses[0].turnNonce);
  assert.deepEqual(fixture.errors,[]);assert.deepEqual(fixture.routeErrors,[]);
  await fixture.context.close();
  results.push({case:`two-reflection native echo preserves raw ASR and uninterrupted playback at ${rate} Hz`,passed:true});
 }
 for(const companion of ['juno','alex','mia']){
 const regional=await setup({short:true,keyedCompanion:companion,invocationRegion:'ap-northeast-1',expectedRegion:'ap-northeast-1',playbackFailures:1});await eventually(()=>regional.reports.length===1,'regional native playback reaches its held acknowledgement',20000);
 const durable=await regional.page.evaluate(async()=>{const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('loop-authored-playback-v1',1);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});try{return await new Promise((resolve,reject)=>{const request=db.transaction('learning','readonly').objectStore('learning').getAll();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}finally{db.close();}});
 assert.equal(durable.length,1);assert.equal(durable[0].invocation_region,'ap-northeast-1');assert.deepEqual(durable[0].body,regional.reports[0]);assert.equal(Object.hasOwn(regional.reports[0],'invocation_region'),false);assert.equal(Object.hasOwn(regional.reports[0].owner,'invocation_region'),false);
 await regional.page.locator('#end-call').click();await eventually(()=>regional.sessions[0].status==='ended','regional call ends before its queued receipt retries');await eventually(()=>regional.page.evaluate(()=>window.fixture.peer.connectionState==='closed'),'regional call closes owned media');
 await regional.page.locator('#session-review-exit').click();const nextCompanion=companion==='mia'?'alex':'mia';await regional.page.locator(`[data-companion="${nextCompanion}"]`).click();assert.equal(await regional.page.locator(`[data-companion="${nextCompanion}"]`).getAttribute('aria-pressed'),'true');regional.disableJuno();await regional.page.reload({waitUntil:'domcontentloaded'});await regional.page.locator('#workspace').waitFor({state:'visible'});
 await eventually(()=>regional.reports.length===2,'reloaded old Juno receipt retains its original region after card change and disable');assert.deepEqual(regional.reports[1],regional.reports[0]);assert.equal(regional.responses.length,1);assert.deepEqual(regional.routeErrors,[]);assert.deepEqual(regional.errors,[]);await regional.context.close();results.push({case:`native ${companion} receipt retains pinned region through card change, disabled config and IndexedDB reload`,passed:true});
 }
 const invalidRegion=await setup({short:true,keyedJuno:true,invocationRegion:'ap-northeast-1&extra=1'});await eventually(()=>invalidRegion.reports.length===1,'invalid optional region keeps the authored voice path unpinned',20000);assert.equal(invalidRegion.sessions[0].companion_id,'juno');assert.equal(invalidRegion.turns.length,1);assert.deepEqual(invalidRegion.routeErrors,[]);assert.deepEqual(invalidRegion.errors,[]);await invalidRegion.context.close();results.push({case:'invalid optional region keeps Juno authored without URL injection',passed:true});
 const privacy=await setup({short:true});
 await eventually(()=>privacy.reports.length===1,'privacy startup playback');
 const reset=async()=>{const count=privacy.contexts.length,turnCount=privacy.turns.length;await privacy.page.evaluate(()=>{window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});await privacy.page.locator('#manual-reply').click();await eventually(()=>privacy.contexts.length===count+1&&privacy.page.evaluate(()=>window.fixture.peer.tracks.every(track=>track.enabled)),'fresh memory-free authority');assert.equal(privacy.contexts.at(-1).reset,true);assert.equal(privacy.turns.length,turnCount,'authority reset never re-greets');};
 await reset();
 await privacy.emit({type:'input_audio_buffer.speech_started',item_id:'before-private-reset'});await privacy.local();await privacy.input('before-private-reset','A synthetic caller detail before the next reset.');await eventually(()=>privacy.reports.length===2,'pre-reset strong playback');const retired=privacy.turns.at(-1).currentUserEventIds[0];assert.equal(privacy.turns.at(-1).omitLearningContext,true);
 await reset();
 await privacy.emit({type:'input_audio_buffer.speech_started',item_id:'after-private-reset'});await privacy.local();await privacy.input('after-private-reset','A new synthetic caller detail after reset.');await eventually(()=>privacy.reports.length===3,'post-reset strong playback accepted');const fresh=privacy.turns.at(-1).currentUserEventIds[0];assert.deepEqual(privacy.reports.at(-1).qualifiedUserEventIds,[fresh]);assert(!privacy.turns.at(-1).acceptedHistoryEventIds.includes(retired));assert(privacy.saved.has(retired),'privacy retirement keeps raw source');assert.deepEqual(privacy.routeErrors,[]);assert.deepEqual(privacy.errors,[]);await privacy.context.close();results.push({case:'already-omitted reset reports only the current writer caller sources',passed:true});
 for(const code of ['BUDGET_EXCEEDED','COST_BUDGET_EXCEEDED']){
  const limited=await setup({budgetCode:code});
  await eventually(()=>limited.page.evaluate(()=>window.fixture.pcmEvents.some(event=>event.kind==='started')),'budget fixture begins real PCM');
  await limited.page.evaluate(()=>{window.fixture.notices=[];new MutationObserver(()=>{const value=document.querySelector('#notice .notice-message')?.textContent;if(value&&window.fixture.notices.at(-1)!==value)window.fixture.notices.push(value);}).observe(document.getElementById('notice'),{childList:true,subtree:true});});
  await limited.emit({type:'input_audio_buffer.speech_started',item_id:'budget-user'});await limited.local();await limited.input('budget-user','My synthetic thought before the daily limit.');
  await eventually(async()=>await limited.page.locator('#call-status').textContent()==='오늘 이용 한도에 도달했어요','midcall budget status');
  assert.equal(await limited.page.locator('#notice .notice-message').textContent(),'오늘 이용 한도에 도달했어요. 통화를 마친 뒤 대화 기록을 확인해 주세요.');
  if(code==='BUDGET_EXCEEDED')await budgetLayout(limited.page);
  assert.equal(await limited.page.locator('#manual-reply').isVisible(),false);assert.equal(await limited.page.locator('#mute-call').isDisabled(),true);assert.equal(await limited.page.locator('#hint-call').isDisabled(),true);assert.equal(await limited.page.locator('#speed-call').isDisabled(),true);assert.equal(await limited.page.locator('#end-call').isDisabled(),false);
  assert.equal(await limited.page.evaluate(()=>window.fixture.peer.tracks.every(track=>!track.enabled)),true);
  const starts=await limited.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),contexts=limited.contexts.length;
  // Exercise handlers directly too: disabled presentation cannot be the only gate.
  await limited.page.evaluate(async()=>{document.getElementById('manual-reply').onclick();document.getElementById('mute-call').onclick();await document.getElementById('hint-call').onclick();document.getElementById('speed-call').onclick();const peer=window.fixture.peer;peer.connectionState='disconnected';peer.onconnectionstatechange();peer.connectionState='connected';peer.onconnectionstatechange();});
  await limited.emit({type:'input_audio_buffer.speech_started',item_id:'late-budget-asr'});await limited.input('late-budget-asr','A final queued transcript that must still be saved.');
  await new Promise(resolve=>setTimeout(resolve,150));
  assert.equal(limited.turns.length,2,'budget failure cannot re-create a turn or greeting');assert.equal(limited.syntheses.length,1);assert.equal(limited.contexts.length,contexts,'reconnect cannot retry exhausted budget');assert.equal(await limited.page.evaluate(()=>window.fixture.pcmEvents.filter(event=>event.kind==='started').length),starts,'old PCM cannot replay');assert.deepEqual(await limited.page.evaluate(()=>window.fixture.notices),['오늘 이용 한도에 도달했어요. 통화를 마친 뒤 대화 기록을 확인해 주세요.']);
  assert(limited.saved.size>=3);assert([...limited.saved.values()].some(row=>row.text==='A final queued transcript that must still be saved.'));
  await limited.page.locator('#end-call').click();await eventually(()=>limited.sessions[0].status==='ended','budget call normal finish ACK');await eventually(()=>limited.page.evaluate(()=>window.fixture.peer.connectionState==='closed'),'budget call closes after saving');assert.match(await limited.page.locator('#save-status').textContent(),/^(저장 완료|대화 저장을 확인했어요)$/);assert([...limited.saved.values()].some(row=>row.text==='My synthetic thought before the daily limit.'));assert.deepEqual(limited.errors,[]);assert.deepEqual(limited.routeErrors,[]);await limited.context.close();results.push({case:code+' is terminal for generation but preserves raw save and hangup',passed:true});
 }
 const weak=await setup({short:true,weak:true});await eventually(()=>weak.page.evaluate(()=>window.fixture.pcmEvents.some(event=>event.kind==='render_drained')),'weak source renders');await new Promise(resolve=>setTimeout(resolve,5500));assert.equal(weak.reports.length,0,'estimated drain must not produce a receipt');assert.deepEqual(weak.errors,[]);assert.deepEqual(weak.routeErrors,[]);await weak.context.close();results.push({case:'missing output timestamp never reports strong completion',passed:true});
 await writeFile('test-results/authored-dialogue-layout.json',JSON.stringify(screens,null,2));await writeFile('test-results/authored-dialogue-results.json',JSON.stringify({fixtureOrigin:base,buildScript:script[1],scriptSri:script[2],limits:'Synthetic auth, database, models, ASR, RTC and PCM. Native Chromium AudioWorklet and WASM. Physical acoustics and live model behavior are outside this fixture.',results},null,2));
 console.log(`Authored dialogue browser: ${results.length}/${results.length} passed`);
}finally{try{await browser?.close();}finally{try{await new Promise(resolve=>server.close(resolve));}finally{await rm(directory,{recursive:true,force:true});}}}
