/** Finite, coordinated acting beats. Values are offsets on the existing body
 * inputs, never arm joints or physics outputs. No perpetually looping sway. */
import type {Posture} from './performance-plan';
export const bodyChannels=['AngleX','AngleY','AngleZ','PositionX','PositionY','PositionZ','LeanInput'];
export const bodyMotionNames=['lean','sway','nod','tilt','turn','cajole','shake','tremble','proud','startle','shy','scan'] as const;
export type BodyMotionName=typeof bodyMotionNames[number];
export const bodyMotionLabels:Record<BodyMotionName,string>={lean:'前倾与回身',sway:'躯干轻摇与重心转移',nod:'点头与俯身',tilt:'歪头与侧倾',turn:'侧首与转身',cajole:'撒娇 · 前倾轻扭',shake:'摇头表达反对',tremble:'紧张与害怕的轻颤',proud:'得意 · 邀功与昂首',startle:'吓一跳',shy:'害羞偷看',scan:'东张西望'};
export const bodyMotionVariants:Record<BodyMotionName,string[]>={
 startle:['后缩睁眼，慢慢放松','侧闪后回头确认','一惊，再凑近确认'],
 shy:['低头再抬眼偷看','侧身躲开，偷偷回望','先偷瞄，再缩肩低头'],
 scan:['先左后右，再回正','看向右上，再转到左下','快速瞥向左边，再探身确认'],
 lean:['轻轻前倾靠近，再自然回身','前倾停一下，再退回重心','歪头后前倾探身'],
 sway:['左右轻摇，幅度逐次收小','移重心停留，再轻轻回摆','轻摇后向前靠近'],
 nod:['一次明确点头，躯干稍后跟随','一深一浅两次点头','稍抬下巴，再点头确认'],
 tilt:['先歪头，躯干稍后侧倾','反向歪头，再前倾回应','左右端详，最后自然回正'],
 turn:['先侧首，再带动躯干','侧首停留，再转回正面','视线扫过两侧，身体轻轻跟随'],
 cajole:['前倾歪头，左右轻扭两次','先侧首，再靠近轻扭并停留','前倾画小弧，再歪头望过来'],
 shake:['轻摇头两次','先收身，再明确摇头','侧首后摇头一次'],
 tremble:['害怕时收身轻颤','紧张时微微发抖','短暂一颤后慢慢放松'],
 proud:['前倾邀功、轻扭并眨眨眼','后仰昂首、得意 wink','抬头挺身、自信停留'],
};
export type ActingTime={t:number;enter:number;holdEnd:number;exit:number};
export const ease=(x:number)=>{x=Math.min(1,Math.max(0,x));return x*x*x*(10+x*(-15+6*x));};
type Pose=Record<string,number>;

// The model supplies signed controls in character space. Transfer the weight
// first, then let the rib cage follow. Physical contacts get less displacement.
export function applyPosture(pose:Pose,name:string,p:Posture,time:ActingTime,
  strength:number,background?:Pose) {
  const {t,enter,holdEnd,exit}=time;
  const contact=['giggle','listen','ponder','thanks','chest'].includes(name);
  const weight=strength*(contact ? .38 : 1);
  const ramp=(delay:number,fall:number)=>ease((t-delay)/(enter-delay))*(1-ease((t-holdEnd)/(exit*fall)));
  const hips=ramp(75,.93)*weight;
  const ribs=ramp(200,.79)*weight;
  const settle=1-.43*ease((t-enter-300)/1150);
  pose.PositionX+=4.8*p.shift*hips*settle;
  pose.PositionZ-=5.6*p.shift*ribs*settle;
  pose.LeanInput-=6.2*p.lean*ribs*settle;
  pose.PositionY-=1.2*Math.abs(p.lean)*ribs*settle;
  // The standalone body layer is already additive. A coordinated hand clip
  // owns absolute angles, so keep a bounded share of the learned background.
  if(background)for(const key of ['AngleX','AngleY','AngleZ','PositionX','PositionZ','LeanInput']){
    pose[key]+=.28*ribs*Math.max(-9,Math.min(9,background[key]??0));
  }
}
const curve=(t:number,keys:[number,number][])=>{
 if(t<=keys[0][0])return keys[0][1];
 for(let i=1;i<keys.length;i++)if(t<keys[i][0]){const [a,x]=keys[i-1],[b,y]=keys[i];return x+(y-x)*ease((t-a)/(b-a));}
 return keys.at(-1)![1];
};
const extendedChannels=[...bodyChannels,'ShoulderX','ShoulderYy','ParamEyeBallX','ParamEyeBallY','ParamBrowLY','ParamBrowRY','ParamEyeLOpen','ParamEyeROpen','ParamMouthForm'];
const zero=()=>Object.fromEntries(extendedChannels.map(id=>[id,0]));

