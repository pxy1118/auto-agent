// Summarize paired pilot runs without accessing the production service.
import { build } from 'esbuild';
import { readFile,writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root=new URL('../',import.meta.url);
const load=async path=>JSON.parse(await readFile(new URL(path,root),'utf8'));
const file=name=>load('output/acting-study/'+name+'.json');
const [{manifest},natural,lively,pilot]=await Promise.all([
  load('models/live2d/asset-pack.json'),file('probe-natural'),file('probe-lively'),file('pilot')]);
if(!pilot.cpu_lines || natural.event!==pilot.checkpoint || lively.event!==natural.event ||
   natural.rows.some((row,i)=>row.text!==lively.rows[i].text || row.context!==lively.rows[i].context))
  throw Error('需要同一版本的两组台词探针和 --pilot --lines 输出');
const bundle=await build({stdin:{resolveDir:fileURLToPath(root),contents:`
  export {expressivePlan} from './modules/live2d/co-speech';
  export {GestureLibrary} from './modules/live2d/upstream/src/gesture-library';
  export {actionById} from './modules/live2d/upstream/src/action-catalog';
`},bundle:true,write:false,format:'esm',platform:'browser'});
const {expressivePlan,GestureLibrary,actionById}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const gestures=new GestureLibrary(manifest.motions,41,true);
const mean=arr=>arr.length?+(arr.reduce((s,x)=>s+x,0)/arr.length).toFixed(6):null;
function timing(plans){
  const lines=plans.map((plan,i)=>{
    const {duration,scene,plans:[{at,emotion,intensity}]}=natural.rows[i];
    const {action}=expressivePlan(plan,emotion,intensity,duration-at);
    const {id,variant,onset_fraction}=action;
    const kind=actionById(id).kind;
    const preparation=kind==='gesture'?gestures.preparationMs(id,variant):kind==='body'?700:0;
    const anchor=duration*onset_fraction;
    return {scene,selected:id,variant,anchor,preparation,deficit:Math.max(0,preparation-anchor)};
  });
  const active=lines.filter(r=>r.selected!=='none');
  return {active:active.length,tooEarly:active.filter(r=>r.deficit>0).length,
    information:active.filter(r=>r.scene==='信息').length,
    avgDeficit:mean(active.map(r=>r.deficit)),lines};
}
const summary={
  styles:[natural,lively].map(({style,summary})=>({style,summary})),
  cpuMatch:natural.rows.filter((r,i)=>r.plans[0].action.id===pilot.cpu_lines[i].action.id).length,
  cpuBaseline:timing(pilot.cpu_lines),pilot:[],history:{},
};
for (const randomized of [false,true]) {
  const sets=pilot.pilot.filter(p=>p.randomized_style===randomized);
  const avg=f=>mean(sets.map(p=>f(p.results)));
  summary.pilot.push({randomized,mean:{naturalF1:avg(r=>r.natural.macro_f1),
    naturalFalseRate:avg(r=>r.natural.false_rate),naturalAnchorError:avg(r=>r.natural.anchor_mae),
    asStoredF1:avg(r=>r.as_stored.macro_f1),styleAnchorGap:avg(r=>r.paired.absolute_anchor_gap)},
    trials:sets.map(p=>({seed:p.seed,...timing(p.results.cpu_lines)}))});
}
const matched={pairs:0,controlEarly:0,randomizedEarly:0};
for(const trial of summary.pilot[0].trials) {
  const candidate=summary.pilot[1].trials.find(p=>p.seed===trial.seed);
  trial.lines.forEach((p,i)=>{
    const c=candidate.lines[i];
    if(p.selected==='none'||p.selected!==c.selected||p.preparation!==c.preparation)return;
    matched.pairs++;
    if(p.deficit>0)matched.controlEarly++;
    if(c.deficit>0)matched.randomizedEarly++;
  });
}
summary.matched=matched;
// Only aggregate counts and timing offsets from the old traces. No chat text.
for(const name of ['natural','director','tools']){
  let trace;
  try{trace=await load('output/playwright/live2d-acting/'+name+'.json');}
  catch(error){if(error.code==='ENOENT')continue;throw error;}
  const history=new Map();
  for(const frame of trace.frames){
    if(!frame.frame?.turnId)continue;
    for(const p of frame.planHistory??[])history.set([frame.frame.turnId,frame.frame.generation,p.clause,p.input?.index??'local'].join('/'),p);
  }
  const scheduled=[...history.values()].filter(p=>p.plan.action.id!=='none');
  const accepted=scheduled.filter(p=>p.committed && !p.reason);
  summary.history[name]={received:trace.events.filter(e=>e.type==='avatar.plan').length,
    requested:scheduled.map(p=>p.plan.action.id),outcomes:scheduled.map(p=>p.reason??String(p.committed)),
    anchors:accepted.map(({timing:t})=>({final:t.duration_final,
      earliestDeficit:Math.round(t.preparation_ms-t.anchor_audio_ms),
      admittedDeficit:Math.round(t.start_audio_ms+t.preparation_ms-t.anchor_audio_ms)}))};
}
await writeFile(new URL('output/acting-study/summary.json',root),JSON.stringify(summary,null,2)+'\n');
const compact=({lines,...counts})=>counts;
console.log(summary.cpuMatch,compact(summary.cpuBaseline));
for(const run of summary.pilot)console.log(run.randomized,run.mean,run.trials.map(compact));
console.log(JSON.stringify(summary.history));
