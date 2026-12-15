import {ControlError} from './controller';
import {actionById,NATIVE_ACTION_IDS} from './action-catalog';
export const PLAN_SCHEMA='performance.plan.v4';
export const NATIVE_SCHEMA='performance.plan.v5';
export type Posture={lean:number;shift:number};
export type PlanAction={id:string;variant:number;strength:number;hold_ms:number;onset_fraction:number;posture?:Posture};
export type PerformancePlan={schema:typeof PLAN_SCHEMA|typeof NATIVE_SCHEMA;clause:number;action:PlanAction;confidence:{action:number}};
export function validatePlan(value:any,clause:number):PerformancePlan{
 const fail=():never=>{throw new ControlError('invalid_performance','动作计划不合法');};
 const number=(v:any,lo:number,hi:number)=>{if(typeof v!=='number'||!Number.isFinite(v)||v<lo||v>hi)fail();};
 const native=value?.schema===NATIVE_SCHEMA;
 if(!Number.isInteger(clause)||clause<0||!value||(!native&&value.schema!==PLAN_SCHEMA)||value.clause!==clause||Object.keys(value).some(k=>!['schema','clause','action','confidence'].includes(k)))fail();
 const keys=['id','variant','strength','hold_ms','onset_fraction'];
 const a=value.action,entry=actionById(a?.id);
 if(native){
  keys.push('posture');
  if(!a?.posture||!NATIVE_ACTION_IDS.includes(a.id)||Object.keys(a.posture).some(k=>!['lean','shift'].includes(k)))fail();
  number(a.posture.lean,-1,1);number(a.posture.shift,-1,1);
 }
 if(!a||!entry||Object.keys(a).some(k=>!keys.includes(k)))fail();
 number(a.variant,0,entry.variants-1);if(!Number.isInteger(a.variant))fail();number(a.strength,0,1);number(a.hold_ms,0,6000);number(a.onset_fraction,0,.95);
 if(!value.confidence||Object.keys(value.confidence).some(k=>k!=='action'))fail();number(value.confidence.action,0,1);
 return {...value,action:{...a,...(native?{posture:{...a.posture}}:{})},confidence:{...value.confidence}};
}