export function sampleBodyMotion(name:BodyMotionName,variant:number,{t,enter,holdEnd,exit}:ActingTime){
 const v=zero(),h=Math.max(0,t-enter)/1000,tail=1-ease((t-holdEnd)/exit);
 const e=ease(t/enter)*tail,lag=(ms=140)=>ease((t-ms)/(enter-ms))*tail;
 if(name==='startle'){
  const shock=curve(t,[[0,0],[225,1],[400,.74],[670,.82],[1510,0]])*tail;
  const recoil=curve(t,[[0,0],[80,0],[360,1],[610,.65],[930,.7],[1750,0]])*tail;
  const check=variant===2?ease((t-980)/670)*tail:0,side=variant===1?1:0;
  Object.assign(v,{AngleX:side*(-12*shock+6*e),AngleY:8*shock-4*check,AngleZ:-6*side*recoil,
   PositionY:3*shock,PositionZ:-7*recoil+6*check,PositionX:side*7*recoil,LeanInput:13*recoil-8*check,
   ShoulderYy:15*shock,ParamBrowLY:.55*shock,ParamBrowRY:.55*shock,ParamEyeLOpen:.37*shock,ParamEyeROpen:.37*shock,
   ParamEyeBallX:-.42*side*shock,ParamMouthForm:-.25*shock});
 }else if(name==='shy'){
  const side=variant===1?-1:1,peek=variant===2?1-ease((t-620)/320):ease((t-1030)/260);
  const hide=variant===2?ease((t-480)/570)*tail:e,eyes=ease(t/180)*tail;
  Object.assign(v,{AngleX:side*(variant===1?17:10)*hide,AngleZ:side*9*hide,AngleY:-12*hide+3*peek*e,
   PositionX:4*side*hide,PositionY:-1.7*hide,LeanInput:(variant===1?7:-4)*hide,ShoulderYy:8*hide,
   ParamEyeBallX:side*(.38-.88*peek)*eyes,ParamEyeBallY:(-.44+.86*peek)*eyes,
   ParamBrowLY:.16*e,ParamBrowRY:.16*e,ParamMouthForm:.4*hide});
 }else if(name==='scan'){
  const sweep=(delay:number)=>curve(t-delay,variant===2?[[0,0],[180,-1],[510,-1],[780,-.25],[1230,-.88],[1630,-.88],[1900,0]]:
    [[0,0],[240,-1],[720,-1],[1080,1],[1580,1],[1890,0]])*tail*(variant===1?-1:1);
  const eye=sweep(0),head=sweep(145),torso=sweep(310);
  Object.assign(v,{ParamEyeBallX:.56*eye,ParamEyeBallY:variant===1?.35*eye:.09*Math.abs(eye),
   AngleX:16*head,AngleY:variant===1?6*head:1.6*Math.abs(head),AngleZ:-3*head,
   PositionX:5*torso,ShoulderX:6*torso,LeanInput:(variant===2?-9:-3)*Math.abs(torso)});
 }else if(name==='lean'){
  const approach=variant===1?curve(h,[[0,1],[.65,1],[1.55,.12]]):1;
  const peek=variant===2?lag(220):e;
  Object.assign(v,{PositionZ:8.5*approach*peek,PositionY:-1.6*approach*lag(180),LeanInput:-7.5*approach*lag(120),AngleY:2.2*approach*e,
   AngleZ:variant===2?-6*e:0,AngleX:variant===2?3.5*e:0,PositionX:variant===2?1.7*lag(220):0});
 }else if(name==='sway'){
  const keys:[number,number][]=variant===0?[[0,0],[.4,1],[1,-.8],[1.65,.4],[2.2,0]]:variant===1?[[0,0],[.4,-1],[.9,-1],[1.55,.35],[2.2,0]]:[[0,0],[.5,.65],[1.25,-.5],[2,0]];
  const head=curve(h,keys),body=curve(Math.max(0,h-.12),keys),forward=variant===2?curve(h,[[0,0],[.8,0],[1.55,1],[2.2,.5]]):0;
  Object.assign(v,{PositionX:5.8*body*e,PositionY:-.6*Math.abs(body)*e,AngleZ:-4*head*e,AngleX:1.8*head*e,
   PositionZ:4.8*forward*e,LeanInput:(-1.4*Math.abs(body)-4.1*forward)*lag()});
 }else if(name==='nod'){
  const keys:[number,number][]=variant===0?[[0,0],[.23,-8],[.55,1],[.9,0]]:variant===1?[[0,0],[.24,-7],[.53,0],[.84,-4.8],[1.16,0]]:[[0,0],[.27,3],[.68,-8],[1.04,-2],[1.42,0]];
  const head=curve(h,keys),body=curve(Math.max(0,h-.1),keys);
  Object.assign(v,{AngleY:head*e,PositionY:Math.min(0,body)*.14*e,PositionZ:-body*.25*e,LeanInput:Math.min(0,body)*.27*lag()});
 }else if(name==='tilt'){
  const direction=variant===1?-1:1,look=variant===2?curve(h,[[0,.7],[.55,.7],[1.25,-1],[1.9,0]]):direction;
  const forward=variant===1?curve(h,[[0,0],[.3,0],[1,1]]):0;
  Object.assign(v,{AngleZ:8*look*e,AngleX:-2.4*look*e,PositionX:-2.8*look*lag(200),AngleY:forward*1.6*e,
   PositionZ:4.5*forward*lag(220),LeanInput:(-1.2-3.6*forward)*lag(200)});
 }else if(name==='cajole'){
  // A small finite twist, not a looping dance. The existing input/physics
  // mapping carries the torso, hips, shoulders and sleeves together. Head
  // counter-turns slightly so the character keeps attending to the audience.
  const keys:[number,number][]=variant===0?[[0,0],[.34,.8],[.9,-1],[1.5,.65],[2.12,0]]:
   variant===1?[[0,-.35],[.5,-.35],[1.08,.85],[1.78,-.3],[2.25,0]]:[[0,0],[.48,.8],[1.05,.3],[1.62,-.8],[2.25,0]];
  const head=curve(h,keys),twist=curve(Math.max(0,h-.12),keys);
  const approach=variant===1?curve(h,[[0,.35],[.3,.35],[.95,1],[2.25,.85]]):variant===2?curve(h,[[0,.7],[.3,.7],[1.05,1.15],[2.2,.8]]):1;
  const glance=variant===2?curve(h,[[0,-.6],[.25,-.6],[1.15,.85],[2.25,.4]]):variant===1?-.75:.6;
  const bounce=variant===2?curve(h,[[0,0],[.25,0],[.72,1],[1.2,0]]):0;
  Object.assign(v,{PositionX:8.8*twist*lag(120),PositionY:(-1.7*approach-.65*bounce)*lag(180),
   PositionZ:(5.5*approach+2.5*twist)*lag(160),LeanInput:-11*approach*lag(120),
   AngleX:-2.7*head*e,AngleY:(3.2*approach-2*bounce)*e,AngleZ:(6.8*glance+2.1*head)*e});
 }else if(name==='shake'){
  const keys:[number,number][]=variant===2?[[0,0],[.16,.8],[.4,-.7],[.68,.35],[.9,0]]:[[0,0],[.15,1],[.42,-1],[.68,.7],[.94,-.55],[1.2,0]];
  const head=curve(h,keys),body=curve(Math.max(0,h-.1),keys);
  Object.assign(v,{AngleX:6.8*head*e,AngleY:(variant===1?-2.5:-.6)*e,AngleZ:-.8*head*e,PositionX:.65*body*lag(),PositionZ:(variant===1?-2.5:-.5)*lag(),LeanInput:(variant===1?2:0)*lag()});
 }else if(name==='tremble'){
  const window=variant===2?1-ease((h-.55)/.6):1-ease((h-1.45)/.5),q=Math.sin(h*2*Math.PI*(variant===1?5.2:6.3))*ease(h/.15)*window;
  Object.assign(v,{PositionX:.55*q*e,PositionY:.18*Math.sin(h*2*Math.PI*8.2)*e*window,AngleZ:.65*q*e,AngleX:.35*q*e,AngleY:-1.8*e,PositionZ:-1.8*lag(),LeanInput:2.2*lag()});
 }else if(name==='proud'){
  const invite=variant===0,twist=invite?curve(h,[[0,0],[.3,.7],[.75,-.65],[1.3,.35],[1.8,0]]):0;
  Object.assign(v,{PositionX:3.5*twist*lag(),PositionZ:(invite?10:variant===1?-5.5:-2)*lag(180),LeanInput:(invite?-11:variant===1?7:3)*lag(),AngleY:(invite?3:variant===1?8:5)*e,AngleZ:(invite?2.5*twist:-2)*e,AngleX:invite?-1.5*twist*e:1.5*e});
 }else if(name==='turn'){
  const look=variant===0?1:variant===1?curve(h,[[0,-1],[.6,-1],[1.5,0]]):curve(h,[[0,-.65],[.5,-.65],[1.2,1],[2,0]]);
  const body=variant===2?curve(Math.max(0,h-.13),[[0,-.65],[.5,-.65],[1.2,1],[2,0]]):look;
  Object.assign(v,{AngleX:11*look*e,AngleZ:-1.5*look*e,PositionX:3.4*body*lag(190),PositionZ:1.8*Math.abs(body)*lag(),LeanInput:-1.6*Math.abs(body)*lag(160)});
 }
 return v;
}

