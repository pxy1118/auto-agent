import type { CubismModel } from './upstream/vendor/cubism/Framework/src/model/cubismmodel';

// A separate, front-facing right palm for the arm on the viewer's left.
// Local art coordinates run from 0..128. The wrist pivot is (64,110).
function palmTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(4,4);
  ctx.lineJoin = ctx.lineCap = 'round';
  const outline = new Path2D(`M46 123 C46 112 44 106 39 98 Q34 89 30 75
    L19 53 Q15 45 19 43 Q22 41 26 46 L41 67 Q43 69 43 65
    L34 29 Q32 21 36 20 Q40 19 42 25 L54 59 Q56 62 56 58
    L54 15 Q54 8 59 8 Q64 8 65 16 L68 56 Q69 60 71 56
    L80 23 C82 14 91 15 90 24 L84 62 Q83 70 85 77
    Q89 74 93 68 C98 60 105 57 109 59 Q113 61 108 67
    Q100 76 97 84 Q92 98 85 104 Q81 108 81 122 Z`);
  ctx.save();
  ctx.clip(outline);
  ctx.fillStyle='#fff6f3';ctx.fillRect(0,0,128,128);
  function shade(x:number,y:number,r:number,color:string) {
    const gradient = ctx.createRadialGradient(x,y,0,x,y,r);
    gradient.addColorStop(0,color);
    gradient.addColorStop(1,'rgba(253,153,136,0)');
    ctx.fillStyle=gradient;ctx.fillRect(x-r,y-r,2*r,2*r);
  }
  function line(d:string,color:string,width:number) {
    ctx.strokeStyle=color;ctx.lineWidth=width;ctx.stroke(new Path2D(d));
  }
  shade(43,84,22,'#ffd5cf');
  shade(82,89,19,'#ffd8cd');
  shade(62,113,19,'#edaf9c90');
  for(const [x,y] of [[21,46],[37,24],[59,11],[86,21],[107,61]]) shade(x,y,12,'#ffc4b88c');
  line('M15 43 L35 82 Q39 97 45 104 M34 21 L47 68 M54 12 L59 60 M89 16 L82 66 M110 67 Q98 81 94 93 L81 110','#f4ad9b50',4);
  line('M44 69 Q55 65 75 70 M49 81 Q57 76 65 77 M81 78 Q71 81 70 96 M77 81 L86 76','#d992824f',1.4);
  line('M54 70 Q64 68 73 71 M81 82 Q75 85 74 91 M48 87 L52 92','#fffdfb',2.1);
  line('M24 58 L28 56 M42 45 L47 44 M58 36 L63 36 M78 43 L83 44 M95 72 L99 75','#e7a99e91',.85);
  ctx.restore();
  ctx.strokeStyle='#995e52';ctx.lineWidth=.85;ctx.stroke(outline);
  return canvas;
}

export type PalmPose = { spread:number; turn:number; curl:number };
const steps = 16;
const stride = steps + 1;
export class PalmRig {
  readonly view: CubismModel;
  private readonly points = new Float32Array(stride*stride*2);
  private readonly uv = new Float32Array(stride*stride*2);
  private readonly triangles = new Uint16Array(steps*steps*6);
  private enabled = false;
  private nearCheek = false;

  static create(model:CubismModel, gl:WebGLRenderingContext, slot:number, hash:string) {
    // The vertex landmarks below are specific to this imported mesh topology.
    if(hash !== '77bea8c13820edd4167ebda37c5a5bd78b782186bdf6c58a5c47bf5efff79df6') return;
    const names = ['ArtMesh249','ArtMesh250','ArtMesh251','ArtMesh284','ArtMesh285','ArtMesh286'];
    const ids = Array.from({length:model.getDrawableCount()},(_,i)=>model.getDrawableId(i).getString().s);
    const group = names.map(name=>ids.indexOf(name));
    if(group.includes(-1) || model.getDrawableVertexCount(group[4])!==111) return;
    const texture=gl.createTexture();
    if(!texture)return;
    gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,1);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,palmTexture());
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D,null);
    if(gl.getError()!==gl.NO_ERROR){gl.deleteTexture(texture);return;}
    return new PalmRig(model, group[4], group, slot, texture);
  }

  private constructor(private model:CubismModel,private palm:number,group:number[],slot:number,readonly texture:WebGLTexture) {
    // Only the renderer receives this view. The Core model and its physics
    // still evaluate the original wrist, hand, sleeve and all masks.
    const view: CubismModel = this.view = Object.create(model);
    // The default pointing hand passes behind the side fringe. For cheek
    // contact lift just its hand group, keeping all nine layers in order.
    const front = new Int32Array(model.getDrawableCount());
    view.getDrawableRenderOrders = () => {
      const orders=model.getDrawableRenderOrders();
      if(!this.nearCheek || orders[161]!==311 || orders[149]!==676)return orders;
      for(let i=0;i<orders.length;i++){
        const rank=orders[i];
        front[i]=rank>=308 && rank<=316 ? rank+358 : rank>316 && rank<=674 ? rank-9 : rank;
      }
      return front;
    };
    view.getDrawableDynamicFlagIsVisible = i => model.getDrawableDynamicFlagIsVisible(i) &&
      (!this.enabled || i===palm || !group.includes(i));
    view.getDrawableVertices = i => this.enabled && i===palm ? this.points : model.getDrawableVertices(i);
    view.getDrawableVertexUvs = i => this.enabled && i===palm ? this.uv : model.getDrawableVertexUvs(i);
    view.getDrawableTextureIndex = i => this.enabled && i===palm ? slot : model.getDrawableTextureIndex(i);
    view.getDrawableVertexIndices = i => this.enabled && i===palm ? this.triangles : model.getDrawableVertexIndices(i);
    view.getDrawableVertexIndexCount = i => this.enabled && i===palm ? this.triangles.length : model.getDrawableVertexIndexCount(i);
    view.getDrawableVertexCount = i => this.enabled && i===palm ? stride*stride : model.getDrawableVertexCount(i);
    for(let y=0;y<=steps;y++)for(let x=0;x<=steps;x++){
      const i=y*stride+x;
      this.uv[2*i]=x/steps;this.uv[2*i+1]=1-y/steps;
      if(x<steps && y<steps)this.triangles.set([i,i+stride,i+1,i+1,i+stride,i+stride+1],(y*steps+x)*6);
    }
  }

  update(pose?:PalmPose,nearCheek=false) {
    this.nearCheek=nearCheek;
    this.enabled = !!pose && this.model.getDrawableOpacity(this.palm)>.5;
    if(!this.enabled || !pose)return;
    const v=this.model.getDrawableVertexPositions(this.palm);
    // Landmarks 106 and 97 track the radiocarpal joint and middle knuckle.
    const x=v[212],y=v[213],dx=(v[194]-x)/46,dy=(v[195]-y)/46;
    for(let i=0;i<this.points.length;i+=2){
      const u=this.uv[i]*128-64,h=this.uv[i+1]*128-18;
      const tip=Math.max(0,(h-44)/60), palm=Math.max(0,Math.min(1,h/40));
      const width=1+tip*pose.spread-.36*palm*pose.turn;
      const lateral=u*width+pose.turn*palm*4;
      const height=h-13*tip*tip*pose.curl*(1-u/90);
      this.points[i]=x+dy*lateral+dx*height;
      this.points[i+1]=y-dx*lateral+dy*height;
    }
  }
}
