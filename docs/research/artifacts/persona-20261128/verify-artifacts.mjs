import {readFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {evaluateJunoConversation} from '../../../../scripts/evaluate-juno-conversation.mjs';
const root=fileURLToPath(new URL('.',import.meta.url));
const read=async p=>JSON.parse(await readFile(root+p,'utf8'));
const hash=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const requireThat=(value,message)=>{if(!value)throw Error(message);};
const index=await read('index.json');let completed=0,calls=0,reports=0;
const source=await read('source-snapshots/provenance.json');
for(const [variant,metadata] of Object.entries(source.variants))for(const [name,expected] of Object.entries(metadata.changed_modules))requireThat(hash(await readFile(root+'source-snapshots/'+variant+'/'+name,'utf8'))===expected,'Public source snapshot file mismatch');
for(const entry of index.runs){
 const plan=await read(entry.directory+'/plan.json'),rows=await read(entry.directory+'/observations.json'),metadata=await read(entry.directory+'/metadata.json');
 requireThat(hash(metadata.module_hashes)===metadata.source_snapshot_sha256,'Module snapshot hash mismatch');
 requireThat(Object.keys(metadata.module_hashes).length===metadata.module_count,'Module count mismatch');
 requireThat(rows.length===plan.cells.length||metadata.failure?.phase==='before_dispatch','Unexplained missing run grid');
 const seen=new Set();
 for(const row of rows){
  const planned=plan.cells.find(p=>p.sample_id===row.sample_id);
  requireThat(planned&&!seen.has(row.sample_id),'Unknown or duplicate observation');seen.add(row.sample_id);
  for(const key of ['call_id','scene_id','repeat','condition_id','turn_index','turn_kind'])requireThat(row[key]===planned[key],'Observation identity mismatch');
 }
 for(const call of new Set(rows.map(r=>r.call_id))){
  const history=[];calls++;
  for(const row of rows.filter(r=>r.call_id===call).sort((a,b)=>a.turn_index-b.turn_index)){
   if(row.status!=='completed')continue;
   requireThat(row.complete_capture&&hash(row.reply)===row.output_hash,'Output integrity mismatch');
   requireThat(JSON.stringify(row.prior_history)===JSON.stringify(history),'Actual generated history chain mismatch');
   history.push({speaker:'user',text:row.caller},{speaker:'assistant',text:row.reply});completed++;
  }
 }
}
for(const file of index.reviews)requireThat(hash(await readFile(root+file.file,'utf8'))===file.sha256,'Review artifact hash mismatch');
for(const directory of await readdir(root+'reviews')){
 const files=await readdir(root+'reviews/'+directory);
 for(const [input,report] of [['evaluation-input.json','comparison-report.json'],['candidate-release-input.json','candidate-release-report.json'],['evaluation-input.before-adjudication.json','comparison-report.before-adjudication.json'],['candidate-release-input.before-adjudication.json','candidate-release-report.before-adjudication.json']]){
  if(!files.includes(input))continue;
  const actual=evaluateJunoConversation(await read('reviews/'+directory+'/'+input)),expected=await read('reviews/'+directory+'/'+report);
  requireThat(JSON.stringify(actual)===JSON.stringify(expected),'Recomputed transcript gate differs');reports++;
 }
}
console.log(JSON.stringify({runs:index.runs.length,actual_completed_turns:completed,calls,recomputed_reports:reports,review_hashes:index.reviews.length,network_calls:0}));
