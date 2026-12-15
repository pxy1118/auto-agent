// Run after npm run build. Isolated CPU inference on local recordings only.
// No ASR, chat, synthesis, user history, or network calls outside loopback.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';
import { SpeechEnvelope } from '../dist/client/speech-envelope.js';
import { MotionAudio } from '../dist/modules/live2d/motion-audio.js';
import { motionPhase } from '../dist/modules/live2d/performance.js';
import { startActingWorker } from '../dist/modules/live2d/worker.js';

delete process.env.AUTO_AGENT_ACTING_URL;
process.env.AUTO_AGENT_ACTING_DEVICE='cpu';
const out='output/acting-v8';
const archive='output/acting-study';
const root=join(process.env.AUTO_AGENT_LIVE2D_DIR??'../auto-live2d','datasets','vtuber-v4-native');
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const {manifest}=await json('models/live2d/asset-pack.json');
const params=manifest.actionProfile.channels,neutral=Object.fromEntries(params.map(p=>[p.id,p.default]));
const {outputFiles}=await build({entryPoints:['modules/live2d/upstream/src/performance.ts'],bundle:true,write:false,format:'esm'});
const {PerformanceController}=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'));
const labels=Object.fromEntries((await json('modules/live2d/upstream/contracts/action-catalog.json')).actions.map(a=>[a.id,a.label]));
labels.none='自然说话';
const uuid=()=>randomUUID().replaceAll('-','');
const seen=new Set(),clips=[],summary=[],sources=[];
const axes=params.slice(0,11),ranges=axes.map(p=>p.max-p.min);
await mkdir(out,{recursive:true});
for(const m of (await json(join(root,'manifest.json'))).items){
  if(m.split!=='test'||m.intent==='cheer'||seen.has(m.audio_sha256))continue;
  const wav=await readFile(join(root,m.audio));
  assert.equal(createHash('sha256').update(wav).digest('hex'),m.audio_sha256);
  assert.deepEqual([wav.readUInt16LE(20),wav.readUInt16LE(22),wav.readUInt32LE(24),wav.readUInt16LE(34),wav.indexOf('data')],[1,1,24000,16,36]);
  seen.add(m.audio_sha256);
  sources.push({id:m.id,text:m.text,context:'',pcm:wav.subarray(44,44+wav.readUInt32LE(40))});
}
if(existsSync(archive+'/native-natural.json')){
  const probes=await json(archive+'/native-natural.json');
  for(const id of [13,5,9,15,2]){
    const {text,context}=probes.rows[id];
    const file=archive+'/voice'+id+'.pcm';
    if(existsSync(file))sources.push({id:'v7-'+id,text,context,pcm:await readFile(file)});
  }
}
const stop=new AbortController();
const worker=await startActingWorker(process.cwd(),stop.signal);
const post=(route,data)=>worker.request('/stream/'+route,data,stop.signal);
try {
 for(const [n,{id,text,context,pcm}] of sources.entries()){
  const session_id=uuid(),speech_id=uuid(),clause=0;
  const duration=pcm.length/48,key={turnId:n+1,generation:1,sentenceId:1};
  const sample=new Int16Array(pcm.buffer,pcm.byteOffset,pcm.length/2);
  const env=new SpeechEnvelope(),ma=new MotionAudio();
  ma.append(pcm);env.append(Float32Array.from(sample,v=>v/32768));
  const frames=Array.from({length:Math.ceil(duration*.06)},(_,i)=>{
    const at=Math.min((i+1)*400,sample.length);
    return {...key,...env.at(at),phase:'playing',audioMs:at/24};
  });
  const pre=await post('prefill',{session_id,text,context,emotion_context:context});
  const timeline=pre.affect_timeline,clauses=[{clause,text,start_fraction:0}];
  const handle={session_id,clause,feature_id:pre.clauses[0].feature_id};
  const lines=[],traces=[],metrics=[];
  for(const v8 of [false,true]){
   const c=new PerformanceController(params,manifest.motions,true,v8);
   c.start({session_id,motion_style:'natural'},neutral);
   c.utterance({session_id,speech_id,text,clauses,affect_timeline:timeline,audio_duration_ms:duration,audio_duration_final:true});
   const motions=[],trace=[];
   let plan,phaseCount=0,clamped=0;
   for(const [i,audio] of frames.entries()){
     const pose=c.tick(1/60,{...audio,speech_id,audio_time_ms:audio.audioMs},neutral);
     const row=axes.map(p=>pose[p.id]??p.default);
     assert.ok(row.every((v,j)=>Number.isFinite(v)&&v>=axes[j].min&&v<=axes[j].max));
     clamped+=row.filter((v,j)=>v===axes[j].min||v===axes[j].max).length;
     trace.push(row);
     if(i%24!==2)continue;
     const s=c.state(),affect=s.affect_vector;
     if(!plan){
       plan=(await post('plan',{...handle,affect,planner_state:s.planner_state})).plan;
       assert.ok(c.offerPlan({session_id,speech_id,clause,plan}).accepted);
     }
     const arm=s.gestures;
     const active=v8&&arm.active&&arm.phase!=='blend';
     const phase=motionPhase(active?{elapsedMs:arm.elapsed_ms,durationMs:arm.duration_ms-200}:undefined,100);
     phaseCount+=phase[2];
     const startMs=s.motion_ms+100;
     const {channels,values}=await post('predict',{...handle,affect,state:s.values,history:s.history,
       motion_phase:phase,...ma.window(audio.audioMs+100)});
     assert.ok(c.chunk({session_id,start_ms:startMs,channels,values}).accepted);
     motions.push({at:i,startMs,channels,values});
   }
   const actual=c.state().action_history[0]?.name??'none';
   lines.push({plan,actual,label:labels[actual],timeline,clauses,motions});
   traces.push(trace);
   const jumps=trace.slice(1).flatMap((r,i)=>r.map((v,j)=>Math.abs(v-trace[i][j])/ranges[j]));
   metrics.push({actual,updates:motions.length,phaseCount,clamped,peakStep:Math.max(...jumps)});
  }
  assert.deepEqual(lines[0].plan,lines[1].plan);
  assert.equal(lines[0].actual,lines[1].actual);
  const diff=traces[0].map((row,i)=>row.map((v,j)=>Math.abs(v-traces[1][i][j])));
  const peaks=Object.fromEntries(axes.map((p,j)=>[p.id,Math.max(...diff.map(r=>r[j]))]));
  const length=Math.ceil(duration*.03)+50;
  clips.push({id,key,frames,text,context,duration,length,lines});
  await writeFile(join(out,id+'.pcm'),Buffer.concat([pcm,Buffer.alloc(length*1600-pcm.length)]));
  summary.push({id,duration,requested:lines[0].plan.action.id,metrics,peaks});
  console.log(id,lines[0].actual,metrics.map(m=>m.peakStep.toFixed(4)).join(' '),metrics[1].phaseCount);
 }
 await writeFile(join(out,'paired.json'),JSON.stringify(clips));
 await writeFile(join(out,'summary.json'),JSON.stringify({worker:worker.version,summary},null,2)+'\n');
} finally {
 stop.abort();
 worker.close();
}
