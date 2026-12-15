import {readMotion,type MotionStep} from '../../../../shared/acting.js';
import {FreeMotion} from '../../free-motion';
import {expressivePlan,SpeechResponse} from '../../co-speech';
import {SpeechBody} from '../../speech-body';
import {SemanticPerformance} from '../../semantic-performance';
import type {SemanticBeat} from '../../../../shared/semantic-acting.js';
import type {Parameter} from './controller';
import {ControlError} from './controller';
import {DEFAULT_MOTION_STYLE,motionStyles} from './motor';
import {appearanceFields,appearanceValues,backgroundChannels,characterExpressionHoldMs,characterExpressionPreviewMs,characterExpressions,defaultAppearance,eyeNames,faceKeys,performanceCapabilities,streamChannels} from './performance-profile';
import {EmotionCurve,validateEmotionTimeline} from './emotion-curve';
import {DEFORMATION_EXPRESSIONS,EYE_ACCENTS,EmotionExpressionLayer} from './emotion-expression';
import {FACE_CHANNELS,OVERLAY_NAMES} from './emotion-profiles';
import {buildAffectVector,EMOTION_LABELS,MOTION_POLICY,emotionCurvePolicy} from './emotion-config';
import {actionById,EMOTION_BINDINGS} from './action-catalog';
import {ActionScheduler} from './action-scheduler';
import {PerformanceClock} from './performance-clock';
import {NATIVE_SCHEMA,validatePlan,type PerformancePlan,type PlanAction} from './performance-plan';
import {BodyMotionLayer,ease} from './body-motion';
import {GestureLibrary,gestureArmChannels} from './gesture-library';
import {PARAM_ACTS,ParamActLayer} from './param-acts';
import {physicsEffectCapabilities} from './physics-effects';
import {isFaceTint} from './face-overlays';
const clamp=(x:number,a=0,b=1)=>Math.min(b,Math.max(a,x));
const fail=(s:string):never=>{throw new ControlError('invalid_performance',s);};
const finite=(x:any,lo:number,hi:number,s:string)=>{if(typeof x!=='number'||!Number.isFinite(x)||x<lo||x>hi)fail(s);return x as number;};
type Track={start:number;values:number[][];channels:string[]};
type Clause={clause:number;text:string;start_fraction:number};
type ExpressionPreview = { requestId: string; bindUntil: number; minimumUntil: number; sessionId?: string };
type Cue={id:string;motion?:MotionStep[];motion_started?:boolean;emotion?:string;expression?:string;intensity:number;until:number;clause?:number;hold_ms:number;started:boolean;action_id?:string;variant:number;action_strength:number;action_hold_ms:number;param_act?:string;param_strength:number;serial:number;action_started?:boolean;source?:'character';mode?:'reaction'|'preview';preview?:ExpressionPreview};

