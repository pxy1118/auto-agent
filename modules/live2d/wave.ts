import {ease} from './upstream/src/body-motion';

// Keep the native switch timing and guide the elbow out before the wrist leads
// each change of direction. The fingertips drag slightly behind the wrist.
export function wavePose(t:number,enter:number,holdEnd:number,variant:number,strength:number) {
  const h = (t-enter)/1000;
  const rise = ease((t-250)/570);
  const fall = ease((t-holdEnd)/460);
  const weight = rise*(1-fall);
  const speed = [1.52,2.18,1.08][variant];
  const angle = 2*Math.PI*speed*(h+.045);
  const window = ease((h+.28)/.28)*(1-ease((h-1.02)/.44))*strength;
  const flick = Math.sin(angle)*window;
  const elbow = Math.sin(angle-.72)*window;
  const fingers = Math.sin(angle-.45)*window;
  const high = variant===1 ? .455 : variant===2 ? .335 : .395;
  const joints = {
    Param62: high + .018*elbow,
    Param59: variant===2 ? .46 : .30,
    Param60: .487 + .034*elbow,
    Param61: -.31 + (variant===1 ? .34 : .45)*flick,
  };
  return {weight,joints,
    palm:{spread:-.25*(1-weight)+.19*fingers,turn:1-weight+.18*weight*Math.abs(elbow),curl:.5*(1-weight)+.24*(1-fingers)},
    expression:{EyeSmile:.52*weight,ParamMouthForm:.61*weight,ParamBrowLY:.15*weight,
      ParamBrowRY:.1*weight,ShoulderYy:3*weight,ParamEyeBallX:-.09*elbow*weight}};
}
