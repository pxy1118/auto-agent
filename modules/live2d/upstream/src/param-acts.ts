import raw from '../contracts/param-acts.json';
import type {Parameter} from './controller';

export type ParamActKind='pose'|'wave';
export type ParamActParam={id:string;to:number};
export type ParamActWave={id:string;amp:number;base:number;hz:number;phase:number};
export type ParamActPostWave={id:string;amp:number;hz:number;phase:number};
export type ParamAct={id:string;label:string;kind:ParamActKind;duration_ms:number;transition:number;scalable:boolean;params:ParamActParam[];waves:ParamActWave[];postWaves:ParamActPostWave[]};
export type ParamActCapability={id:string;label:string;kind:ParamActKind;duration_ms:number;scalable:boolean;available:boolean;parameters:string[];waves:ParamActWave[];post_waves:ParamActPostWave[]};

const actIdPattern=/^[a-z0-9][a-z0-9-]{0,31}$/;
const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value);
const within=(value:unknown,min:number,max:number)=>finite(value)&&value>=min&&value<=max;
const clamp=(value:number,min:number,max:number)=>Math.max(min,Math.min(max,value));
/** Cubic ease-in-out shared by every envelope edge. */
const ease=(x:number)=>{const v=clamp(x,0,1);return v*v*v*(10+v*(-15+6*v));};

/** Director-only param-act data. Hands/body channel ids are resolved against the
 * loaded model before an act can be requested; the contract itself stays model
 * independent so the same pack can drive another rig. */
export function validateParamActs(value:unknown):{schema:'param.acts.v1';acts:ParamAct[]}{
 const fail=(detail:string):never=>{throw Error('param-acts 不合法: '+detail);};
 const source=value as any;
 if(!source||source.schema!=='param.acts.v1'||!Array.isArray(source.acts)||!source.acts.length)fail('schema');
 const channels=(value:unknown,detail:string):any[]=>{if(value===undefined)return [];if(!Array.isArray(value))fail(detail);return value as any[];};
 const ids=new Set<string>(),acts:ParamAct[]=[];
 for(const rawAct of source.acts){
  if(!rawAct||typeof rawAct.id!=='string'||!actIdPattern.test(rawAct.id))fail('id');
  if(ids.has(rawAct.id))fail('duplicate id: '+rawAct.id);ids.add(rawAct.id);
  if(typeof rawAct.label!=='string'||!rawAct.label)fail('label: '+rawAct.id);
  if(rawAct.kind!=='pose'&&rawAct.kind!=='wave')fail('kind: '+rawAct.id);
  if(!within(rawAct.duration_ms,200,8000))fail('duration: '+rawAct.id);
  const transition=rawAct.transition===undefined?.2:rawAct.transition;
  if(!within(transition,0,.5))fail('transition: '+rawAct.id);
  const scalable=rawAct.scalable===undefined?true:rawAct.scalable;
  if(typeof scalable!=='boolean')fail('scalable: '+rawAct.id);
  const seen=new Set<string>();
  const unique=(id:string)=>{if(seen.has(id))fail('duplicate param: '+rawAct.id+'/'+id);seen.add(id);};
  const params:ParamActParam[]=[];
  for(const p of channels(rawAct.params,'params: '+rawAct.id)){
   if(!p||typeof p.id!=='string'||!p.id||!finite(p.to))fail('param: '+rawAct.id);
   unique(p.id);params.push({id:p.id,to:p.to});
  }
  // Negative amp is a signed swing (equivalent to a pi phase shift); the pack
  // authors direction that way, so only finiteness and hz>0 are enforced here.
  const waves:ParamActWave[]=[];
  for(const w of channels(rawAct.waves,'waves: '+rawAct.id)){
   if(!w||typeof w.id!=='string'||!w.id||!finite(w.amp)||!finite(w.hz)||w.hz<=0)fail('wave: '+rawAct.id);
   const base=w.base===undefined?0:w.base,phase=w.phase===undefined?0:w.phase;
   if(!finite(base)||!finite(phase))fail('wave value: '+rawAct.id);
   unique(w.id);waves.push({id:w.id,amp:w.amp,base,hz:w.hz,phase});
  }
  const postWaves:ParamActPostWave[]=[];
  for(const w of channels(rawAct.postWaves,'postWaves: '+rawAct.id)){
   if(!w||typeof w.id!=='string'||!w.id||!finite(w.amp)||!finite(w.hz)||w.hz<=0)fail('postWave: '+rawAct.id);
   const phase=w.phase===undefined?0:w.phase;
   if(!finite(phase))fail('postWave value: '+rawAct.id);
   unique(w.id);postWaves.push({id:w.id,amp:w.amp,hz:w.hz,phase});
  }
  if(!params.length&&!waves.length&&!postWaves.length)fail('empty: '+rawAct.id);
  acts.push({id:rawAct.id,label:rawAct.label,kind:rawAct.kind,duration_ms:rawAct.duration_ms,transition,scalable,params,waves,postWaves});
 }
 return {schema:'param.acts.v1',acts};
}

export const PARAM_ACTS=validateParamActs(raw).acts;

