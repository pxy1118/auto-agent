// Deterministic stress cases for the actual controller. No trained service required.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
const {manifest}=JSON.parse(await readFile('models/live2d/asset-pack.json','utf8'));
const ch=manifest.actionProfile.channels;
const indices=new Map(ch.map((p,i)=>[p.id,i]));
const neutral=Object.fromEntries(ch.map(p=>[p.id,p.default]));
const {outputFiles}=await build({stdin:{resolveDir:process.cwd(),contents:`
 export {PerformanceController} from './modules/live2d/upstream/src/performance';
 export {ACTION_CATALOG} from './modules/live2d/upstream/src/action-catalog';
 export {EMOTION_LABELS} from './modules/live2d/upstream/src/emotion-config';
 export {normalizeHandParameters} from './modules/live2d/upstream/src/hand-style';
`},bundle:true,write:false,format:'esm'});
const {PerformanceController,ACTION_CATALOG,EMOTION_LABELS,normalizeHandParameters}=
  await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'));
const session_id='1'.repeat(32),speech_id='2'.repeat(32),text='还有件事，我想说给你听。';
const thresholds=Object.fromEntries(EMOTION_LABELS.map(k=>[k,.3]));
const profiles=[
  {name:'long-tone',emotion:'curiosity',strength:.48,cut:0},
  {name:'pause-and-restart',emotion:'embarrassment',strength:1,cut:0},
  {name:'interrupt-enter',emotion:'amusement',strength:.85,cut:510},
  {name:'interrupt-hold',emotion:'surprise',strength:.85,cut:1780},
  {name:'interrupt-exit',emotion:'disapproval',strength:.85,cut:3160},
];
const cases=[];
const c=new PerformanceController(ch,manifest.motions,true);
const hz=60;
const idle={phase:'idle',speech_id:null};
for(const {id,kind,variants} of ACTION_CATALOG.actions)for(let variant=0;variant<variants;variant++)for(const p of profiles){
 const tag=[id,variant,p.name].join('/');
 c.reset();c.start({session_id,motion_style:'natural'},neutral);
 c.utterance({session_id,speech_id,text,clauses:[{clause:0,text,start_fraction:0}],audio_duration_ms:5200,
  audio_duration_final:true,affect_timeline:{schema:'emotion.timeline.v2',labels:EMOTION_LABELS,thresholds,
  points:[{start:0,end:text.length,text,start_fraction:0,probabilities:{[p.emotion]:1}}]}});
 const stopMs=p.name==='interrupt-exit'&&kind==='body'?2540:p.cut||5200;
 const upto=Math.ceil(stopMs*hz/1000);
 let last,peak=0,protectedFrames=0,phaseAtStop;
 for(let i=1;i<=upto+hz*3;i++){
  if(i===upto+1){
    const s=c.state();phaseAtStop=s.gestures.phase??s.body_motion.phase??'idle';
    c.endPlayback(session_id,!p.cut);
  }
  const now=i*1000/hz;
  const pause=p.name==='pause-and-restart'&&now>680&&now<2500;
  const beat=pause?0:p.name==='long-tone'?.7:Math.exp(-(now%650)/120);
  const frame=i<=upto?{phase:'playing',speech_id,audio_time_ms:now,energy:pause?0:.72,beat,bodyBeat:.6*beat}:idle;
  const pose=c.tick(1/hz,frame,neutral);
  if(i===1){
   if(id==='trace')c.direct({action_id:id,variant,action_hold_ms:1400,action_strength:p.strength});
   else assert.ok(c.offerPlan({session_id,speech_id,clause:0,plan:{schema:'performance.plan.v5',clause:0,
     action:{id,variant,strength:p.strength,onset_fraction:0,hold_ms:1400,
       posture:{lean:variant===1?-1:1,shift:variant===0?-1:1}},confidence:{action:.91}}}).accepted,tag);
  }
  if(i===18){
   const before=c.state().speech_body;
   for(let k=0;k<3;k++)c.tick(1/hz,{...frame,phase:'buffering'},neutral);
   assert.deepEqual(c.state().speech_body,before,tag);
  }
  const values=ch.map(a=>pose[a.id]??a.default);
  normalizeHandParameters(values,indices);
  const visible=['Movement1','Movement2','Movement3'].reduce((s,k)=>s+values[indices.get(k)],0);
  assert.ok(visible===0||visible===1,tag);
  assert.ok(!('ParamMouthOpenY' in pose),tag);
  for(let j=0;j<ch.length;j++){
    const v=values[j],a=ch[j];
    assert.ok(Number.isFinite(v)&&v>=a.min&&v<=a.max,tag+' '+a.id);
    if(last&&j<11)peak=Math.max(peak,Math.abs(v-last[j])/(a.max-a.min));
  }
  if(i<=upto&&i%3===0){
    const s=c.state();
    if(s.gestures.phase==='hold'&&s.speech_body.protected){
      assert.equal(s.speech_body.influence,0,tag);
      assert.deepEqual(s.speech_body.arm,{},tag);
      protectedFrames++;
    }
  }
  last=values;
 }
 assert.ok(!c.hasActions(),tag);
 assert.deepEqual(c.state().speech_body.background,{},tag);
 if(id!=='none')assert.equal(c.state().action_history[0]?.name,id,tag);
 // The facial layer deliberately retains a decaying emotional gaze after
 // speech. Require zero added displacement relative to that base gaze.
 const state=c.state();
 for(let j=0;j<11;j++){
   const expected=ch[j].id.startsWith('ParamEyeBall')?state.values[j]:ch[j].default;
   assert.ok(Math.abs(last[j]-expected)<.001,tag+' '+ch[j].id);
 }
 if(id!=='none'&&p.cut)assert.equal(phaseAtStop,p.name.slice('interrupt-'.length),tag);
 cases.push({id,variant,profile:p.name,stopMs,phaseAtStop,protectedFrames,peak});
}
const summary={count:cases.length,protectedSamples:cases.reduce((s,r)=>s+r.protectedFrames,0),
  maxStep:Math.max(...cases.map(r=>r.peak)),worst:cases.toSorted((a,b)=>b.peak-a.peak).slice(0,4)};
console.log(summary);
await mkdir('output/acting-v8',{recursive:true});
await writeFile('output/acting-v8/stress.json',JSON.stringify({summary,profiles,cases},null,2)+'\n');
