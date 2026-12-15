import { ease } from './upstream/src/body-motion';

type Point = {x:number; y:number};
const clamp = (v:number,lo:number,hi:number)=>Math.min(hi,Math.max(lo,v));
const mix = (a:number,b:number,w:number)=>a+(b-a)*w;
const approach = (value:number,target:number,rate:number,dt:number,maxSpeed:number) =>
  value + clamp((target-value)*(1-Math.exp(-rate*dt)),-maxSpeed*dt,maxSpeed*dt);

// Minimal feedback controller in Cubism model coordinates. The artist's arm
// has coupled shoulder/elbow transforms, so use the *rendered* tip as feedback.
export class FollowHand {
  private pointer?: Point;
  private until = -Infinity;
  private tip?: Point;
  private last = -1;
  private shoulder = .1;
  private elbow = .68;
  private wrist = 0;
  private x = .205;
  private y = .55;
  private lookX = 0;
  private lookY = 0;
  private turn = 0;
  private lift = 0;

  target(x:number,y:number,now:number) {
    if(!Number.isFinite(x+y))return;
    this.pointer = {x,y};
    this.until = now + 2350;
  }
  observe(vertices:Float32Array) {
    // Distal edge of ArtMesh0. Read once after geometry, never re-evaluate
    // Core or its physics just to iterate the solver.
    this.tip = {
      x:(vertices[0]+vertices[2]+vertices[50])/3,
      y:(vertices[1]+vertices[3]+vertices[51])/3,
    };
  }
  clear(){this.last=-1;this.tip=undefined;this.pointer=undefined;}

  drive(pose:Record<string,number>,now:number,t:number,enter:number,holdEnd:number,variant:number,strength:number) {
    if(this.last<0||t<this.last){
      this.shoulder=.1;this.elbow=.68;this.wrist=0;
      this.x=.205;this.y=.55;this.lookX=this.lookY=0;this.tip=undefined;
      this.turn=this.lift=0;
      this.last=t;
    }
    const dt=clamp((t-this.last)/1000,0,.06);
    this.last=t;
    const angle=(t-enter)*.0024;
    const sin=Math.sin(angle), cos=Math.cos(angle);
    const path = variant===1
      ? {x:.23+.072*sin**3,y:.588+.0042*(13*cos-5*Math.cos(2*angle)-2*Math.cos(3*angle)-Math.cos(4*angle))}
      : variant===2 ? {x:.223+.081*sin,y:.585+.042*Math.sin(angle*2)}
      : {x:.22+.06*cos,y:.588+.053*sin};
    const target = this.pointer && now<this.until ? this.pointer : path;
    // At low targets this arm runs out of downward rotation before the
    // forearm reaches the centre. Project onto the measured reachable arc.
    const tx=clamp(target.x,.113,.315);
    const ty=clamp(target.y,.565-.38*(tx-.11),Math.min(.655,.59+.53*(tx-.11)));
    this.x=approach(this.x,tx,14,dt,.78);
    this.y=approach(this.y,ty,14,dt,.78);
    this.lookX=approach(this.lookX,clamp(target.x*2.3,-.75,.72),17,dt,5.8);
    this.lookY=approach(this.lookY,clamp((target.y-.655)*1.7,-.6,.46),17,dt,5.8);
    // Let the eyes track each corner, but shift weight only for a sustained
    // reach. Read the reachable goal, never the finger's own tracking error.
    this.turn=approach(this.turn,(this.x-.21)*9,3.6,dt,2.2);
    this.lift=approach(this.lift,(this.y-.585)*12,3,dt,1.7);

    const exit=1-ease((t-holdEnd)/390);
    const reach=ease((t-enter*.5)/(enter*.5))*exit;
    const tracking=reach>.96 && this.tip;
    const dx=tracking?this.x-tracking.x:0,dy=tracking?this.y-tracking.y:0;
    // Approximate inverse Jacobian near the resting reach. Limit both the
    // correction and joint speed near the edges of the reachable arc.
    const upper=tracking ? this.shoulder+3.55*dy-.24*dx : .115+3*(this.y-.555);
    const fore=tracking ? this.elbow-.96*dx-Math.max(0,this.shoulder)*1.6*dy : .672-.86*(this.x-.21)-.7*(this.y-.555);
    this.shoulder=approach(this.shoulder,clamp(upper,-.23,.51),10,dt,1.7);
    this.elbow=approach(this.elbow,clamp(fore,.518,.833),13,dt,.61);
    this.wrist=approach(this.wrist,clamp(1.5*(this.x-.21)+.44*this.shoulder,-.34,.42),10,dt,1.5);
    const lead=ease(t/240)*exit,head=ease((t-90)/480)*(1-ease((t-holdEnd)/650));
    const trunk=ease((t-260)/760)*(1-ease((t-holdEnd)/910))*strength;
    pose.Param36=mix(pose.Param36,this.shoulder,reach);
    pose.Param39=mix(pose.Param39,.315-.12*this.shoulder,reach);
    pose.Param41=mix(pose.Param41,this.elbow,reach);
    pose.Param42=mix(pose.Param42,this.wrist,reach);
    pose.Param43=mix(pose.Param43,.24*this.wrist,reach);
    pose.AngleX=this.lookX*16*head*strength;
    pose.AngleY=this.lookY*12*head*strength;
    pose.AngleZ=-this.lookX*7*head*strength;
    pose.PositionX=(6+5*this.turn)*trunk;
    pose.PositionZ=(-3-5*this.turn)*trunk;
    pose.PositionY=2.5*this.lift*trunk;
    pose.LeanInput=(-7+3*this.lift)*trunk;
    return {ParamEyeBallX:this.lookX*lead,ParamEyeBallY:this.lookY*lead,ParamMouthForm:.36*head,
      ParamBrowRY:.18*head,ParamBrowLY:.09*head};
  }
}
