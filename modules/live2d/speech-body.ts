import { ease } from './upstream/src/body-motion';
import type { BodyMotionLayer } from './upstream/src/body-motion';
import type { GestureLibrary } from './upstream/src/gesture-library';
import type { EmotionCurveState } from './upstream/src/emotion-curve';
import type { SemanticInfluence } from './semantic-performance';

type Pose = Record<string, number>;
type Speech = { phase?: string; energy?: number; beat?: number };
type Affect = Pick<EmotionCurveState, 'effective' | 'response'>;
type Reach = ReturnType<GestureLibrary['window']>;
type Body = ReturnType<BodyMotionLayer['state']>;
type Spring = { position: number; velocity: number };
const unit = (x:number) => Math.min(1,Math.max(0,x));
const sat = Math.tanh;
const contact = new Set(['giggle','listen','ponder','thanks','chest','trace']);
const looseArm = new Set(['point','idea','explain','refuse']);
const limits:Pose = {
  AngleX:10, AngleY:9, AngleZ:10, PositionX:8, PositionY:3, PositionZ:9, LeanInput:14,
  ShoulderX:9, ShoulderYy:10, ParamEyeBallX:.46, ParamEyeBallY:.38,
};

export type BodyFrame = {
  background:Pose; arm:Pose; influence:number; protected:boolean;
};

const rest = ():BodyFrame => ({background:{},arm:{},influence:0,protected:false});

/** A small causal layer in the character's own parameter space. It runs on
 * the audio clock. No mouth, finger, physics output, or drawing switch writes. */
export class SpeechBody {
  private springs = new Map<string,Spring>();
  private quiet=1;
  private lastBeat=0;
  private sinceBeat=1;
  private impulse=0;
  private aversion=0;
  private shy=false;
  private silent=Infinity;
  private frame=rest();

  reset(){
    this.springs.clear();
    this.quiet=this.sinceBeat=1;
    this.lastBeat=this.impulse=this.aversion=0;
    this.shy=false;
    this.silent=Infinity;
    this.frame=rest();
  }
  snapshot(){return this.frame;}

  // Exact critically damped response for a piecewise constant target. A new
  // goal inherits velocity, including when the user interrupts a reply.
  private follow(key:string,target:number,rate:number,dt:number){
    let s=this.springs.get(key);
    if(!s){s={position:0,velocity:0};this.springs.set(key,s);}
    const a=s.position-target,b=s.velocity+a*rate,decay=Math.exp(-rate*dt);
    s.position=target+(a+b*dt)*decay;
    s.velocity=(s.velocity-rate*b*dt)*decay;
    return s.position;
  }

