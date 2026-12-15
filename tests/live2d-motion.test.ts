import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { build } from 'esbuild';
import { directionFrom, mentionsDirection } from '../modules/live2d/director.js';
import { Attention } from '../modules/live2d/attention.js';
import { readMotion } from '../shared/acting.js';
import { motionPhase } from '../modules/live2d/performance.js';
import { readScore } from '../shared/semantic-acting.js';

// Exercise the same browser-only TS graph that esbuild bundles for Cubism.
// No WebGL, native SDK or model credentials are required for the samplers.
const bundle = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export { PerformanceController } from './modules/live2d/upstream/src/performance';
    export { validatePlan } from './modules/live2d/upstream/src/performance-plan';
    export { EMOTION_LABELS } from './modules/live2d/upstream/src/emotion-config';
    export { ACTION_CATALOG, MODEL_ACTION_IDS } from './modules/live2d/upstream/src/action-catalog';
    export { FreeMotion } from './modules/live2d/free-motion';
    export { SpeechBody } from './modules/live2d/speech-body';
    export { expressivePlan, SpeechResponse } from './modules/live2d/co-speech';
    export { normalizeHandParameters } from './modules/live2d/upstream/src/hand-style';
  ` },
  bundle:true,write:false,format:'esm',platform:'browser',
});
const { PerformanceController, validatePlan, EMOTION_LABELS, ACTION_CATALOG, MODEL_ACTION_IDS, FreeMotion, SpeechBody, expressivePlan, SpeechResponse, normalizeHandParameters } =
  await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const pack = 'models/live2d/asset-pack.json';
const manifest = existsSync(pack) ? JSON.parse(readFileSync(pack,'utf8')).manifest : undefined;
type Channel = {id:string;default:number;min:number;max:number};
const channels:Channel[] = manifest?.actionProfile.channels ?? [];
const indices = new Map(channels.map((p,i)=>[p.id,i]));
const neutral = Object.fromEntries(channels.map(p=>[p.id,p.default]));
const idle = {phase:'idle',speech_id:null};
const session = 'a'.repeat(32);

test('V8 只有实际抬手时上报动作阶段，预测窗口跨过退场时切回普通状态',()=>{
  const reach={elapsedMs:1500,durationMs:3600};
  assert.deepEqual(motionPhase(undefined,100),[0,3.4,0,.1]);
  assert.deepEqual(motionPhase(reach,180),[1.5,3.6,1,.18]);
  assert.deepEqual(motionPhase({...reach,elapsedMs:3500},100),[0,3.4,0,.1]);
});

test('V8 持续长音只响应一次起音，停顿后再次响应，缓冲时不改变姿态',()=>{
  const motion=new SpeechBody();
  const step=(phase:string,beat:number)=>motion.tick(1/60,{phase,beat,energy:beat},
    {response:{},effective:{}},{},undefined,{active:false},false);
  let peak=0;
  for(let i=0;i<180;i++){
    const pose=step('playing',.8).background;
    peak=Math.min(peak,pose.AngleY);
    if(i>80)assert.ok(Math.abs(pose.AngleY)<.01);
  }
  assert.ok(peak< -1);
  for(let i=0;i<20;i++)step('playing',0);
  let held;
  for(let i=0;i<10;i++)held=step('playing',.8);
  assert.ok(held.background.AngleY< -1);
  for(let i=0;i<20;i++)assert.deepEqual(step('buffering',0),held);
  for(let i=0;i<155;i++)step('idle',0);
  assert.deepEqual(motion.snapshot().background,{});
});

test('V8 无主动作时视线先转，随后转头和转移重心，播放帧率变化时仍保持接近',()=>{
  const play=(hz:number)=>{
    const motion=new SpeechBody(),frames=[];
    for(let i=0;i<hz*2;i++){
      const evidence={embarrassment:.92};
      frames.push(motion.tick(1/hz,{phase:'playing',energy:.48,beat:0},
        {response:evidence,effective:evidence},{},undefined,{active:false},false).background);
    }
    return frames;
  };
  const a=play(60),b=play(30);
  const peak=(k:string)=>a.map(p=>Math.abs(p[k])).indexOf(Math.max(...a.map(p=>Math.abs(p[k]))));
  assert.ok(peak('ParamEyeBallX')<peak('AngleX')&&peak('AngleX')<peak('PositionX'));
  assert.ok(a[119].ParamEyeBallX<a[20].ParamEyeBallX*.25);
  for(const [i,row] of b.entries()){
    for(const k of ['AngleX','AngleY','PositionX','LeanInput'])assert.ok(Math.abs(row[k]-a[2*i+1][k])<1,k);
    assert.ok(!('Movement1' in row||'ParamMouthOpenY' in row));
  }
});

function modelPlan(id:string,sign=1,native=true){
  return {schema:native?'performance.plan.v5':'performance.plan.v4',clause:0,confidence:{action:.93},
    action:{id,variant:0,strength:.86,hold_ms:1400,onset_fraction:0,...(native?{posture:{lean:sign,shift:sign}}:{})}};
}

function semanticLine(text:string, duration=5000) {
  const speech_id='d'.repeat(32),c=new PerformanceController(channels,manifest.motions,true);
  c.start({session_id:session,motion_style:'natural'},neutral);
  c.utterance({session_id:session,speech_id,text,clauses:[{clause:0,text,start_fraction:0}],
    expect_score:true,audio_duration_ms:duration,audio_duration_final:false,
    affect_timeline:{schema:'emotion.timeline.v2',labels:EMOTION_LABELS,
      thresholds:Object.fromEntries(EMOTION_LABELS.map((k:string)=>[k,.3])),
      points:[{text,start:0,end:[...text].length,start_fraction:0,probabilities:{},policy_default:true}]}});
  const tick=(audio_time_ms:number,phase='playing')=>c.tick(.05,{phase,speech_id,audio_time_ms,energy:.42},neutral);
  const plan=(name:string)=>c.offerPlan({session_id:session,speech_id,clause:0,plan:modelPlan(name)});
  const score=(raw?:unknown)=>c.offerScore(speech_id,raw?readScore(raw,text):undefined);
  return {c,tick,score,plan,speech_id};
}

test('V9 把同一句话的亲自劝阻与转述分开，语义迟到前仍可实时推理', {skip:!manifest},()=>{
  for(const intent of ['劝阻','转述']){
    const {c,tick,score,plan}=semanticLine('不行，最后一步不能省。');
    tick(50);plan('wag');tick(150);
    assert.equal(c.hasActions(),false);
    assert.ok(score([['不行',intent],['最后','坚定']]));
    assert.equal(score([['不行','思考']]),false);
    for(let t=200;t<1800;t+=50)tick(t);
    assert.deepEqual(c.state().action_history.map((h:{name:string})=>h.name),intent==='劝阻'?['wag']:[]);
  }
});

test('V9 安慰时不会把别硬撑演成摇指，显式动作优先',{skip:!manifest},()=>{
  const {c,tick,plan,score}=semanticLine('你先别硬撑，本鱼在这儿陪你说。');
  score([['你先别硬撑','劝阻'],['本鱼','亲近'],['陪你说','安慰']]);
  tick(50);plan('wag');tick(200);
  assert.equal(c.state().semantic.intent,'安慰');
  assert.equal(c.hasActions(),false);
  c.direct({action_id:'wave',cue_id:'user'});
  for(let t=250;t<4200;t+=50)tick(t);
  assert.equal(c.state().semantic.intent,undefined);
  assert.equal(c.state().action_history.length,1);
  assert.equal(c.state().action_history[0].name,'wave');
});

test('V9 语义阶段随播放推进，暂停冻结，校准时长不倒退，打断后拒绝旧句',{skip:!manifest},()=>{
  const {c,tick,score,plan,speech_id}=semanticLine('才没有呢，你怎么突然问这个呀。');
  score([['才','害羞'],['没有','否认'],['突然','偷看']]);
  tick(50);plan('shy');
  assert.equal(c.state().semantic.intent,'害羞');
  for(let t=100;t<=600;t+=50)tick(t);
  assert.equal(c.state().semantic.intent,'否认');
  assert.equal(c.state().action_history[0].name,'shake');
  const held=c.state().speech_body;
  for(let i=0;i<20;i++)tick(4000,'buffering');
  assert.deepEqual(c.state().speech_body,held);
  assert.equal(c.state().semantic.intent,'否认');
  c.finishSpeech(speech_id,12000);tick(650);
  assert.equal(c.state().semantic.intent,'否认');
  for(let t=700;t<=9200;t+=50)tick(t);
  assert.equal(c.state().semantic.intent,'偷看');
  c.endPlayback(session,false);
  assert.equal(score([['才','关注']]),false);
  for(let i=0;i<60;i++)c.tick(.05,idle,neutral);
  assert.equal(c.hasActions(),false);
  assert.deepEqual(c.state().semantic.beats,[]);
  assert.deepEqual(c.state().speech_body.background,{});
});

test('V9 缺失或迟到的计划不阻塞本地动作，不回放已经错过的词',{skip:!manifest},()=>{
  for(const timedOut of [true,false]){
    const {c,tick,score,plan}=semanticLine('好，我们下次再想这个办法。');
    tick(50);plan('nod');
    if(!timedOut)score();
    tick(100);
    assert.equal(c.hasActions(),!timedOut);
    for(let t=150;t<=1500;t+=50)tick(t);
    assert.equal(c.state().action_history[0].name,'nod');
    if(timedOut)assert.ok(score([['好','受惊'],['我们','开心']]));
    for(let t=1550;t<4500;t+=50)tick(t);
    assert.equal(c.state().action_history.length,1);
    assert.equal(c.state().semantic.intent,timedOut?'开心':undefined);
  }
});

test('V9 短句为主意留出抬手时间，长句能先思考再举指',{skip:!manifest},()=>{
  for(const duration of [4900,16000]){
    const {c,tick,score,plan}=semanticLine('我想一想，这件事挺有趣的。诶，我有办法了！',duration);
    score([['我想','思考'],['诶','领悟'],['有办法','主意']]);
    tick(50);plan('ponder');
    for(let t=100;t<=duration;t+=50)tick(t);
    const performed=c.state().action_history.map((item:{name:string})=>item.name);
    assert.deepEqual(performed,duration>6000?['ponder','idea']:['idea']);
  }
});

function playPlan(plan:ReturnType<typeof modelPlan>,duration=5200,at=50,previous?:InstanceType<typeof PerformanceController>){
  const c=previous??new PerformanceController(channels,manifest.motions,true);
  const speech_id=(previous?'c':'b').repeat(32),text='再让我听听。';
  c.start({session_id:session,motion_style:'natural'},neutral);
  c.utterance({session_id:session,speech_id,text,clauses:[{clause:0,text,start_fraction:0}],
    audio_duration_ms:duration,audio_duration_final:true,
    affect_timeline:{schema:'emotion.timeline.v2',labels:EMOTION_LABELS,
      thresholds:Object.fromEntries(EMOTION_LABELS.map((id:string)=>[id,.3])),
      points:[{text,start:0,end:text.length,start_fraction:0,probabilities:{curiosity:1}}]}});
  let t=0;
  const tick=()=>c.tick(.05,{phase:'playing',speech_id,audio_time_ms:t+=50},neutral);
  while(t<at)tick();
  const packet={session_id:session,speech_id,clause:0,plan};
  assert.ok(c.offerPlan(packet).accepted);
  assert.equal(c.offerPlan(packet).reason,'stale_or_duplicate');
  tick();
  return {c,tick};
}

test('原生计划只开放模型支持的动作、倾身与横移，旧协议禁用新字段',()=>{
  const plan=modelPlan('scan');
  const accepted=validatePlan(plan,0);
  plan.action.posture!.lean=0;
  assert.equal(accepted.action.posture.lean,1);
  for(const posture of [null,{lean:0},{shift:1,lean:Infinity},{shift:-1.01,lean:0},{lean:1,shift:1,Param42:1}])
    assert.throws(()=>validatePlan({...plan,action:{...plan.action,posture}},0));
  assert.throws(()=>validatePlan({...plan,schema:'performance.plan.v4'},0));
  assert.throws(()=>validatePlan(modelPlan('trace'),0));
  assert.throws(()=>validatePlan(plan,1));
});

test('默认开启 V8，额外重心位移只应用一次，连续网络和下一次手势继承基础姿态',{skip:!manifest},()=>{
  const before=playPlan(modelPlan('none',0),5200,50,new PerformanceController(channels,manifest.motions,true,false));
  const after=playPlan(modelPlan('none',0),5200,50);
  let peak=0;
  for(let i=0;i<78;i++){
    const a=before.tick(),b=after.tick();
    peak=Math.max(peak,Math.abs((a.LeanInput??0)-(b.LeanInput??0)));
    assert.deepEqual(after.c.state().values,before.c.state().values);
    assert.deepEqual(after.c.state().history,before.c.state().history);
    assert.ok(!('ParamMouthOpenY' in b));
  }
  assert.ok(peak>6);
  assert.equal(before.c.state().speech_body,undefined);
  assert.equal(after.c.state().action_history.length,0);
  after.c.endPlayback(session,false);
  for(let i=0;i<55;i++)after.c.tick(.05,idle,neutral);
  assert.deepEqual(after.c.state().speech_body.background,{});
});

test('V8 不改变接触期的姿态和摇指腕指曲线，松开手臂可跟重音',{skip:!manifest},()=>{
  for(const name of ['chest','listen','giggle','ponder','thanks','wag','idea','explain']){
    const pair=[false,true].map(enabled=>playPlan(modelPlan(name),6000,50,
        new PerformanceController(channels,manifest.motions,true,enabled)).c);
    let holds=0,peak=0;
    for(let i=1;i<95;i++){
      const frame={phase:'playing',speech_id:'c'.repeat(32),audio_time_ms:100+i*50,energy:.68,beat:i%14===0?.92:0};
      const [a,b]=pair.map(c=>c.tick(.05,frame,neutral));
      const state=pair[1].state();
      for(const key of ['Param42','Param43','Param61','Movement1','Movement2','Movement3'])assert.equal(a[key],b[key],name+key);
      if(state.gestures.phase!=='hold')continue;
      holds++;
      if(['chest','listen','giggle','ponder','thanks'].includes(name)){
        assert.equal(state.speech_body.influence,0);
        assert.deepEqual(a,b,name);
      }
      for(const key of ['Param36','Param41','Param62','Param60'])peak=Math.max(peak,Math.abs((a[key]??0)-(b[key]??0)));
    }
    assert.ok(holds>0);
    if(name==='idea'||name==='explain')assert.ok(peak>.002&&peak<.05,name);
    else assert.equal(peak,0,name);
  }
});

test('V8 插话或切换主动作后不会残留姿态，导演控制的手势优先',{skip:!manifest},()=>{
  for(const cut of [4,29,60]){
    const {c,tick}=playPlan(modelPlan('listen'),6000,50,new PerformanceController(channels,manifest.motions,true,true));
    for(let n=0;n<cut;n++)tick();
    c.endPlayback(session,false);
    for(let i=0;i<65;i++)c.tick(.05,idle,neutral);
    assert.equal(c.hasActions(),false);
    assert.deepEqual(c.state().speech_body.background,{});
    c.reset();
    c.start({session_id:session},neutral);
    c.direct({action_id:'idea',variant:0});
    for(let i=1;i<40;i++)c.tick(.05,{phase:'playing',speech_id:'d'.repeat(32),audio_time_ms:i*50,energy:.75},neutral);
    assert.equal(c.state().speech_body.influence,0);
    assert.deepEqual(c.state().speech_body.arm,{});
  }
});

test('同一好奇情绪只细化旧协议动作，原生计划保留选择和空动作',{skip:!manifest},()=>{
  for(const native of [false,true]){
    const {c}=playPlan(modelPlan('tilt',0,native),5200,900);
    const s=c.state(),caps=c.capabilities();
    assert.equal(s.affect.dominant_label,'curiosity');
    assert.equal(s.plan_history[0].plan.action.id,native?'tilt':'listen');
    assert.equal(caps.action_catalog.model_action_ids.length,native?25:17);
    assert.equal(caps.action_catalog.actions.find((a:{id:string})=>a.id==='listen').model_selectable,native);
    assert.ok(!caps.action_catalog.model_action_ids.includes('trace'));
  }
  assert.equal(playPlan(modelPlan('none',0)).c.hasActions(),false);
});

test('原生手势与全身动作响应不同重心，真实动作回写历史，打断后回正',{skip:!manifest},()=>{
  for(const name of ['wag','shy','scan','giggle']){
    const sample=(sign:number)=>{
      const {c,tick}=playPlan(modelPlan(name,sign));
      let pose=tick();
      for(let j=0;j<27;j++)pose=tick();
      assert.equal(c.state().planner_state.last_action,name);
      c.endPlayback(session,false);
      for(let j=0;j<40;j++)c.tick(.05,idle,neutral);
      assert.ok(!c.hasActions());
      const rest=c.tick(.05,idle,neutral);
      assert.equal(rest.PositionX??0,0);
      assert.equal(rest.LeanInput??0,0);
      return pose;
    };
    const left=sample(-1),right=sample(1);
    assert.ok(right.PositionX-left.PositionX>1,name);
    assert.ok(left.LeanInput-right.LeanInput>1,name);
    for(const key of ['Param41','Param42','Param43','Param61'])assert.equal(left[key],right[key]);
  }
});

test('语音剩余时间过短时跳过原生抬手，惊吓按第一拍后缩对时',{skip:!manifest},()=>{
  for(const [duration,at] of [[900,50],[3000,2300]]){
    const {c}=playPlan(modelPlan('wag'),duration,at);
    const entry=c.state().plan_history[0];
    assert.equal(entry.committed,false);
    assert.equal(entry.reason,'insufficient_lead');
    assert.equal(c.hasActions(),false);
    assert.equal(c.state().planner_state.last_action,'none');
  }
  const startle=playPlan(modelPlan('startle'),900);
  assert.equal(startle.c.state().plan_history[0].timing.preparation_ms,225);
  assert.ok(startle.c.hasActions());
});

test('原生跨话轮防重复，过了间隔或重开会话可以再做同一个动作',{skip:!manifest},()=>{
  for(const mode of ['soon','later','reset','legacy']){
    const plan=modelPlan('wag',1,mode!=='legacy');
    const {c,tick}=playPlan(plan);
    for(let j=0;j<40;j++)tick();
    c.endPlayback(session,true);
    for(let j=0;j<(mode==='later'?206:80);j++)c.tick(.05,idle,neutral);
    if(mode==='reset')c.clearConversationHistory();
    const next=playPlan(plan,5200,50,c).c.state();
    const entry=next.plan_history[0];
    assert.equal(entry.committed,mode!=='soon',mode);
    if(mode==='soon'){
      assert.equal(entry.reason,'repeat');
      assert.ok(next.planner_state.age_ms>5000);
    }
  }
});

test('自由动作只接受已知连续轴，允许分步回正，拒绝口型和原始图层开关',()=>{
  const input={motion:[{ms:500,look_x:-1},{ms:900,tilt:.6,smile:.8}]};
  assert.deepEqual(directionFrom(input).motion,input.motion);
  for(const bad of [[],[{ms:130,turn:1}],[{ms:400,turn:Infinity}],[{ms:800,Movement2:1}],
    [{ms:800,ParamMouthOpenY:.9}],Array(5).fill({ms:2000,pitch:.5})]) assert.throws(()=>readMotion(bad));
  for(const phrase of ['看向左上方，再歪头微笑','掩嘴偷笑','挥挥小手','用手指画一颗爱心','跟着我的鼠标']) assert.ok(mentionsDirection(phrase),phrase);
  const free=new FreeMotion();
  free.play(readMotion(input.motion),0,'a',1);
  assert.equal(free.sample(500).ParamEyeBallX,-.79);
  const pose=free.sample(1130);
  assert.ok(pose.AngleZ>0&&pose.ParamEyeBallX===-.79);
  free.release(1130);
  assert.deepEqual(free.sample(1130),pose);
  assert.deepEqual(free.sample(1600),{});
});

test('视线先于头和重心，停止追踪后回正，倾听回应不覆盖说话',()=>{
  const attention=new Attention(()=>.8);
  attention.point(1,1);
  const first=attention.tick(1/60,false);
  assert.ok(first.ParamEyeBallX>.1&&first.AngleX<.3&&first.PositionX<.01);
  for(let i=0;i<38;i++)attention.tick(1/60,false);
  assert.ok(attention.tick(1/60,false).AngleX>6);
  for(let i=0;i<150;i++)attention.tick(1/60,true);
  assert.ok(Math.abs(attention.tick(1/60,true).AngleX)<.001);
  attention.set('listening',true);
  assert.ok(attention.tick(.26,false).AngleY < -3);
});

test('自动表演保留无动作、弱情绪和短句，兼容原动作词表',()=>{
  const p={action:{id:'tilt',strength:.9}};
  assert.equal(expressivePlan(p,'curiosity',.9,2800).action.id,'listen');
  assert.equal(expressivePlan(p,'curiosity',.9,650),p);
  assert.equal(expressivePlan(p,'curiosity',.05,3000),p);
  const rest={action:{id:'none',strength:1}};
  assert.equal(expressivePlan(rest,'surprise',1,3500),rest);
  assert.equal(MODEL_ACTION_IDS.length,17);
  assert.ok(!MODEL_ACTION_IDS.includes('trace'));
});

test('摇指时语音重音带动头和上身，保留腕指轨迹',()=>{
  const response=new SpeechResponse();
  const arm={active:true,name:'wag',elapsed_ms:1650,duration_ms:4350};
  const stress=response.tick(.05,{phase:'playing',energy:.8,beat:1,bodyBeat:.75},arm);
  assert.ok(stress.AngleY<0 && stress.LeanInput<0);
  assert.ok(!('Param42' in stress) && !('Param43' in stress));
  assert.deepEqual(response.tick(0,{phase:'buffering'},arm),stress);
});

test('摇指前臂先行，手腕过中线不停顿，指尖跟随，三版节奏不同',{skip:!manifest},()=>{
  const controller=new PerformanceController(channels,manifest.motions,true);
  const sample=(variant:number,strength=1)=>{
    controller.reset();
    controller.direct({action_id:'wag',variant,action_strength:strength});
    // The first tick starts the gesture at t=0. Sample the native hold at 100 Hz.
    const frames:Record<string,number>[]=[];
    for(let i=0;i<=280;i++){
      const pose=controller.tick(.01,idle,neutral);
      if(i>=125)frames.push(pose);
    }
    return frames;
  };
  const a=sample(0),b=sample(1),c=sample(2),soft=sample(0,.45);
  const peak=(id:string,sign:number)=>{
    const values=a.slice(0,50).map(p=>p[id]*sign);
    return values.indexOf(Math.max(...values));
  };
  assert.ok(peak('Param41',-1)<peak('Param42',1));
  assert.ok(peak('Param42',1)<peak('Param43',1));
  for(let i=11;i<27;i++)assert.ok(a[i+1].Param42-a[i].Param42>.01);
  assert.ok(a[4].Param42<0 && a[34].Param42>.25 && a[62].Param42<0 && a[90].Param42>.18);
  assert.ok(soft[34].Param42<.7*a[34].Param42 && soft[34].Param42>soft[4].Param42);
  assert.ok(b[0].LeanInput>7 && b[67].Param42<0 && b[105].Param42>0);
  assert.ok(c[0].AngleZ>10 && c[109].AngleY < -4);
  for(const path of [a,b,c,soft]){
    for(const [i,p] of path.entries()){
      assert.ok(Math.abs(p.Param43)<.11);
      if(i)assert.ok(Math.abs(p.Param42-path[i-1].Param42)<.035);
    }
  }
});

test('每组手势有躯干参与，提前收手时回正',{skip:!manifest},()=>{
  const controller=new PerformanceController(channels,manifest.motions,true);
  const axes=['PositionX','PositionZ','LeanInput'];
  for(const action of ACTION_CATALOG.actions.filter((a:{kind:string})=>a.kind==='gesture')){
    for(let variant=0;variant<action.variants;variant++){
      controller.reset();
      controller.direct({action_id:action.id,variant});
      const peaks=axes.map(()=>0);
      for(let i=0;i<=90;i++){
        const pose=controller.tick(.02,idle,neutral);
        axes.forEach((key,j)=>{peaks[j]=Math.max(peaks[j],Math.abs(pose[key]??0));});
      }
      assert.ok(peaks.filter(value=>value>2).length>=2,action.id+'/'+variant);
      controller.release({});
      let pose=controller.tick(.02,idle,neutral);
      for(let i=0;i<85;i++)pose=controller.tick(.02,idle,neutral);
      assert.ok(!controller.hasActions(),action.id);
      for(const key of axes)assert.equal(pose[key]??0,0,action.id+' '+key);
    }
  }
});

test('原模型全部动作逐帧检查三版与强弱档，手型互斥、数值限幅、回落完整',{skip:!manifest},()=>{
  const controller=new PerformanceController(channels,manifest.motions,true);
  for (const action of ACTION_CATALOG.actions) {
    if(action.kind==='none')continue;
    for(const strength of [.45,1])for(let variant=0;variant<action.variants;variant++){
      controller.reset();
      const name=action.id+'/'+variant+'/'+strength;
      controller.direct(directionFrom({action_id:action.id,variant,action_strength:strength}));
      let reached=false;
      for(let f=0;f<190;f++){
        const pose=controller.tick(.05,idle,neutral);
        assert.ok(!('ParamMouthOpenY' in pose),name);
        const values=channels.map(p=>pose[p.id]??p.default);
        normalizeHandParameters(values,indices);
        const visible=values[indices.get('Movement1')!]+values[indices.get('Movement2')!]+values[indices.get('Movement3')!];
        assert.ok(visible===0||visible===1,name);
        if(visible===1)reached=true;
        channels.forEach((p,i)=>assert.ok(values[i]>=p.min&&values[i]<=p.max,name+' '+p.id));
        if(f===31){
          assert.ok(MODEL_ACTION_IDS.includes(controller.state().planner_state.last_action));
          assert.equal(!!controller.palmPose(),action.id==='wave');
        }
      }
      if(action.kind==='gesture')assert.ok(reached,name);
      assert.equal(controller.hasActions(),false,name);
    }
  }
});

test('短回复正常结束时让手势做完，缓冲冻结，插话释放并恢复倾听',{skip:!manifest},()=>{
  const c=new PerformanceController(channels,manifest.motions,true);
  const audio=(audio_time_ms:number)=>({speech_id:'b'.repeat(32),phase:'playing',audio_time_ms,energy:.6,beat:.4,bodyBeat:.2});
  c.start({session_id:session},neutral);
  c.direct({action_id:'wave',motion:[{ms:800,turn:.6}]});
  for(let i=1;i<=12;i++)c.tick(.02,audio(i*20),neutral);
  const before=c.actorMs;
  for(let i=0;i<12;i++)c.tick(.02,{...audio(240),phase:'buffering'},neutral);
  assert.equal(c.actorMs,before);
  c.endPlayback(session,true);
  assert.equal(c.active,false);
  for(let i=0;i<26;i++)c.tick(.05,idle,neutral);
  assert.equal(c.state().gestures.phase,'hold');
  for(let i=0;i<70;i++)c.tick(.05,idle,neutral);
  assert.ok(!c.hasActions());
  c.start({session_id:session},neutral);
  c.direct({action_id:'trace'});
  for(let i=1;i<=32;i++)c.tick(.05,audio(i*50),neutral);
  c.endPlayback(session,false);
  for(let i=0;i<35;i++)c.tick(.05,idle,neutral);
  assert.ok(!c.hasActions());
  assert.ok(!c.active);
});