type ParamActEntry={act:ParamAct;ids:string[];available:boolean;reason?:string};
type ParamActRequest={id:string;strength:number;at:number;cue_id?:string};
type ParamActActive={act:ParamAct;at:number;strength:number;cue_id?:string;from:Record<string,number>;releasing:boolean;releaseAt:number;releaseFrom:Record<string,number>};
const referencedIds=(act:ParamAct)=>[...new Set([...act.params.map(p=>p.id),...act.waves.map(w=>w.id),...act.postWaves.map(w=>w.id)])];

/** Absolute param values for the current act. `tick` merges pose targets,
 * wave offsets and post-physics waves into one frame-owned channel map; the
 * caller applies them pre/post like any other parameter override. */
export class ParamActLayer {
 private params=new Map<string,{index:number;min:number;max:number;default:number}>();
 private acts=new Map<string,ParamActEntry>();
 private current:ParamActActive|null=null;
 constructor(private parameters:Parameter[]){
  parameters.forEach((p,i)=>this.params.set(p.id,{index:i,min:p.min,max:p.max,default:p.default}));
  for(const act of PARAM_ACTS){
   const ids=referencedIds(act),missing=ids.find(id=>!this.params.has(id));
   this.acts.set(act.id,{act,ids,available:!missing,reason:missing?`missing_parameter:${missing}`:undefined});
  }
 }
 get active(){return !!this.current;}
 available(id:string){return this.acts.get(id)?.available??false;}
 capabilities():ParamActCapability[]{
  return [...this.acts.values()].map(({act,ids,available})=>({id:act.id,label:act.label,kind:act.kind,duration_ms:act.duration_ms,scalable:act.scalable,available,parameters:[...ids],waves:act.waves.map(w=>({...w})),post_waves:act.postWaves.map(w=>({...w}))}));
 }
 request(request:ParamActRequest,from:Record<string,number>):boolean{
  const entry=this.acts.get(request.id);
  if(!entry?.available)return false;
  // Capture the outgoing act's live output so replacing an act never snaps.
  const snapshot:Record<string,number>={...from};
  if(this.current)Object.assign(snapshot,this.tick(request.at,from));
  const frm:Record<string,number>={};
  for(const id of entry.ids){const param=this.params.get(id)!;const value=snapshot[id];frm[id]=finite(value)?value:param.default;}
  const strength=entry.act.scalable?(finite(request.strength)?clamp(request.strength,0,1):1):1;
  this.current={act:entry.act,at:request.at,strength,cue_id:request.cue_id,from:frm,releasing:false,releaseAt:0,releaseFrom:{}};
  return true;
 }
 release(actorMs:number,cueId?:string):void{
  const active=this.current;if(!active)return;
  if(cueId!==undefined&&active.cue_id!==cueId)return;
  if(active.releasing)return;
  const snapshot=this.tick(actorMs,{});
  if(this.current!==active)return;
  active.releaseFrom=snapshot;active.releaseAt=actorMs;active.releasing=true;
 }
 clear(){this.current=null;}
 tick(actorMs:number,base:Record<string,number>):Record<string,number>{
  const active=this.current;if(!active)return {};
  const result:Record<string,number>={};
  if(active.releasing){
   const elapsed=actorMs-active.releaseAt;
   if(elapsed>=300){this.current=null;return {};}
   const weight=1-ease(elapsed/300);
   for(const [id,value] of Object.entries(active.releaseFrom))this.emit(result,id,value*weight);
   return result;
  }
  const t=actorMs-active.at,total=active.act.duration_ms,enter=active.act.transition*total;
  if(t>=total){this.current=null;return {};}
  const holdEnd=total-enter;
  const weight=t<enter?ease(enter>0?t/enter:0):t<holdEnd?1:1-ease((t-holdEnd)/enter);
  const strength=active.strength;
  for(const channel of active.act.params){
   const param=this.params.get(channel.id);if(!param)continue;
   const frm=active.from[channel.id]??param.default;
   const target=active.act.scalable?param.default+(channel.to-param.default)*strength:channel.to;
   this.emit(result,channel.id,frm+(target-frm)*weight);
  }
  for(const channel of active.act.waves){
   const param=this.params.get(channel.id);if(!param)continue;
   const frm=active.from[channel.id]??channel.base;
   const raw=(base[channel.id]??channel.base)+channel.amp*Math.sin(Math.PI*2*channel.hz*t/1000+channel.phase);
   this.emit(result,channel.id,frm+(raw-frm)*weight);
  }
  for(const channel of active.act.postWaves){
   const raw=channel.amp*Math.sin(Math.PI*2*channel.hz*t/1000+channel.phase);
   this.emit(result,channel.id,raw*weight);
  }
  return result;
 }
 state(actorMs:number){
  const active=this.current;
  if(!active)return {active:false as const};
  const t=actorMs-active.at,total=active.act.duration_ms,enter=active.act.transition*total,holdEnd=total-enter;
  const phase=active.releasing?'release':t<enter?'enter':t<holdEnd?'hold':'exit';
  return {active:true as const,name:active.act.id,label:active.act.label,kind:active.act.kind,elapsed_ms:t,duration_ms:total,phase,strength:active.strength,cue_id:active.cue_id??null};
 }
 private emit(result:Record<string,number>,id:string,value:number){
  const param=this.params.get(id);if(!param)return;
  result[id]=clamp(value,param.min,param.max);
 }
}
