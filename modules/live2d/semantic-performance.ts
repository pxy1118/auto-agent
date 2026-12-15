import type { Intent, SemanticBeat } from '../../shared/semantic-acting.js';
import type { PlanAction } from './upstream/src/performance-plan';
import { actionById } from './upstream/src/action-catalog';

// A semantic cue changes the existing emotion blend and posture goals. Hand
// shapes, timing limits and collision-sensitive poses remain with the rig.
type Reading = {
  affect:Record<string,number>;
  gaze?:number; lift?:number; lean?:number; tilt?:number;
  action?:string; compatible?:string[];
};
const readings:Record<Intent,Reading> = {
  平静:{affect:{}},
  转述:{affect:{},tilt:-1},
  关注:{affect:{caring:.38,curiosity:.18},lean:2,compatible:['lean','tilt']},
  安慰:{affect:{caring:.72,sadness:.13},lean:4,tilt:3,compatible:['chest','lean','nod']},
  低落:{affect:{sadness:.48,disappointment:.16},lift:-.16},
  开心:{affect:{joy:.74,excitement:.21},lean:3,lift:.12,compatible:['sway','nod','proud']},
  逗趣:{affect:{amusement:.56,joy:.21},tilt:5,compatible:['giggle','sway','tilt','cajole']},
  惊讶:{affect:{surprise:.66},lean:-3,lift:.12},
  害羞:{affect:{embarrassment:.72},gaze:.2,tilt:2,compatible:['shy']},
  偷看:{affect:{curiosity:.15,amusement:.22},gaze:-.29,lift:.26,tilt:5,lean:2},
  犹豫:{affect:{confusion:.3,nervousness:.2},gaze:.28,lift:-.18,tilt:-4},
  领悟:{affect:{realization:.63},lift:.15,compatible:['idea','nod']},
  歉意:{affect:{remorse:.63},lift:-.24,lean:3},
  坚定:{affect:{approval:.34},lean:2,compatible:['nod','point']},
  释然:{affect:{relief:.64},lean:-3},
  亲近:{affect:{love:.38,caring:.25},lean:5,tilt:-3,compatible:['lean','cajole']},
  倾听:{affect:{curiosity:.35,caring:.3},action:'listen',lean:4},
  赞同:{affect:{approval:.58},action:'nod'},
  否认:{affect:{disapproval:.22},action:'shake',lean:-2},
  劝阻:{affect:{disapproval:.38,caring:.19},action:'wag',compatible:['refuse','shake']},
  告别:{affect:{caring:.36,joy:.25},action:'wave'},
  // A familiar form of address is often labelled as a greeting mid-chat.
  招呼:{affect:{joy:.48},compatible:['wave','nod']},
  偷笑:{affect:{amusement:.71},action:'giggle'},
  思考:{affect:{confusion:.25},action:'ponder',gaze:.32,lift:.24},
  主意:{affect:{realization:.55,joy:.25},action:'idea'},
  致谢:{affect:{gratitude:.68},action:'thanks'},
  受惊:{affect:{surprise:.64,fear:.22},action:'startle'},
  说明:{affect:{},compatible:['explain','point']},
  寻找:{affect:{curiosity:.28},action:'scan'},
  得意:{affect:{pride:.63},action:'proud'},
  强调:{affect:{approval:.2},lean:4,compatible:['point','explain','nod']},
  好奇:{affect:{curiosity:.62},tilt:-2,compatible:['tilt','lean','listen']},
};

export type SemanticInfluence = { gaze:number; lift:number; lean:number; tilt:number };
type Cue = {index:number; action:PlanAction; lead:number; anchor:number; expired:boolean};

export class SemanticPerformance {
  private beats:SemanticBeat[] = [];
  private index = -1;
  private waiting = false;
  private resolved = false;
  private local?:PlanAction;
  private handled = new Set<number>();
  private lastStart = -Infinity;
  private count = 0;
  private color:Record<string,number> = {};
  private blend = 0;
  private pose:SemanticInfluence = {gaze:0,lift:0,lean:0,tilt:0};

