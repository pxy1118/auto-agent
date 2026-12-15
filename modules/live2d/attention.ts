import type { Listening } from '../../shared/protocol.js';

const follow = (value: number, target: number, dt: number, speed: number) =>
  value + (target - value) * (1 - Math.exp(-dt * speed));
const pulse = (t: number, duration: number) =>
  t >= 0 && t < duration ? Math.sin(Math.PI * t / duration) ** 2 : 0;

/** Local attention only. No camera or microphone samples are read here. */
export class Attention {
  private mode: Listening = 'idle';
  private age = 0;
  private nodAge = Infinity;
  private glanceIn = 2.8;
  private glance = 0;
  private side = 1;
  private eyeX = 0;
  private eyeY = 0;
  private turn = 0;
  private shift = 0;
  private lean = 0;
  private tilt = 0;
  private pointer = {x:0, y:0, life:0};

  constructor(private random = Math.random) {}

  set(mode: Listening, nod = false) {
    if (mode !== this.mode) {
      this.age = 0;
      this.mode = mode;
      if (mode === 'thinking' || mode === 'listening') this.side = this.random() < .5 ? -1 : 1;
    }
    if (nod && this.nodAge > .95) this.nodAge = 0;
    if (mode === 'thinking') this.nodAge = Infinity;
  }

  point(x: number, y: number) {
    const limit = (v: number) => Math.min(1, Math.max(-1, v));
    this.pointer = {x:limit(x), y:limit(y), life:1.35};
  }

  tick(dt: number, busy: boolean) {
    this.age += dt;
    this.nodAge += dt;
    this.pointer.life -= dt;
    const idle = this.mode === 'idle' && !busy;
    const listening = !busy && (this.mode === 'listening' || this.mode === 'hesitating');
    const thinking = !busy && this.mode === 'thinking';
    const pointer = idle && this.pointer.life > 0;
    if (idle && !pointer && (this.glanceIn -= dt) <= 0) {
      this.glanceIn = 4 + this.random()*5;
      this.glance = .45 + this.random()*.55;
      this.side = this.random() < .5 ? -1 : 1;
    }
    this.glance -= dt;
    const glance = idle && this.glance > 0;
    // The eyes acquire a target first. Head and torso follow at lower speeds.
    const away = thinking && this.age < 1.7;
    const x = pointer ? this.pointer.x*.46 : this.side*(away ? .32 : glance ? .18 : 0);
    const y = pointer ? this.pointer.y*.32 : away ? .24 : thinking ? -.10 : listening ? -.045 : glance ? -.07 : 0;
    this.eyeX = follow(this.eyeX, x, dt, 22);
    this.eyeY = follow(this.eyeY, y, dt, 20);
    this.turn = follow(this.turn, this.eyeX * 18, dt, 5.8);
    this.shift = follow(this.shift, this.turn * .38, dt, 3.2);
    this.lean = follow(this.lean, listening ? 1 : thinking ? -.35 : 0, dt, 4.5);
    this.tilt = follow(this.tilt, listening ? this.side*(this.mode === 'hesitating' ? 5 : 3) : -this.turn*.28, dt, 5);
    const nod = busy ? 0 : pulse(this.nodAge,.52);
    const settle = busy ? 0 : pulse(this.nodAge-.43,.35);
    const body = busy ? 0 : pulse(this.nodAge-.09,.58);
    return {ParamEyeBallX:this.eyeX,ParamEyeBallY:this.eyeY,AngleX:this.turn,
      AngleY:1.7*this.lean+3*this.eyeY-6*nod+settle,AngleZ:this.tilt,
      PositionX:this.shift,PositionY:-.8*body,PositionZ:2.6*this.lean+body,LeanInput:-4.5*this.lean-1.6*body,
      ShoulderX:this.shift*1.3,ShoulderYy:this.lean*2,ParamBrowLY:.11*this.lean,ParamBrowRY:.07*this.lean};
  }
}