  tick(dt:number,speech:Speech,affect:Affect,background:Pose,reach:Reach,body:Body,directed:boolean,
    intent?:SemanticInfluence){
    if(!(dt>0)||speech.phase==='paused'||speech.phase==='buffering')return this.frame;
    const speaking=speech.phase==='playing';
    this.silent=speaking?0:this.silent+dt;
    // Clear the remaining spring tail by the controller's two-second rest point.
    if(this.silent>=2){
      if(this.springs.size)this.reset();
      return this.frame;
    }

    const energy=speaking?unit(speech.energy??0):0;
    const beat=speaking?unit(speech.beat??0):0;
    // Keep a glance through short pauses, release it through a long silence.
    const presence=speaking?1-ease((this.quiet-.68)/1.35):0;
    const read=(id:string)=>presence*unit(.65*(affect.response[id]??0)+.35*(affect.effective[id]??0));
    const interest=sat(2.1*read('curiosity')+.8*read('caring'));
    const shy=sat(1.9*read('embarrassment')+.7*read('nervousness'));
    const delight=sat(1.65*read('amusement')+.45*read('joy'));
    const alert=sat(1.8*read('realization')+read('surprise'));
    const focus=sat(read('disapproval')+read('annoyance'));
    const subdued=sat(1.4*read('sadness')+read('disappointment')+1.2*read('grief')+.8*read('remorse'));

    // Respond to an onset, never retrigger on a sustained note.
    this.sinceBeat+=dt;
    this.impulse*=Math.exp(-10*dt);
    if(beat-this.lastBeat>.15 && beat>.23 && this.sinceBeat>.38){
      this.impulse=unit(beat*1.38)*(.72+unit(this.quiet*3)*.28);
      this.sinceBeat=0;
    }
    this.lastBeat=beat;
    this.quiet=energy<.13?this.quiet+dt:0;
    if(shy>.48&&!this.shy){this.aversion=1;this.shy=true;}
    if(shy<.21)this.shy=false;
    this.aversion*=Math.exp(-1.34*dt);

    const power=this.follow('effort',energy,12,dt);
    const accent=this.follow('beat',this.impulse*(1-.55*subdued),21,dt);
    // Use only the base motion as a directional cue. Never amplify the
    // previous frame's own offset or use an idle cursor position as a goal.
    const side=sat(((background.PositionX??0)+.3*(background.AngleZ??0))*.25);
    const engage=this.follow('engage',speaking?1-ease((this.quiet-.32)/1.25):0,8,dt);
    const shift=engage*side*(1-.45*subdued);
    const away=shy*unit(1.5*this.aversion);
    const x=this.follow('eyeX',.41*away-.14*interest+.09*shift+(intent?.gaze??0),34,dt);
    const y=this.follow('eyeY',-.33*away+.21*alert-.08*delight-.24*subdued+(intent?.lift??0),31,dt);
    const turn=this.follow('turn',x*19+shift*2,13,dt);
    const tilt=this.follow('tilt',-8.1*interest+4.2*shy+3*shift-3.8*focus+(intent?.tilt??0),11,dt);
    const pitch=this.follow('pitch',y*20+4*alert-3*shy-5*delight*power-9*accent,17-7*subdued,dt);
    const weight=this.follow('weight',4.6*shift+.20*turn+.38*tilt,7.5,dt);
    const approach=this.follow('lean',12*interest-7*shy+8*delight*power+5*alert+
      6.8*accent+3.2*engage*power+(intent?.lean??0),8,dt);
    const lift=this.follow('lift',5.8*shy+4*alert+3.4*interest+(4+13*delight)*accent-4.8*subdued,14,dt);
    const twist=this.follow('twist',-.58*weight+approach*.46,7,dt);
    const offsets:Pose={
      AngleX:turn,AngleY:pitch,AngleZ:tilt,PositionX:weight,
      PositionY:-.105*approach-.12*lift,PositionZ:twist,LeanInput:-approach,
      ShoulderX:.72*weight-.3*tilt,ShoulderYy:lift,ParamEyeBallX:x,ParamEyeBallY:y,
    };

    // Leave room for a director's own motion and authored body beats.
    const manual=this.follow('director',directed?1:0,25,dt);
    const share=this.follow('body',body.active&&body.phase!=='release'?
      (body.source==='director'||['shy','startle','scan'].includes(body.name??'')?1:.74):0,16,dt);
    const free=(1-manual)*(1-share);
    const protect=!!reach&&(contact.has(reach.name)||reach.source==='director');
    let gain=free;
    const arm:Pose={};
    const upper=this.follow('upper',accent+.24*power,15,dt);
    const forearm=this.follow('forearm',upper,13,dt);
    if(reach){
      const {name,t,enter,exit,holdEnd}=reach;
      // Completion of the reach and the drawing switch are distinct.
      // Release body control early and regain it only late in retraction.
      const occupied=ease(t/Math.min(.52*enter,470))*(1-ease((t-holdEnd-.42*exit)/(.58*exit)));
      gain*=1-occupied*(protect?1:.55);
      if(!protect&&looseArm.has(name)){
        // Only a small upper arm/forearm response on the already raised side.
        // Start at the end of the native entry. An early cut still gets a ramp.
        const w=free*ease((t-.85*enter)/(.15*enter+150))*(1-ease((t-holdEnd)/(.32*exit)));
        if(reach.arm==='left'){
          arm.Param62=.033*upper*w;
          arm.Param60=-.029*forearm*w;
        }else{
          arm.Param36=.038*upper*w;
          arm.Param41=-.034*forearm*w;
        }
      }
    }
    for(const k of Object.keys(offsets)){
      const limit=limits[k];
      offsets[k]=gain*Math.max(-limit,Math.min(limit,offsets[k]));
    }
    return this.frame={background:offsets,arm,influence:gain,protected:protect};
  }
}