type Request={name:BodyMotionName;id:string;cueId?:string;variant?:number;strength?:number;holdMs?:number;source?:'model'|'director';posture?:Posture};
type Active=Request&{at:number;variant:number;strength:number;enter:number;hold:number;exit:number;release:boolean;from:Record<string,number>;velocity:Record<string,number>};

/** Additive director layer. Replacement/release match offset position and
 * velocity; the underlying arm group keeps its own clock and continues. */
export class BodyMotionLayer{
 private current:Active|null=null;private count=0;
 get active(){return !!this.current;}
 clear(){this.current=null;this.count=0;}
 private raw(a:Active,elapsed:number){
  const t=Math.max(0,elapsed),end=a.enter+a.hold+a.exit;
  const v=a.release?zero():sampleBodyMotion(a.name,a.variant,{t,enter:a.enter,holdEnd:a.enter+a.hold,exit:a.exit});
  if(!a.release&&a.posture)applyPosture(v,a.name,a.posture,{t,enter:a.enter,holdEnd:a.enter+a.hold,exit:a.exit},1);
  for(const id of extendedChannels)v[id]*=a.strength;
  const transition=a.release?end:300;
  if(t<transition){const u=t/transition,p=1-ease(u),q=u-6*u**3+8*u**4-3*u**5;
   for(const id of extendedChannels)v[id]+=p*a.from[id]+transition*q*a.velocity[id];}
  return v;
 }
 private snapshot(actor:number){const a=this.current;if(!a)return {values:zero(),velocity:zero()};const t=actor-a.at,v=this.raw(a,t),before=this.raw(a,Math.max(0,t-.1)),after=this.raw(a,t+.1);return {values:v,velocity:Object.fromEntries(extendedChannels.map(id=>[id,(after[id]-before[id])/(t<.1?.1:.2)]))};}
 request(request:Request,actor:number){
  if(this.current)return false;
  const from=this.snapshot(actor);
  this.current={...request,source:request.source??'director',at:actor,variant:request.variant??this.count%3,strength:request.strength??.75,enter:700,hold:request.holdMs??2200,exit:700,release:false,from:from.values,velocity:from.velocity};
  this.count++;return true;
 }
 release(actor:number,cueId?:string){
  const a=this.current;if(!a||a.release||cueId&&cueId!==a.cueId)return;
  const from=this.snapshot(actor);this.current={...a,at:actor,enter:0,hold:0,exit:600,release:true,from:from.values,velocity:from.velocity};
 }
 tick(actor:number){const a=this.current;if(!a)return {};const t=actor-a.at,v=this.raw(a,t);if(t>=a.enter+a.hold+a.exit)this.current=null;return Object.fromEntries(Object.entries(v).filter(([,value])=>value!==0));}
 state(actor:number){const a=this.current;if(!a)return {active:false,count:this.count};const t=Math.max(0,actor-a.at);return {active:true,count:this.count,name:a.name,label:bodyMotionLabels[a.name],variant:a.variant,variant_label:bodyMotionVariants[a.name][a.variant],strength:a.strength,source:a.source,cue_id:a.cueId,elapsed_ms:t,duration_ms:a.enter+a.hold+a.exit,phase:a.release?'release':t<a.enter?'enter':t<a.enter+a.hold?'hold':'exit',owned_channels:['shy','startle','scan'].includes(a.name)?extendedChannels:bodyChannels};}
 capabilities(){return bodyMotionNames.map(name=>({name,label:bodyMotionLabels[name],available:true,variants:3,variant_descriptions:bodyMotionVariants[name],source:'authored_continuous_body_inputs',composition:'additive_body_offset',independent_of_arm_group:false,owned_channels:['shy','startle','scan'].includes(name)?extendedChannels:bodyChannels,stops_audio:false}));}
}
