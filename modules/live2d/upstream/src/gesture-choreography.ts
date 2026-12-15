/** Authored acting beats, in seconds. Fingers use the asset's existing fan/spread
 * deformation; this asset has no verified complete closed-fist drawing. */
import {handVariants} from '../../hand-acting';
import {ease,sampleBodyMotion,type BodyMotionName,type ActingTime} from './body-motion';
export {ease,type ActingTime} from './body-motion';
export const gestureFingerChannels=['RHand','RHand2','LHand','LHand2'];
const pulse=(t:number,at:number,width=.24)=>{const d=Math.abs(t-at)/width;return d<1?1-ease(d):0;};
// Start the acting phase with zero speed at the end of the reach.
const age=(t:number,enter:number)=>{const h=Math.max(0,t-enter)/1000;return h<.12?h*h/.24:h-.06;};
const sin=(t:number,hz:number,phase=0)=>Math.sin(t*2*Math.PI*hz+phase);
export const actingVariants:Record<string,string[]>={
 ...handVariants,
 trace:['追着指尖画圈','在空中画爱心','在空中画八字'],
 wave:['歪头轻挥两下','点头招呼，快速摆腕','倾身伸手，慢慢挥别'],
 chest:['抚胸前倾＋一深一浅点头','先侧首、再倾身抚胸','歪头侧倾＋抚胸确认'],
 grass:['歪头、侧倾展示草穗','移重心停留＋草穗画弧','前倾递出，再回身'],
 point:['抬指点题＋头身错峰点头','食指划过两侧＋侧首跟随','歪头前倾＋抬指说明'],
 thanks:['抚胸小鞠躬，再自然起身','抚胸＋一深一浅点头','先歪头、后点头致谢'],
 explain:['侧首带动躯干＋抚胸说明','移重心轻摇＋抚胸说明','前倾点题后回身'],
 refuse:['抬指摇头两次','抬指示意暂停＋轻退身','抬指收身＋一次明确点头'],
};

export function actingBody(name:string,variant:number,time:ActingTime){
 const {t,enter,holdEnd,exit}=time,h=age(t,enter),end=1-ease((t-holdEnd)/exit),e=ease(t/enter)*end;
 const lag=(delay=100)=>ease((t-delay)/(enter-delay))*end;
 // PositionX turns the chest, PositionZ tilts the torso against the hips.
 // Lead with a small weight shift before the arm rises. Let Cubism propagate
 // these inputs to shoulders, pelvis, hair and clothing at their own speeds.
 const prep=pulse(t/enter,.32,.31)*end;
 const shift=lag(135)*(1-.57*ease((h-.65)/.9));
 const carry=(at:number,width=.75)=>pulse((t-enter)/1000,at,width)*end;
 const v:Record<string,number>={AngleX:0,AngleY:0,AngleZ:0,PositionX:0,PositionY:0,PositionZ:0,LeanInput:0};
 const add=(body:BodyMotionName,version:number,strength:number)=>{for(const [id,value] of Object.entries(sampleBodyMotion(body,version,time)))if(value)v[id]=(v[id]??0)+value*strength;};
 if(name==='wave'){
  if(variant===0){add('tilt',1,.65);v.PositionZ+=1.5*e;}
  if(variant===1){add('nod',0,.65);v.AngleZ=2.5*lag();v.PositionZ+=2*e;v.LeanInput-=1.5*lag(160);}
  if(variant===2)add('lean',2,.7);
  const greet=carry(variant===2 ? .55 : .16,.87);
  v.PositionZ+=-4*prep+(variant===1?5:8)*shift+2*greet;
  v.PositionX+=3*prep-(variant===2?12:8)*shift;
  v.PositionY+=-2*prep+2.7*greet;
  v.LeanInput+=3*prep-(variant===1?7:5)*greet;
 }else if(name==='chest'){
  if(variant===0){add('lean',0,.65);add('nod',1,.4);}
  if(variant===1){add('turn',0,.7);add('lean',0,.5);}
  if(variant===2){add('tilt',1,.8);add('nod',0,.45);}
  const inhale=carry(-.12,.66);
  v.PositionX+=(variant===1?6:-7)*shift;
  v.PositionZ+=(variant===2?-7:3)*shift;
  v.PositionY+=2.5*inhale-1.5*carry(.46);
  v.LeanInput+=3*inhale-5*carry(.46);
 }else if(name==='grass'){
  if(variant===0){add('tilt',0,.8);v.AngleY=-1.5*lag();}
  if(variant===1)add('sway',1,.85);
  if(variant===2)add('lean',1,.9);
  const show=carry(variant===2 ? .36 : .74,.95);
  v.PositionX+=10*shift-5*show;
  v.PositionZ+=3*prep-(variant===1?6:9)*shift+4*show;
  v.PositionY+=2*shift-2.5*show;
  v.LeanInput-= (variant===2?7:4)*show;
 }else if(name==='point'){
  if(variant===0){add('nod',0,.8);v.AngleX=2*lag();v.PositionZ+=2*e;}
  if(variant===1)add('turn',2,.75);
  if(variant===2){add('lean',0,.55);add('tilt',1,.6);}
  const stress=carry(variant===1 ? .97 : .33);
  v.PositionX+=8*shift+3*stress;
  v.PositionZ+=3*prep-(variant===2?10:7)*shift;
  v.PositionY+=-2*prep+2*shift-2.5*stress;
  v.LeanInput+=3*prep-6*stress;
 }else if(name==='thanks'){
  if(variant===0){
   const bow=carry(.46,.82),follow=carry(.58,.86);
   Object.assign(v,{AngleY:-2*e-13*bow,PositionY:1.6*shift-6*follow,
    PositionZ:2.5*shift,LeanInput:3*shift-20*follow});
  }
  if(variant===1){add('nod',1,.9);add('lean',0,.35);}
  if(variant===2){add('tilt',0,.75);add('nod',0,.65);}
  v.PositionX+=(variant===0?-4:-8)*shift;
  if(variant!==0){
   const dip=carry(.36,.53)+(variant===1 ? .6*carry(.96,.47) : 0);
   v.PositionZ+=(variant===1?-4:8)*shift;
   v.LeanInput-=8*dip;
   v.PositionY-=2.2*dip;
  }
 }else if(name==='explain'){
  if(variant===0){add('turn',0,.75);add('lean',0,.5);}
  if(variant===1){add('sway',1,.9);add('nod',0,.3);}
  if(variant===2){add('lean',1,.85);add('turn',1,.55);}
  const turn=variant===1?carry(.5,.8)-.65*carry(1.55,.72):shift;
  v.PositionX+=(variant===2?8:7)*turn;
  v.PositionZ+=(variant===2?-9:7)*turn;
  v.LeanInput-=5*carry(variant===0 ? .53 : .31);
 }else if(name==='refuse'){
  const shake=sin(h,1.5)*ease(h/.15)*(1-ease((h-.85)/.3));
  Object.assign(v,{AngleX:variant===0?-5.3*shake*e:variant===2?2*e:-1.2*e,AngleY:(variant===2?-4*pulse(h,.4,.3):.8)*lag(),AngleZ:(variant===1?4:variant===2?-2:0)*lag(140),PositionZ:(variant===1?-2.3:-.8)*e,LeanInput:(variant===1?2.1:1)*lag(150)});
  const check=carry(.47,.82);
  v.PositionX-=9*shift;
  v.PositionZ+=6*shift-3*check;
  v.PositionY+=2*shift-2*check;
  v.LeanInput+=(variant===1?12:7)*shift-(variant===2?11:4)*check;
 }
 return v;
}
