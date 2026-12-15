import type { PerformancePlan } from './upstream/src/performance-plan';
import { ease } from './upstream/src/body-motion';

const match: Record<string,{compatible:string[];id:string}> = {
  amusement:{compatible:['chest','cajole','sway','tilt'],id:'giggle'},
  curiosity:{compatible:['lean','tilt'],id:'listen'},
  confusion:{compatible:['tilt','turn','point'],id:'ponder'},
  realization:{compatible:['point','explain'],id:'idea'},
  disapproval:{compatible:['refuse'],id:'wag'},
  embarrassment:{compatible:['tilt','turn','cajole'],id:'shy'},
  surprise:{compatible:['lean','tremble','turn'],id:'startle'},
};

// Keep silence, timing, model confidence and the scheduler's admission rules.
// Only specialize compatible actions, leaving time for a native hand to rise.
export function expressivePlan(plan:PerformancePlan,emotion:string,intensity:number,remaining:number) {
  const choice=match[emotion];
  const action=plan.action;
  if (!choice || !choice.compatible.includes(action.id) || intensity<.32 || action.strength<.3 ||
      remaining < (['startle','shy'].includes(choice.id) ? 900 : 1950)) return plan;
  return {...plan,action:{...action,id:choice.id}};
}

type Audio = {phase?:string;energy?:number;beat?:number;bodyBeat?:number};
type Arm = {active:boolean;name?:string;elapsed_ms?:number;duration_ms?:number;phase?:string};
const follow = (v:number,to:number,dt:number,speed:number)=>v+(to-v)*(1-Math.exp(-dt*speed));

// Syllables provide impulses, not a looping time function. The shoulders
// settle later than the eyebrow and the wrist follows the forearm.
export class SpeechResponse {
  private accent=0;
  private shoulder=0;
  private wrist=0;
  private weight=0;
  private side=0;
  private sinceBeat=1;
  private prior=0;

  tick(dt:number,audio:Audio,arm:Arm) {
    const speaking=audio.phase==='playing';
    const beat=speaking ? audio.beat??0 : 0;
    const energy=speaking ? audio.energy??0 : 0;
    if(dt>0) {
      this.sinceBeat+=dt;
      if(beat-this.prior>.17 && this.sinceBeat>.55) {
        // New phrase after a pause: change the weight-bearing side. Inside a
        // phrase keep the direction and respond to the size of each stress.
        if(this.sinceBeat>1.1 || this.side===0) this.side=this.side>0?-1:1;
        this.sinceBeat=0;
      }
      this.prior=beat;
      this.accent=follow(this.accent,beat,dt,beat>this.accent?20:8);
      this.shoulder=follow(this.shoulder,speaking ? .68*(audio.bodyBeat??0)+.32*energy:0,dt,7);
      this.wrist=follow(this.wrist,this.shoulder,dt,10);
      this.weight=follow(this.weight,this.side*(.65*energy+.35*this.accent),dt,3.2);
    }
    const offsets:Record<string,number>={
      ShoulderYy:5.6*this.shoulder,ShoulderX:3.2*this.weight,
      ParamBrowLY:.13*this.accent,ParamBrowRY:.09*this.accent,
    };
    if(!arm.active){
      offsets.AngleZ=2.2*this.weight;
      offsets.PositionX=1.65*this.weight;
    } else if(['wag','point','refuse','idea','wave','explain','grass','chest'].includes(arm.name!)) {
      // Stress with the head, then the torso. Leave facial contacts, tracing
      // and bowing alone, and never redirect the timed wrist arc of a wag.
      const t=arm.elapsed_ms??0,remaining=(arm.duration_ms??0)-t;
      const w=ease(t/690)*ease((remaining-260)/850);
      offsets.LeanInput=-2.8*this.shoulder*w;
      offsets.AngleY=-1.9*this.accent*w;
      if(['point','refuse','idea'].includes(arm.name!)){
        const raised=ease((t-850)/420)*ease((remaining-1170)/280);
        offsets.Param42=.08*this.wrist*raised;
        offsets.Param43=.024*this.shoulder*raised;
      }
    }
    return offsets;
  }
}