  begin(expected=false) {
    this.beats=[]; this.waiting=expected; this.resolved=!expected;
    this.index=-1; this.local=undefined; this.handled.clear();
    this.lastStart=-Infinity; this.count=0;
  }
  offer(beats:SemanticBeat[]|undefined, audio:number, duration:number) {
    if(this.resolved)return false;
    this.waiting=false;
    this.resolved=true;
    if(!beats?.length || duration-audio<300)return false;
    // "别硬撑，我陪你" is a comforting appeal. Looking at the first word
    // alone would give the listener a reprimanding finger wag.
    const comforting=beats.some(b=>['安慰','低落','歉意'].includes(b.intent));
    this.beats=comforting ? beats.map(b=>b.intent==='劝阻'?{...b,intent:'安慰'}:b) : beats;
    return true;
  }
  get active(){return this.beats.length>0;}
  remember(action:PlanAction){this.local=action;}
  // Only the discrete local action can wait. Never delay audio, gaze or inference.
  defer(audio:number,duration:number,lead:number) {
    return this.waiting && audio<Math.min(720,duration*.3,duration-lead-250);
  }
  snapshot(){
    return {waiting:this.waiting,stage:this.index,intent:this.beats[this.index]?.intent,beats:this.beats};
  }
  // The audio duration may go from estimated to final mid-phrase. Only move
  // forward, even if the new duration would put us back in an earlier stage.
  mix(delta:number,audio:number,duration:number,playing:boolean,display:Record<string,number>) {
    if(playing && delta>0) {
      while(this.index+1<this.beats.length && this.beats[this.index+1].at*duration<=audio)this.index++;
    }
    const beat=this.beats[this.index], target:Reading|undefined=beat && readings[beat.intent];
    const alpha=1-Math.exp(-delta*(target?10:6));
    this.blend+=((target ? .82 : 0)-this.blend)*alpha;
    if(!target && this.blend<.001){
      this.blend=0;
      return;
    }
    for(const key of Object.keys(display)){
      const previous=this.color[key]??0;
      const next=(target?.affect[key]??0)*.82;
      this.color[key]=previous+(next-previous)*alpha;
      display[key]=display[key]*(1-this.blend)+this.color[key];
    }
    for(const key of ['gaze','lift','lean','tilt'] as const){
      this.pose[key]+=((target?.[key]??0)-this.pose[key])*alpha;
    }
    return this.pose;
  }
  // Keep eligible V7 variations and posture. A change in meaning can select
  // a different native action, but cannot bypass admission or force a cut.
  due(audio:number,duration:number,preparation:(a:PlanAction)=>number):Cue|undefined {
    if(this.count>=2 || (!this.local && audio<160) || this.beats.some(b=>b.intent==='转述'))return;
    const specific=this.beats.some(b=>readings[b.intent].action);
    for(const [index,beat] of this.beats.entries()){
      if(this.handled.has(index))continue;
      const r=readings[beat.intent], local=this.local;
      // Save the native slot for an explicit change of intent. For example,
      // act out hesitation through the gaze if the idea follows too soon
      // for a complete hand-to-cheek, release and raised-index sequence.
      if(specific && !r.action)continue;
      if(index>0 && beat.intent===this.beats[index-1].intent)continue;
      if(beat.intent==='思考' && this.beats.slice(index+1).some(b=>
        b.intent==='主意' && (b.at-beat.at)*duration<6000))continue;
      const id=local && r.compatible?.includes(local.id)?local.id:r.action;
      if(!id)continue;
      const entry=actionById(id)!;
      const same=local?.id===id?local:undefined;
      const anchor=beat.at*duration;
      const action:PlanAction={
        id,variant:same?.variant??((local?.variant??0)%entry.variants),
        strength:same?.strength??(entry.kind==='body' ? .72 : .83),
        posture:same?.posture??{lean:(r.lean??0)/8,shift:(r.tilt??0)/10},
        onset_fraction:Math.min(.95,beat.at),hold_ms:same?.hold_ms??entry.default_hold_ms,
      };
      const lead=preparation(action);
      const earliest=index===0 ? 0 : Math.min(anchor,Math.max(240,this.beats[index-1].at*duration));
      if(audio<Math.max(earliest,anchor-lead))continue;
      this.handled.add(index);
      const room=duration-audio-lead;
      const expired=room<180 || audio-anchor>650 || audio-this.lastStart<3000;
      action.hold_ms=Math.round(Math.max(400,Math.min(action.hold_ms,room,1600)));
      return {index,action,lead,anchor,expired};
    }
  }
  committed(audio:number){this.count++;this.lastStart=audio;}
}
