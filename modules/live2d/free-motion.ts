import { motionAxes, type MotionStep } from '../../shared/acting.js';
import { ease } from './upstream/src/body-motion';

type Axis = typeof motionAxes[number];
type Pose = Record<string,number>;
// Delay follows the kinematic chain. Limits are offsets in this model's units.
const axes:Record<Axis,[string,number,number][]> = {
  look_x:[['ParamEyeBallX',.79,0]],look_y:[['ParamEyeBallY',.68,0]],
  turn:[['AngleX',21,.12],['ShoulderX',7,.27]],
  pitch:[['AngleY',17,.1]],tilt:[['AngleZ',18,.15]],
  lean:[['LeanInput',-16,.2],['PositionZ',7,.27]],
  shift:[['PositionX',12,.22]],
  shoulders:[['ShoulderYy',18,.17],['PositionY',2.4,.21]],
  brow:[['ParamBrowLY',.58,.04],['ParamBrowRY',.52,.09]],
  smile:[['ParamMouthForm',.84,.05],['EyeSmile',.58,.14]],
};

type Leg = {from:Pose; to:Pose; at:number; duration:number};
export class FreeMotion {
  private legs:Leg[]=[];
  private cue?:string;
  private fading=false;
  get active(){return this.legs.length>0;}
  clear(){this.legs=[];this.cue=undefined;}

  play(steps:MotionStep[],now:number,cue:string,strength:number) {
    let from=this.sample(now);
    this.legs=[];this.cue=cue;this.fading=false;
    for(const step of steps){
      const to={...from};
      for(const axis of motionAxes) {
        const v=step[axis];
        if(v!==undefined) for(const [id,scale] of axes[axis])to[id]=scale*v*strength;
      }
      this.legs.push({at:now,duration:step.ms,from,to});
      now+=step.ms;from=to;
    }
    this.legs.push({at:now,duration:420,from,to:from},{at:now+420,duration:640,from,to:{}});
  }
  release(now:number,cue?:string) {
    if(!this.active||this.fading||cue && cue!==this.cue)return;
    const from=this.sample(now);
    this.legs=[{at:now,duration:410,from,to:{}}];this.fading=true;
  }
  sample(now:number):Pose {
    const leg=this.legs.find(l=>now<l.at+l.duration);
    if(!leg){this.clear();return {};}
    const p=(now-leg.at)/leg.duration;
    const result:Pose={};
    for(const axis of motionAxes)for(const [id,,delay] of axes[axis]){
      if(!(id in leg.from || id in leg.to))continue;
      const amount=ease((p-delay)/(1-delay));
      result[id]=(leg.from[id]??0)*(1-amount)+(leg.to[id]??0)*amount;
    }
    return result;
  }
}
