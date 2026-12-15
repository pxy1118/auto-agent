import { ease, type ActingTime } from './upstream/src/body-motion';

export const handVariants = {
  giggle: ['低头掩嘴笑两声', '侧过脸忍笑，再偷看', '先抿嘴，再笑弯眼'],
  listen: ['抬手侧耳凑近', '先侧头，听清后点头', '抬眉探身，再往旁边听'],
  ponder: ['指尖靠脸，向上想', '垂眼思索，再抬眼', '侧过脸想，再轻点脸颊'],
  idea: ['抬眼，举指点一下', '低头想，再抬手点两下', '看向指尖，再转回来说'],
  wag: ['侧身靠近，轻摇两下', '收身挑眉，慢摇一下', '歪头摆指，点头收住'],
};
type Pose = Record<string, number>;
const pulse = (t: number, peak: number, width: number) => 1 - ease(Math.abs(t - peak) / width);

// Times in seconds relative to the completed reach. Only slow down at
// reversals. Separate pulses for each side stalled the wrist at the centre.
const wagTurns: [number, number][][] = [
  [[-.23,0],[.035,-.82],[.34,1],[.62,-.87],[.9,.68],[1.21,-.24],[1.49,0]],
  [[-.12,0],[.23,.53],[.67,-1],[1.05,.38],[1.42,0]],
  [[-.28,0],[.02,.82],[.32,-1],[.59,.76],[.85,-.42],[1.14,.09],[1.36,0]],
];
function wagArc(variant: number, h: number) {
  const turns = wagTurns[variant];
  if (h <= turns[0][0]) return 0;
  for (let i = 1; i < turns.length; i++) {
    const [end, to] = turns[i];
    if (h >= end) continue;
    const [start, from] = turns[i-1];
    return from + (to-from) * (.5 - .5*Math.cos(Math.PI*(h-start)/(end-start)));
  }
  return 0;
}