/** One affect state, one acting clock, and one action owner. */
export class PerformanceController{
 id:string|null=null;active=false;actorMs=0;mediaMs=0;motionMs=0;clause=-1;text='';
 private clock=new PerformanceClock();private actionMs=0;private clockBase=0;
 private speechId:string|null=null;private playbackPhase='idle';private clauseStarted=false;private speechBase=0;
 private chatRequestId?: string;
 private utterancePlan:{speechId:string;duration:number;final:boolean;index:number;clauses:Clause[]}|null=null;
 private pendingPlan:{plan:PerformancePlan;input:any}|null=null;private seenPlans=new Set<number>();
 private nativePlans=false;
 private free=new FreeMotion();
 private shyTint=0;
 private response=new SpeechResponse();
 private readonly speechBody?:SpeechBody;
 private semantic=new SemanticPerformance();
 private recovery?:{at:number;values:Record<string,number>};
 private tracks:Track[]=[];private committed=0;private appearance={...defaultAppearance};appearanceOwned=false;
 private cues=new Map<string,Cue>();private cueSerial=0;private face:Record<string,number>={};
 private history:{at:number;values:number[]}[]=[];private lastSample=-100;
 private lastValues:Record<string,number>={};private lastVelocity:Record<string,number>={};
 private currentBase:Record<string,number>={};private channelMeta:Parameter[];
 private actionHistory:any[]=[];private planHistory:any[]=[];private seenArmCount=0;private seenBodyCount=0;
 private motionStyle:'restrained'|'natural'|'lively'=DEFAULT_MOTION_STYLE;
 private affect=new EmotionCurve();private expression=new EmotionExpressionLayer();
 private automaticEmotion='neutral';private gestures:GestureLibrary;private body=new BodyMotionLayer();private scheduler:ActionScheduler;private paramActs:ParamActLayer;
 constructor(private parameters:Parameter[],motions:any[]=[],palm=false,continuousBody=true){
  if(continuousBody)this.speechBody=new SpeechBody();
  this.channelMeta=parameters.filter(p=>streamChannels.includes(p.id));this.gestures=new GestureLibrary(motions,41,palm);
  this.paramActs=new ParamActLayer(parameters);
  this.scheduler=new ActionScheduler({
   requestGesture:req=>this.gestures.request(req,this.actionMs,{...this.currentBase,...this.lastValues},this.lastVelocity),
   requestBody:req=>this.body.request(req,this.actionMs),
   release:cue=>{this.gestures.release(this.actionMs,cue);this.body.release(this.actionMs,cue);},
   pose:()=>{const g=this.gestures.state(this.actionMs),b=this.body.state(this.actionMs),a=this.paramActs.state(this.actionMs);return {active:!!(g.active||b.active||a.active),phase:g.active?g.phase:b.active?(b.phase==='release'?'exit':b.phase):a.active?(a.phase??'hold'):'idle'};},
   gaps:()=>this.gaps(),
  },{sameActionWindowMs:MOTION_POLICY.same_action_window_ms});
 }
 private gaps(){const s=motionStyles[this.motionStyle];return {arm:s.gap,body:s.bodyGap};}
 private clearSpeechCues(keepCharacterExpression: boolean) {
  for (const [id, cue] of this.cues) {
   if (!keepCharacterExpression || cue.source !== 'character') this.cues.delete(id);
  }
  if (!this.cues.size) this.expression.reset(keepCharacterExpression);
 }
 private bindPreview(cue: Cue) {
  const preview = cue.preview;
  if (preview && this.active && this.id && preview.requestId === this.chatRequestId && this.actorMs < preview.bindUntil) {
   preview.sessionId = this.id;
   cue.until = this.actorMs + 600000;
  }
 }
 finishReply(id: string) {
  if (id !== this.id) return { completed: false };
  this.chatRequestId = undefined;
  for (const cue of this.cues.values()) {
   if (cue.preview?.sessionId !== id) continue;
   cue.until = Math.max(cue.preview.minimumUntil, this.actorMs + characterExpressionPreviewMs.afterSpeech);
   delete cue.preview;
  }
  return { completed: true };
 }
 // Release the speech clock without cutting off a directed action on a short reply.
 endPlayback(id:string,completed:boolean){
  if(!this.active||this.id!==id)return;
  this.semantic.begin();
  const values:Record<string,number>={};
  for(const key of backgroundChannels){
   const value=this.sample(this.motionMs,key);
   if(value!==undefined)values[key]=value;
  }
  this.recovery={at:this.actorMs,values};
  if(!completed){this.release({});this.cancel(id);return;}
  this.finishReply(id);
  this.active=false;this.tracks=[];this.speechId=null;this.utterancePlan=null;this.pendingPlan=null;
  this.scheduler.discardPendingModel();
  if(!this.directorActionBusy())this.scheduler.release();
 }
 start(p:any,current:Record<string,number>){
  if(typeof p.session_id!=='string'||!/^[a-f0-9]{32}$/.test(p.session_id))fail('session_id 不合法');
  if(p.motion_style!==undefined&&!['restrained','natural','lively'].includes(p.motion_style))fail('motion_style 不合法');
  if (this.id) this.finishReply(this.id);
  this.semantic.begin();
  this.free.release(this.actorMs);this.scheduler.release();this.scheduler.nextReply(this.clock.now);this.paramActs.release(this.actorMs);this.id=p.session_id;this.active=true;this.motionStyle=p.motion_style??DEFAULT_MOTION_STYLE;
  this.chatRequestId = p.chat_request_id;
  // Never rewind the sampler clock while a native exit is still in progress.
  this.clockBase=this.clock.now;this.actorMs=this.actionMs=this.clock.now;this.mediaMs=this.motionMs=this.speechBase=0;
  this.speechId=null;this.clause=-1;this.text='';this.clauseStarted=false;this.utterancePlan=null;this.pendingPlan=null;this.seenPlans.clear();
  this.affect.unbind();this.clearSpeechCues(true);this.tracks=[];this.committed=0;this.history=[];this.lastSample=-100;
  for (const cue of this.cues.values()) this.bindPreview(cue);
  this.lastValues={...current};this.lastVelocity={};this.currentBase={...current};this.actionHistory=[];this.planHistory=[];
  this.seenArmCount=this.gestures.state(this.actionMs).count;this.seenBodyCount=this.body.state(this.actionMs).count;
  return this.state();
 }
 require(id:any){if(!this.active||id!==this.id)throw new ControlError('performance_cancelled','该表演会话已停止');}
 clearConversationHistory(){this.scheduler.clear();this.nativePlans=false;this.speechBody?.reset();this.semantic=new SemanticPerformance();}
 utterance(p:any){
  this.require(p.session_id);finite(p.audio_duration_ms,1,90000,'音频时长不合法');
  if(typeof p.audio_duration_final!=='boolean'||typeof p.text!=='string'||typeof p.speech_id!=='string'||!/^[a-f0-9]{32}$/.test(p.speech_id))fail('连续表演分段不合法');
  const timeline=validateEmotionTimeline(p.affect_timeline,p.text);
  if(!Array.isArray(p.clauses)||!p.clauses.length)fail('缺少语义分段');
  if(p.clauses.some(r=>!r||Object.keys(r).some(k=>!['clause','text','start_fraction'].includes(k))))fail('语义分段只接受元数据，动作在播放时规划');
  const clauses:Clause[]=p.clauses.map((r:any)=>{if(!Number.isInteger(r.clause)||r.clause<0||typeof r.text!=='string'||!r.text.trim()||!p.text.includes(r.text)||typeof r.start_fraction!=='number'||!Number.isFinite(r.start_fraction)||r.start_fraction<0||r.start_fraction>=1)fail('语义分段不合法');return {clause:r.clause,text:r.text,start_fraction:r.start_fraction};});
  if(clauses[0].start_fraction!==0||clauses.some((r,i)=>i>0&&(r.clause<=clauses[i-1].clause||r.start_fraction<=clauses[i-1].start_fraction)))fail('语义分段顺序不合法');
  this.semantic.begin(p.expect_score===true);
  this.speechBase=this.mediaMs;this.speechId=p.speech_id;this.clause=clauses[0].clause;this.text=clauses[0].text;this.clauseStarted=false;
  this.scheduler.discardPendingModel();
  this.pendingPlan=null;this.utterancePlan={speechId:p.speech_id,duration:p.audio_duration_ms,final:p.audio_duration_final,index:0,clauses};
  this.affect.bind(timeline,p.speech_id,p.audio_duration_ms);return this.state();
 }
 finishSpeech(id:string,duration:number){if(!this.active||id!==this.speechId)return;finite(duration,1,90000,'音频时长不合法');if(this.utterancePlan){this.utterancePlan.duration=duration;this.utterancePlan.final=true;}this.affect.retime(id,duration);}
 offerScore(speechId:string,beats?:SemanticBeat[]){
  if(!this.active||speechId!==this.speechId||!this.utterancePlan||this.directorActionBusy())return false;
  const accepted=this.semantic.offer(beats,this.mediaMs-this.speechBase,this.utterancePlan.duration);
  if(accepted)this.pendingPlan=null;
  return accepted;
 }
 offerPlan(p:any){
  this.require(p.session_id);const plan=validatePlan(p.plan,p.clause);
  if(p.speech_id!==this.speechId||p.clause!==this.clause||!this.clauseStarted||this.seenPlans.has(p.clause))return {accepted:false,reason:'stale_or_duplicate'};
  const affect=this.affect.state();
  this.nativePlans=plan.schema===NATIVE_SCHEMA;
  const selected=this.nativePlans ? plan :
   expressivePlan(plan,affect.dominant_label,affect.intensity,(this.utterancePlan?.duration??0)-(this.mediaMs-this.speechBase));
  this.seenPlans.add(p.clause);
  this.semantic.remember(selected.action);
  if(!this.semantic.active)this.pendingPlan={plan:selected,input:p.input};
  return {accepted:true};
 }
 cancel(id?:string){
  if(id!==undefined&&id!==this.id)return {cancelled:false};
  if (id !== undefined) this.finishReply(id);
  else this.chatRequestId = undefined;
  this.semantic=new SemanticPerformance();
  this.active=false;this.tracks=[];this.clearSpeechCues(id!==undefined);this.pendingPlan=null;this.speechId=null;this.utterancePlan=null;
  this.affect.reset();this.free.release(this.actorMs);this.paramActs.release(this.actionMs);this.scheduler.release();this.scheduler.clear();this.automaticEmotion='neutral';return {cancelled:true};
 }
 reset(){this.cancel();this.free.clear();this.shyTint=0;this.response=new SpeechResponse();this.speechBody?.reset();this.recovery=undefined;this.paramActs.clear();this.id=null;this.gestures.clear();this.body.clear();this.appearanceOwned=false;this.appearance={...defaultAppearance};this.face={};this.history=[];this.lastValues={};this.lastVelocity={};this.planHistory=[];this.actionHistory=[];}
 detach(){const appearance=this.getAppearance(),owned=this.appearanceOwned;this.reset();this.appearance=appearance;this.appearanceOwned=owned;}
 updateAppearance(p:any){if(!p||typeof p!=='object'||Array.isArray(p)||!Object.keys(p).length)fail('外观设置不能为空');for(const [k,v] of Object.entries(p))if(!Object.hasOwn(appearanceFields,k)||!(appearanceFields[k] as any[]).includes(v))fail('不支持的外观选项：'+k);Object.assign(this.appearance,p);return {...this.appearance};}
 getAppearance(){return {...this.appearance};}
 express(p: Record<string, unknown>) {
  if (Object.keys(p).some(key => !['expression', 'intensity', 'hold_ms', 'cue_id', 'mode', 'chat_request_id'].includes(key))) fail('表情指令包含不支持的字段');
  const { expression, intensity = .85, cue_id, mode = 'reaction', chat_request_id } = p;
  if (typeof expression !== 'string' || !characterExpressions.includes(expression)) fail('不支持的角色表情');
  if (mode !== 'reaction' && mode !== 'preview') fail('不支持的表情播放模式');
  const sustained = mode === 'preview' && !(EYE_ACCENTS as readonly unknown[]).includes(expression);
  const timing = sustained ? characterExpressionPreviewMs : characterExpressionHoldMs;
  const hold = p.hold_ms === undefined ? timing.default : p.hold_ms;
  finite(intensity, .1, 1, '角色表情强度不合法');
  if (!Number.isInteger(hold)) fail('角色表情时长需为整数毫秒');
  const holdMs = finite(hold, characterExpressionHoldMs.min, timing.max, '角色表情时长不合法');
  const receipt = this.direct({ expression, intensity, hold_ms: holdMs, cue_id }, 'character');
  const cue = this.cues.get(receipt.cue_id)!;
  cue.mode = sustained ? 'preview' : 'reaction';
  if (sustained && p.hold_ms === undefined && typeof chat_request_id === 'string' && chat_request_id) {
   // A long model response can begin after the initial look has already finished.
   cue.preview = { requestId: chat_request_id, minimumUntil: cue.until, bindUntil: this.actorMs + 150000 };
   this.bindPreview(cue);
  }
  return { ...receipt, mode: cue.mode, hold_ms: holdMs };
 }
 direct(p:any, source?: 'character'){
  if(p.session_id!==undefined)this.require(p.session_id);
  const motion=readMotion(p.motion);
  const allowed=['motion','session_id','cue_id','emotion','expression','intensity','hold_ms','clause','action_id','variant','action_strength','action_hold_ms','param_act','param_act_strength'];
  if(Object.keys(p).some(k=>!allowed.includes(k)))fail('导演指令包含不支持的字段');
  const id=p.cue_id??crypto.randomUUID();if(typeof id!=='string'||!id.length||id.length>128)fail('cue_id 不合法');
  if(p.emotion!==undefined&&!EMOTION_LABELS.includes(p.emotion))fail('不支持的原生情绪');
  if(p.expression!==undefined&&!Object.hasOwn(faceKeys,p.expression)&&p.expression!=='normal'&&!DEFORMATION_EXPRESSIONS.includes(p.expression))fail('不支持的表情');
  if(p.action_id!==undefined&&!actionById(p.action_id))fail('动作未注册');
  if(p.param_act!==undefined&&(typeof p.param_act!=='string'||!PARAM_ACTS.some(act=>act.id===p.param_act)))fail('姿势未注册');
  if(p.param_act!==undefined&&!this.paramActs.available(p.param_act))fail('当前模型不支持该姿势');
  if(!motion&&p.emotion===undefined&&p.expression===undefined&&p.action_id===undefined&&p.param_act===undefined)fail('导演指令需要情绪、表情、动作或姿势');
  if(p.variant!==undefined&&(!Number.isInteger(p.variant)||p.variant<0||p.variant>2))fail('variant 必须为 0～2');
  if(p.action_id!==undefined&&(p.variant??0)>=actionById(p.action_id)!.variants)fail('该动作不支持所选变体');
  if(p.clause!==undefined&&(!Number.isInteger(p.clause)||p.clause<0))fail('clause 不合法');
  const intensity=finite(p.intensity??.7,0,1,'intensity 不合法'),hold=finite(p.hold_ms??(p.action_id==='trace'?7900:3000),0,600000,'hold_ms 不合法');
  const paramStrength=finite(p.param_act_strength??1,0,1,'param_act_strength 不合法');
  const paramDuration=p.param_act?PARAM_ACTS.find(act=>act.id===p.param_act)!.duration_ms:undefined;
  const body=!motion&&p.action_id===undefined&&p.emotion&&intensity>0?EMOTION_BINDINGS.get(p.emotion)?.action:null;
  const action=p.action_id??body?.id??(p.emotion==='neutral'?'none':undefined);
  const strength=finite(p.action_strength??(body?body.strength*intensity:1),0,1,'action_strength 不合法'),actionHold=finite(p.action_hold_ms??body?.hold_ms??(actionById(action)?.planner_alias?actionById(action)!.default_hold_ms:1400),0,6000,'action_hold_ms 不合法');
  this.semantic.begin();
  const started=p.clause===undefined||p.clause<this.clause||p.clause===this.clause&&this.clauseStarted;
  this.scheduler.release(undefined,id);this.cues.delete(id);this.cues.set(id,{id,motion,emotion:p.emotion,expression:p.expression,intensity,until:started?this.actorMs+(paramDuration??hold):Infinity,clause:p.clause,hold_ms:paramDuration??hold,started,action_id:action,variant:p.variant??body?.variant??0,action_strength:strength,action_hold_ms:actionHold,param_act:p.param_act,param_strength:paramStrength,serial:++this.cueSerial,...(source?{source}:{})});
  return {cue_id:id};
 }
 release(p:any){
  this.free.release(this.actorMs,p.cue_id);
  if(p.cue_id!==undefined)this.cues.delete(p.cue_id);
  else {this.cues.clear();this.semantic.begin();this.pendingPlan=null;}
  this.scheduler.release(undefined,p.cue_id);this.paramActs.release(this.actionMs,p.cue_id);return {released:true};
 }
 private preparation(a:PlanAction,native=true){
  const kind=actionById(a.id)?.kind;
  return kind==='gesture'?this.gestures.preparationMs(a.id as any,a.variant):native&&a.id==='startle'?225:kind==='body'?700:0;
 }
 private semanticAction(audio:number){
  const t=this.utterancePlan!;
  const cue=this.semantic.due(audio,t.duration,a=>this.preparation(a));
  if(!cue)return;
  const {action,index,anchor,lead,expired}=cue;
  // A late cue must never cut into another native entry or wait in a queue
  // that could fire after the corresponding phrase has finished.
  const busy=this.gestures.active||this.body.active||this.directorActionBusy()||this.scheduler.state().pending;
  const answer=expired?{committed:false,reason:'missed_window'}:busy?{committed:false,reason:'occupied'}:
   this.scheduler.request({...action,event_id:'semantic:'+this.clause+':'+index,source:'model'},
    {actionMs:this.actionMs,playing:true});
  if(answer.committed)this.semantic.committed(audio);
  this.planHistory.push({clause:this.clause,at_ms:this.actionMs,plan:{action},performed_action:action,
   input:{source:'semantic',index},timing:{anchor_audio_ms:anchor,start_audio_ms:audio,
    preparation_ms:lead,duration_final:t.final,method:'semantic_anchor'},...answer});
  this.planHistory=this.planHistory.slice(-32);
 }
 private at(track:Track,time:number,id:string){
  const j=track.channels.indexOf(id);if(j<0)return undefined;
  const pos=clamp((time-track.start)/50,0,track.values.length-1),i=Math.min(track.values.length-2,Math.floor(pos)),u=pos-i;
  const a=track.values[i][j],b=track.values[i+1][j],va=(track.values[Math.min(track.values.length-1,i+1)][j]-track.values[Math.max(0,i-1)][j])/(i===0?50:100),vb=(track.values[Math.min(track.values.length-1,i+2)][j]-a)/(i+2>=track.values.length?50:100);
  return (2*u**3-3*u*u+1)*a+(u**3-2*u*u+u)*50*va+(-2*u**3+3*u*u)*b+(u**3-u*u)*50*vb;
 }
 private sample(time:number,id:string){const t=[...this.tracks].reverse().find(t=>t.start<=time);return t?this.at(t,time,id):undefined;}
 chunk(p:any){
  this.require(p.session_id);const {channels,values}=p,start=finite(p.start_ms,0,86400000,'start_ms 不合法');
  if(!Array.isArray(channels)||!channels.length||new Set(channels).size!==channels.length||channels.some(id=>!(backgroundChannels as readonly string[]).includes(id)||!this.parameters.some(p=>p.id===id)))fail('动作通道不合法');
  if(!Array.isArray(values)||values.length!==24||values.some(r=>!Array.isArray(r)||r.length!==channels.length||r.some(x=>typeof x!=='number'||!Number.isFinite(x))))fail('需要 24 帧有限动作值');
  if(start<this.motionMs-80||start<this.committed-1)return {accepted:false,reason:'late_or_committed'};
  const bounded=values.map((r:number[])=>r.map((x,j)=>{const p=this.parameters.find(q=>q.id===channels[j])!;return clamp(x,p.min,p.max);}));
  for(let j=0;j<channels.length;j++){
   const id=channels[j],p0=this.sample(start,id)??bounded[0][j],v0=(this.sample(start+1,id)??p0)-p0,p1=bounded[3][j],v1=(bounded[4][j]-bounded[2][j])/100;
   for(let i=0;i<3;i++){const u=i/3;bounded[i][j]=(2*u**3-3*u*u+1)*p0+(u**3-2*u*u+u)*150*v0+(-2*u**3+3*u*u)*p1+(u**3-u*u)*150*v1;}
  }
  this.tracks=this.tracks.filter(t=>t.start<start).slice(-8);this.tracks.push({start,values:bounded,channels});this.committed=start+400;return {accepted:true,committed_until_ms:this.committed};
 }
 private directorActionBusy(){return this.free.active||this.paramActs.active||[...this.cues.values()].some(c=>c.started&&c.action_id!==undefined&&this.actorMs<c.until);}
 private nextClause(audio:number){
  const t=this.utterancePlan;if(!t)return;
  while(t.index+1<t.clauses.length&&audio>=t.clauses[t.index+1].start_fraction*t.duration){const c=t.clauses[++t.index];this.clause=c.clause;this.text=c.text;this.pendingPlan=null;this.scheduler.discardPendingModel();}
 }
 tick(dt:number,speech:any,base:Record<string,number>){
  this.currentBase=base;this.clock.step(dt,speech);const delta=this.clock.delta/1000;
  this.actorMs=this.actionMs=this.clock.now;this.playbackPhase=speech.phase??'idle';
  this.motionMs=Math.max(this.motionMs,this.clock.now-this.clockBase);
  this.affect.tick(delta,speech,this.active);
  const affect=this.affect.state();this.automaticEmotion=affect.emotion;
  const display=Object.fromEntries(EMOTION_LABELS.map(label=>[label,emotionCurvePolicy.response_mix*affect.response[label]+(1-emotionCurvePolicy.response_mix)*affect.mood[label]]));
  if(this.active&&speech.speech_id===this.speechId){
   const audio=Math.max(0,speech.audio_time_ms??0);this.mediaMs=Math.max(this.mediaMs,this.speechBase+audio);
   if(speech.phase==='playing'){this.clauseStarted=true;this.nextClause(audio);}
  }
  // Cue lifetimes and transitions use exactly the same frozen-or-advancing delta.
  for(const [id,c] of this.cues){
   if(!c.started&&(c.clause===undefined||c.clause<this.clause||c.clause===this.clause&&this.clauseStarted)){c.started=true;c.until=this.actorMs+c.hold_ms;}
   if(!c.started)continue;
   if(this.actorMs>=c.until){
    if(!c.preview||c.preview.sessionId||this.actorMs>=c.preview.bindUntil){this.paramActs.release(this.actorMs,id);this.scheduler.release(undefined,id);this.cues.delete(id);}
    continue;
   }
   if(delta>0&&c.motion&&!c.motion_started){
    this.scheduler.discardPendingModel();
    if(!c.action_id){this.gestures.release(this.actionMs);this.body.release(this.actionMs);}
    this.free.play(c.motion,this.actorMs,id,c.action_strength);c.motion_started=true;
   }
   if(delta>0&&c.param_act!==undefined&&!c.action_started){
    this.scheduler.discardPendingModel();this.gestures.release(this.actionMs);this.body.release(this.actionMs);
    if(this.paramActs.request({id:c.param_act,strength:c.param_strength,at:this.actionMs,cue_id:id},this.currentBase)){
     c.action_started=true;this.actionHistory.push({part:'param_act',name:c.param_act,variant:0,at:this.actionMs,source:'director'});this.actionHistory=this.actionHistory.slice(-32);
    }
   }
   if(delta>0&&c.action_id!==undefined&&!c.action_started){
    if(this.paramActs.active)this.paramActs.release(this.actionMs);
    this.scheduler.request({id:c.action_id,event_id:'director:'+c.serial,source:'director',cue_id:id,variant:c.variant,strength:c.action_strength,hold_ms:c.action_hold_ms},{actionMs:this.actionMs,playing:true});c.action_started=true;
   }
  }
  const playing=this.active&&this.clauseStarted&&speech.phase==='playing'&&speech.speech_id===this.speechId;
  const position=this.mediaMs-this.speechBase;
  const intent=this.semantic.mix(delta,position,this.utterancePlan?.duration??0,playing,display);
  if(playing&&delta>0&&this.semantic.active)this.semanticAction(position);
  if(this.active&&this.clauseStarted&&speech.phase==='idle')this.scheduler.discardPendingModel();
  if(this.pendingPlan&&playing){
   const row=this.pendingPlan,t=this.utterancePlan!,clauseStart=t.clauses[t.index].start_fraction*t.duration,clauseEnd=(t.clauses[t.index+1]?.start_fraction??1)*t.duration;
   const a=row.plan.action,kind=actionById(a.id)?.kind,native=row.plan.schema===NATIVE_SCHEMA;
   // A startle reaches its first recoil at 225 ms, well before its 700 ms entry ends.
   const lead=this.preparation(a,native);
   const anchor=clauseStart+(clauseEnd-clauseStart)*a.onset_fraction,begin=Math.max(clauseStart,anchor-lead);
   if((speech.audio_time_ms??0)>=begin&&!this.semantic.defer(position,t.duration,lead)){
    this.pendingPlan=null;
    // Don't rush a full arm switch into the final syllable. Keep the model's
    // continuous head and gaze. Explicit director requests have their own clock.
    const tooShort=native&&kind==='gesture'&&clauseEnd-(speech.audio_time_ms??0)<lead+160;
    const answer=tooShort?{committed:false,reason:'insufficient_lead'}:
     this.scheduler.requestPlan(row.plan,{actionMs:this.actionMs,playing:true,directorBusy:this.directorActionBusy()});
    if(answer.committed&&a.id!=='none')this.semantic.committed(position);
    this.planHistory.push({clause:this.clause,at_ms:this.actionMs,plan:row.plan,performed_action:a,input:row.input,timing:{anchor_audio_ms:anchor,start_audio_ms:speech.audio_time_ms??0,preparation_ms:lead,duration_final:t.final,method:'text_fraction_on_audio'},...answer});this.planHistory=this.planHistory.slice(-32);
   }
  }
  this.scheduler.tick({actionMs:this.actionMs,playing:delta>0,directorBusy:this.directorActionBusy()});
  const cues=[...this.cues.values()].filter(c=>c.started&&this.actorMs<c.until);
  const emotion=[...cues].reverse().find(c=>c.emotion!==undefined),expression=[...cues].reverse().find(c=>c.expression!==undefined);
  const result:Record<string,number>={},automatic={...base};
  for(const id of backgroundChannels){const value=this.sample(this.motionMs,id),p=this.parameters.find(p=>p.id===id);if(value!==undefined&&p){result[id]=automatic[id]=clamp(value,p.min,p.max);}}
  if(this.recovery){
   const blend=ease((this.actorMs-this.recovery.at)/480);
   for(const [key,value] of Object.entries(this.recovery.values)){
    const target=automatic[key]??0;
    result[key]=automatic[key]=value+(target-value)*blend;
   }
   if(blend>=1)this.recovery=undefined;
  }
  // Read the underlying trajectory before authored poses take ownership.
  const dynamics=this.speechBody?.tick(delta,this.active?speech:{phase:'idle'},
    intent?{response:display,effective:display}:affect,result,
    this.gestures.window(this.actionMs),this.body.state(this.actionMs),this.free.active||this.paramActs.active,intent);
  const offset=this.body.tick(this.actionMs);
  for(const [id,value] of Object.entries(offset)){const p=this.parameters.find(p=>p.id===id);if(p)result[id]=automatic[id]=clamp((automatic[id]??p.default)+value,p.min,p.max);}
  // Gesture exit already blends against automatic, which includes the body once.
  const gesture=this.gestures.tick(this.actionMs,automatic);
  for(const [id,value] of Object.entries(gesture)){const p=this.parameters.find(p=>p.id===id);if(p)result[id]=clamp(value,p.min,p.max);}
  const arm=this.gestures.state(this.actionMs),body=this.body.state(this.actionMs);
  const accents=this.response.tick(delta,speech,arm);
  for(const [id,value] of Object.entries(accents)){
   if(Math.abs(value)<.0001)continue;
   const p=this.parameters.find(p=>p.id===id);
   if(p)result[id]=clamp((result[id]??base[id]??p.default)+value,p.min,p.max);
  }
  // Director param acts own their channels last: hands/lean/face and postWaves.
  const paramAct=this.paramActs.tick(this.actionMs,this.currentBase);
  for(const [id,value] of Object.entries(paramAct)){const p=this.parameters.find(p=>p.id===id);if(p)result[id]=clamp(value,p.min,p.max);}
  const acting=arm.active?arm:body.active?body:null,accent=acting? actionById(acting.name!)?.eye_accents?.[acting.variant!]:null;
  const face=this.expression.update(display,delta,this.actorMs,emotion?{label:emotion.emotion!,intensity:emotion.intensity,serial:emotion.serial}:null,expression?{name:expression.expression!,intensity:expression.intensity,serial:expression.serial}:null,
   acting&&accent?{key:`${acting.name}:${acting.count}`,name:accent,elapsed_ms:acting.elapsed_ms!-(arm.active?this.gestures.preparationMs(arm.name!,arm.variant):700)}:null);
  for(const name of OVERLAY_NAMES)this.face[name]=face.overlay[name]??0;
  for(const name of eyeNames.slice(1))this.face[name]=face.eye===name?1:0;
  if(arm.active&&arm.count!==this.seenArmCount){this.actionHistory.push({part:'arm',name:arm.name,variant:arm.variant,at:this.actionMs,source:arm.source});this.seenArmCount=arm.count;}
  if(body.active&&body.count!==this.seenBodyCount){this.actionHistory.push({part:'body',name:body.name,variant:body.variant,at:this.actionMs,source:body.source});this.seenBodyCount=body.count;}
  this.actionHistory=this.actionHistory.slice(-32);
  for(const id of FACE_CHANNELS){const p=this.parameters.find(p=>p.id===id);if(p)result[id]=clamp((result[id]??base[id]??p.default)+(face.face[id]??0),p.min,p.max);}
  const contact=arm.active&&['giggle','listen','ponder'].includes(arm.name!);
  for(const [id,value] of Object.entries(this.free.sample(this.actorMs))){
   const p=this.parameters.find(p=>p.id===id);
   // Keep a raised hand near its facial contact point. The eyes stay free.
   const gain=contact&&(backgroundChannels as readonly string[]).includes(id)&&!id.startsWith('ParamEye') ? .24 : 1;
   if(p)result[id]=clamp((result[id]??base[id]??p.default)+gain*value,p.min,p.max);
  }
  for (const [name, key] of Object.entries(faceKeys)) {
   const weight = clamp(this.face[name] ?? 0);
   if (this.id || cues.length || (isFaceTint(name) && weight > 0)) result[key] = weight;
  }
  const shy=body.active && body.name==='shy' && !expression && body.phase!=='release' && body.phase!=='exit';
  this.shyTint+=((shy ? .78*body.strength! : 0)-this.shyTint)*(1-Math.exp(-delta*(shy ? 4 : 7)));
  if(this.shyTint>.001)result.key7=Math.max(result.key7??0,this.shyTint);
  if(this.appearanceOwned||this.id)Object.assign(result,appearanceValues(this.appearance));
  const composed:Record<string,number>={};for(const p of this.channelMeta)composed[p.id]=result[p.id]??base[p.id]??p.default;
  if(delta>0){
   for(const [id,value] of Object.entries(composed)){this.lastVelocity[id]=(value-(this.lastValues[id]??value))/(delta*1000);this.lastValues[id]=value;}
   if(this.actorMs-this.lastSample>=49){this.history.push({at:this.actorMs,values:this.channelMeta.map(p=>composed[p.id])});this.history=this.history.slice(-20);this.lastSample=this.actorMs;}
  }
  // The network predicts an absolute pose from its previous output. Feeding
  // the extra displacement back as a new starting pose accumulates drift.
  // Both network history and native hand transitions stay in base coordinates.
  if(dynamics)for(const offsets of [dynamics.background,dynamics.arm]){
   for(const [id,value] of Object.entries(offsets)){
    if(!value)continue;
    const p=this.channelMeta.find(p=>p.id===id);
    if(p)result[id]=clamp(composed[id]+value,p.min,p.max);
   }
  }
  return result;
 }
 rememberPose(values:Record<string,number>){for(const id of [...gestureArmChannels,...backgroundChannels])if(values[id]!==undefined)this.lastValues[id]=values[id];}
 get nearCheek(){return this.gestures.nearCheek;}
 get tracking(){return this.gestures.tracking;}
 target(x:number,y:number){this.gestures.follow.target(x,y,this.actorMs);}
 observeTip(vertices:Float32Array){this.gestures.follow.observe(vertices);}
 palmPose(){return this.gestures.palmPose(this.actionMs);}
 hasActions(){const s=this.scheduler.state();return this.free.active||this.cues.size>0||this.gestures.active||this.body.active||this.paramActs.active||!!s.active_segment||!!s.pending;}
 capabilities(){return {...performanceCapabilities(this.parameters,this.nativePlans),action_groups:this.gestures.capabilities(),body_motions:this.body.capabilities(),param_acts:this.paramActs.capabilities(),physics_effects:physicsEffectCapabilities(this.parameters),plan_policy:'native28_motion',minimum_gap_ms:this.gaps(),director_priority:true,motion_backends:['groups']};}
 state(){
  const a=this.affect.state(),directed=[...this.cues.values()].reverse().find(c=>c.started&&this.actorMs<c.until&&c.emotion!==undefined)?.emotion;
  const vector=this.active?buildAffectVector({response:a.response,mood:a.mood,tension:a.tension,vad:a.vad,intensity:a.intensity,style:this.motionStyle}):null;
  return {session_id:this.id,active:this.active,driver:'native28_motion',motion_driver:'native28_motion',motion_backend:'groups',motion_style:this.motionStyle,
   motion_actions:this.gestures.state(this.actionMs),body_action:this.body.state(this.actionMs),action_plan:this.scheduler.state(),plan_history:this.planHistory,action_history:this.actionHistory,
   semantic:this.semantic.snapshot(),speech_body:this.speechBody?.snapshot(),planner_state:this.scheduler.history(this.actionMs),action_clock_ms:this.actionMs,actor_ms:this.actorMs,media_ms:this.mediaMs,motion_ms:this.motionMs,playback_phase:this.playbackPhase,
   clause:this.clause,clause_started:this.clauseStarted,speech_id:this.speechId,text:this.text,committed_until_ms:this.committed,
   utterance:this.utterancePlan?{speech_id:this.speechId,duration_ms:this.utterancePlan.duration,duration_final:this.utterancePlan.final,index:this.utterancePlan.index,clauses:this.utterancePlan.clauses.length}:null,
   emotion:directed??this.automaticEmotion,automatic_emotion:this.automaticEmotion,affect:a,affect_vector:vector,expression:this.expression.state(),
   emotion_pose:{...Object.fromEntries(Object.entries(faceKeys).map(([n,k])=>[k,this.face[n]??0])),...this.face},expressions:Object.fromEntries(Object.entries(faceKeys).map(([n,k])=>[k,this.face[n]??0])),
   gestures:this.gestures.state(this.actionMs),body_motion:this.body.state(this.actionMs),param_act:this.paramActs.state(this.actionMs),directives:[...this.cues.values()].map(({preview,...c})=>({...c,until:Number.isFinite(c.until)?c.until:null,...(preview?.sessionId?{preview_session_id:preview.sessionId}:{})})),
   channels:this.channelMeta.map(p=>p.id),values:this.channelMeta.map(p=>this.lastValues[p.id]??p.default),velocity:this.channelMeta.map(p=>this.lastVelocity[p.id]??0),history:this.history.map(h=>h.values),motion_backends:['groups']};
 }
}