// Follow the artist's drawing switch and initial reach. Guide the last part of
// the reach into a second pose, then rejoin the native exit before it switches.
export function handAct(name: string, variant: number, time: ActingTime, strength: number, pose: Pose) {
  const {t, enter, holdEnd, exit} = time;
  const h = (t - enter) / 1000;
  const reach = ease((t - enter * .46) / (enter * .54)) * (1 - ease((t - holdEnd) / (exit * (name==='wag' ? .45 : .34))));
  const out = 1 - ease((t - holdEnd) / (exit * .78));
  const head = ease((t - 110) / 750) * out;
  const trunk = ease((t - 270) / 820) * out;
  const eyes = ease(t / 240) * out;
  const prepare = pulse(t,385,375)*out;
  const recover = ease((h-.58)/.91);
  const beat = (at: number, width = .24) => pulse(h, at, width);
  const a = variant === 0, b = variant === 1;
  // The hand must reach the cheek even at low intensity. Only scale flourishes.
  function guide(target: Pose) {
    for (const [id, value] of Object.entries(target)) pose[id] += (value - pose[id]) * reach;
  }
  let body: Pose, expression: Pose;
  if (name === 'giggle') {
    const laugh = a ? beat(.2,.2) + .62*beat(.59,.21) : b ? beat(.5,.34) : beat(.74,.25) + .5*beat(1.08,.18);
    const smile = ease((h + (a ? .6 : b ? .25 : .04)) / .46);
    const fold = beat(a ? .38 : b ? .47 : .88,.78);
    guide({Param62:.42, Param59:b ? .85 : .91, Param60:.731 + .007*laugh, Param61:.012 + .035*laugh});
    body = {AngleX:(b ? -14+9*recover : -4)*head, AngleZ:(b ? -6 : -11+4*recover)*head,
      AngleY:(-4 - 3*fold - 3.6*laugh)*head, PositionY:2*prepare - (1.6*laugh+1.3*fold)*trunk,
      PositionX:(b ? -9 : -5)*trunk*(1-.55*recover), PositionZ:(b ? -6 : 5)*trunk*(.45+.65*fold),
      LeanInput:4*prepare - (3 + 8*fold + 1.3*laugh)*trunk};
    expression = {EyeSmile:.82*smile*head, ParamEyeLOpen:-.84*smile*head, ParamEyeROpen:-.84*smile*head,
      ParamMouthForm:(.32+.48*smile)*head, ParamEyeBallX:b ? -.4*eyes*(1-ease((h-.48)/.32)) : 0,
      ShoulderYy:6*laugh*trunk};
  } else if (name === 'listen') {
    const lean = b ? 1 - .55*ease((h-.25)/.6) : a ? .68+.42*beat(.36,.79) : .48+.63*ease(h/.65);
    const answer = b ? beat(.79,.37) : 0;
    guide({Param62:.29,Param59:.54,Param60:.605+.009*lean,Param61:-.13});
    body = {AngleZ:(b ? -17 : -13)*head, AngleX:(a ? 6 : b ? 11 : -4)*head,
      AngleY:(3-(b ? 8*beat(.68,.32) : 0))*head, PositionX:-8*trunk*lean, PositionZ:10*trunk*lean-3*prepare,
      PositionY:(1.8-3*lean-2*answer)*trunk,LeanInput:3*prepare-(13*lean+4*answer)*trunk};
    expression = {ParamBrowLY:.28*head,ParamBrowRY:.13*head,ParamEyeBallX:(b ? -.36 : -.16)*eyes,
      ParamEyeBallY:.08*eyes,ShoulderX:-4*trunk};
  } else if (name === 'ponder') {
    const back = ease((h-.52)/.34);
    // With the tilted head, take the fingertip down along the cheek, then
    // tap from the elbow. Bending the index alone takes it up to the eye.
    const tap = variant===2 ? beat(.48,.29) : 0;
    guide({Param36:.547,Param39:b ? .123 : a ? .16 : .19,Param41:.827+.012*tap,
      Param42:b ? .18 : .19,Param43:.035});
    body = {AngleX:(a ? 6 : b ? 2 : 12)*head, AngleZ:(a ? 10 : b ? 6 : 12)*head,
      AngleY:(a ? 1 : b ? -9+8*back : -4)*head, LeanInput:((b ? -7 : 6)*(1-recover)-2*recover)*trunk,
      PositionX:(b ? -4 : 4)*trunk*(1-.6*recover), PositionZ:3*prepare-(b ? 4 : 7)*trunk*(1-.55*recover),
      PositionY:(b ? -2+2*recover : 1.2-1.3*recover)*trunk};
    expression = {ParamEyeBallX:(a ? -.44 : b ? .28 : .48)*eyes*(1-back),
      ParamEyeBallY:(b ? -.42 : .46)*eyes*(1-back),ParamBrowLY:.21*head,ParamBrowRY:-.12*head,Mouthpucker:.23*head};
  } else if (name === 'idea') {
    const tap = b ? beat(.16)+.68*beat(.58) : a ? beat(.12,.31) : beat(.85,.35);
    const look = eyes*(1-ease((h-(variant===2 ? .48 : -.12))/.38));
    const lift = beat(b ? .22 : a ? .04 : .7,b ? .82 : .65);
    guide({Param36:(a ? .34 : b ? .22 : .45)+.055*tap,Param39:.26,Param41:.593-.045*tap,Param42:-.17+.12*tap,Param43:-.12*tap});
    body = {AngleX:(variant===2 ? 12 : -4)*look,AngleY:(b ? -7 : 4)*look + (4-4*tap)*head,
      AngleZ:(b ? -6 : 5)*head, PositionY:-3*prepare+(1.8*tap+2.7*lift)*trunk,
      PositionX:(variant===2 ? 12 : 8)*trunk*(1-.62*recover),PositionZ:4*prepare-(3+5*lift)*trunk,
      LeanInput:-5*prepare+(5*lift-8*ease((h+.05)/.86))*trunk};
    expression = {ParamEyeBallX:(variant===2 ? .54 : -.32)*look, ParamEyeBallY:(b ? -.32 : .38)*look,
      ParamBrowLY:.35*head,ParamBrowRY:.28*head,ParamMouthForm:.46*head,ShoulderYy:5*tap*trunk};
  } else if (name === 'wag') {
    // On this rig increasing Param41 moves the hand IN, while increasing
    // Param42 moves the tip OUT. Keep the index almost in line with the palm.
    const arc = (lead: number) => wagArc(variant,h+lead)*strength;
    const forearm = arc(.054), wrist = arc(0), tip = arc(-.027);
    const emphasis = beat(b ? .65 : .32,b ? .6 : .71);
    const nod = variant===2 ? beat(1.09,.36) : 0;
    const settle = ease((h-.68)/.86);
    guide({
      Param36:(b ? .24 : .18) + .044*emphasis*strength - .018*forearm**2 - .035*nod*strength,
      Param39:.292 + .026*emphasis*strength,
      Param41:(a ? .674 : b ? .663 : .655) - .017*forearm,
      Param42:(a ? .033 : b ? .178 : .117) + (b ? .31 : .258)*wrist,
      Param43:.035 + .064*tip,
    });
    // Soften the inward hook of the original pointing exit before the
    // drawing changes, so putting the hand down doesn't read as another wag.
    const lower = pulse((t-holdEnd)/exit,.331,.19);
    pose.Param41 -= .033*lower;
    pose.Param42 += .065*lower;
    // One weight transfer across the phrase. The head counters the turn
    // and the gaze stays with the listener through the small wrist beats.
    const shift = (a ? 1 : b ? -.85 : -1)*(1-.56*settle);
    const press = beat(b ? .77 : .48,.76);
    body = {
      PositionX:(a ? 10 : b ? -9 : 8)*trunk*(1-.46*settle) - 3*prepare,
      PositionZ:3*prepare - (8*shift + 2*press)*trunk,
      PositionY:-1.6*prepare + (1.6-2.8*press-1.6*nod-1.2*settle)*trunk,
      LeanInput:3*prepare + ((b ? 11 : -5)*(1-.6*settle) - (b ? 10 : 6)*press - 4*nod)*trunk,
      AngleX:((a ? -6 : b ? 8 : -8)*(1-.62*settle) + (b ? -8 : 7)*emphasis)*head,
      AngleZ:(a ? -5+3*settle : b ? -6+4*emphasis : 13-9*settle)*head,
      AngleY:((b ? 6 : 2)-3*emphasis-8*nod)*head,
    };
    expression = {ParamBrowLY:(b ? .32 : -.16)*head,ParamBrowRY:(a ? -.12 : .19)*head,
      ParamEyeBallX:(b ? -.14 : .12)*eyes*(1-emphasis),ParamMouthForm:variant===2 ? .48*head : .08*head};
  } else return;
  for (const [id,value] of Object.entries(body)) pose[id] = value*strength;
  for (const id of Object.keys(expression)) expression[id] *= strength;
  return expression;
}
