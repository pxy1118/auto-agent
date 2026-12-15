// Read-only diagnostic for a running local acting service. Synthetic lines only.
// Use the actual TS controller and the same imported motion clips as the client.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const root = new URL('../', import.meta.url);
const read = async path => JSON.parse(await readFile(new URL(path, root), 'utf8'));
const output = new URL('output/acting-study/', root);
const address = new URL(process.argv[2] ?? 'http://127.0.0.1:8773');
const style=process.argv[3] ?? 'natural';
if(!['natural','lively','restrained'].includes(style)) throw Error('未知风格');
if (!['127.0.0.1','localhost','[::1]'].includes(address.hostname)) throw Error('只使用本机推理服务');
async function request(route, body) {
  for (let i=0;i<10;i++) {
    const r = await fetch(new URL(route,address), {
      redirect:'error',signal:AbortSignal.timeout(10000),
      ...(body && {method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}}),
    });
    if (r.status===429) { await r.body?.cancel(); await sleep(120); continue; }
    const data=await r.json();
    if (!r.ok) throw Error(data.error ?? String(r.status));
    return data;
  }
  throw Error('表演服务忙，请在空闲时复跑');
}

// These are situations to inspect, not single correct gesture labels.
const suite=process.argv[4]??'';
const files={fresh:'scripts/acting-holdout.json',quiet:'scripts/acting-quiet.json'};
if(suite&&!Object.hasOwn(files,suite))throw Error('未知用例集');
const cases = suite ? await read(files[suite]) : [
  ['玩笑','我给猫取了个名字叫上班。','噗，那你每天都能理直气壮地说，我要回家陪上班了。'],
  ['玩笑','我把会议开成了静音演唱会。','哈哈哈，我真的忍不住了，大家看你唱了整整三分钟吗？'],
  ['玩笑','讲个笑话给你听。','噗哈哈，你怎么这么可爱呀！'],
  ['倾听','我有一件小事想告诉你。','你说吧，我在听呢。'],
  ['倾听','我刚刚听到了奇怪的声音。','咦，你刚才说的那个声音，是从窗边传来的吗？'],
  ['倾听','我有个秘密。','真的呀？那你靠近一点，悄悄跟我说。'],
  ['思考','你觉得应该先画哪一张？','唔，让我想想，先画有小桥的那张怎么样？'],
  ['思考','这道题是不是哪里不对？','奇怪，明明每一步都对，结果怎么会差一半呢？'],
  ['思考','到底是哪个环节出了问题？','嗯……我有点拿不准，得想一想。'],
  ['想到办法','我总是忘带钥匙。','啊，我想到一个办法了！把钥匙挂在门把手旁边吧。'],
  ['想到办法','为什么每次都差一天？','我明白了，原来是时区的问题！'],
  ['想到办法','两边总对不上。','等等，我知道是怎么回事了，左右两张图贴反了！'],
  ['轻声反对','我今天又想熬夜打游戏了。','那可不行，昨天你就只睡了四个小时。'],
  ['轻声反对','这次是不是可以偷偷跳过检查？','不可以哦，这一步可不能省。'],
  ['轻声反对','你肯定把最后一口吃掉了！','才没有呢，最后一块我还给你留着呢。'],
  ['害羞','你今天好可爱呀。','哎呀，突然这样夸我，我都有点不好意思了。'],
  ['害羞','我把你的照片放在桌上了。','别一直看着我嘛，我的脸都要红了。'],
  ['害羞','你是最可爱的。','真的吗？嘿嘿，有点害羞。'],
  ['受惊','砰！','哇！吓我一跳！'],
  ['受惊','猫突然从柜子上跳了下来。','天哪，刚才那一下真的把我吓到了！'],
  ['受惊','灯怎么突然灭了？','呀，怎么一下子全黑了？你还在吗？'],
  ['日常','我回来了。','欢迎回来呀，今天过得怎么样？'],
  ['日常','我帮你找回了笔记。','谢谢你帮我找了这么久，真的辛苦啦。'],
  ['日常','接下来怎么做？','第一步先把两个文件放在同一个文件夹里。'],
  ['日常','刚才那个问题总算解决了！','太好了，终于成功了，我也跟着松了一口气。'],
  ['日常','今天很难过。','我在呢，不用急着把话说完。'],
  ['日常','那我们明天见。','好呀，明天见，回去路上小心。'],
  ['信息','现在几点？','现在是下午三点十五分。'],
  ['信息','一百减二十等于多少？','等于八十。'],
  ['信息','这个文件在哪？','在下载目录的第二个文件夹里。'],
  ['信息','会议改到哪天了？','会议改到了周三上午九点。'],
  ['信息','用什么单位？','这里的单位是毫米。'],
  ['信息','进度怎么样？','还有两项没有完成。'],
  ['同句不同语境','我的实验成功了。','真的吗？'],
  ['同句不同语境','我今天被辞退了。','真的吗？'],
  ['同句不同语境','我会早点睡的。','好，我知道了。'],
  ['同句不同语境','对不起，我没有帮上忙。','好，我知道了。'],
];

const {manifest}=await read('models/live2d/asset-pack.json');
const channels=manifest.actionProfile.channels;
const neutral=Object.fromEntries(channels.map(p=>[p.id,p.default]));
const compiled=await build({entryPoints:[fileURLToPath(new URL('modules/live2d/upstream/src/performance.ts',root))],bundle:true,write:false,format:'esm',platform:'browser'});
const {PerformanceController}=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].contents).toString('base64'));
const uuid=()=>randomUUID().replaceAll('-','');
const health=await request('/health');
if(!health.ready || health.driver!=='native28_motion')throw Error('服务未就绪或版本不匹配');
const rows=[];
for (const [scene,context,text] of cases) {
  const session_id=uuid(), speech_id=uuid(), clause=0;
  const pre=await request('/stream/prefill',{session_id,context,emotion_context:context,text,clauses:[{clause,text,start:0,end:[...text].length}]});
  const duration=Math.max(320,text.length*225);
  const trial={scene,context,text,duration,plans:[]};
  for(const at of [50,500]) {
    if (at+50>=duration) continue;
    const ctrl=new PerformanceController(channels,manifest.motions,true);
    ctrl.start({session_id,motion_style:style},neutral);
    ctrl.utterance({session_id,speech_id,text,clauses:[{clause,text,start_fraction:0}],
      affect_timeline:pre.affect_timeline,audio_duration_ms:duration,audio_duration_final:false});
    const tick=ms=>ctrl.tick(.05,{phase:'playing',speech_id,audio_time_ms:ms},neutral);
    for(let t=50;t<=at;t+=50)tick(t);
    const s=ctrl.state();
    const {plan}=await request('/stream/plan',{session_id,clause,feature_id:pre.clauses[0].feature_id,
      planner_state:s.planner_state,affect:s.affect_vector});
    const res=ctrl.offerPlan({session_id,speech_id,clause,plan});
    if(!res.accepted)throw Error(res.reason);
    let play;
    for(let t=at+50;t<=duration;t+=50){
      tick(t);play=ctrl.state().plan_history[0];
      if(play)break;
    }
    const timing=play?.timing;
    if(at===50)trial.firstSample={affect:s.affect_vector,planner:s.planner_state};
    trial.plans.push({at,emotion:s.affect.dominant_label,intensity:s.affect.intensity,
      action:plan.action,confidence:plan.confidence.action,selected:play?.plan.action.id??null,
      committed:play?.committed??false,reason:play?.reason,anchorMs:Math.round(duration*plan.action.onset_fraction),
      leadMs:timing?.preparation_ms});
  }
  rows.push(trial);
}
const counts=values=>Object.fromEntries([...new Set(values)].map(v=>[v,values.filter(x=>x===v).length]));
const summary=[0,1].map(i=>{
  const plans=rows.map(r=>r.plans[i]).filter(Boolean);
  const active=plans.filter(p=>p.selected&&p.selected!=='none');
  return {at:plans[0].at,total:plans.length,raw:counts(plans.map(p=>p.action.id)),selected:counts(plans.map(p=>p.selected)),
    replacements:plans.filter(p=>p.selected&&p.selected!==p.action.id).length,
    nonempty:active.length,admitted:active.filter(p=>p.committed).length,
    insufficientLeadEvenAtStart:active.filter(p=>p.anchorMs<p.leadMs).length};
});
const report={style,version:health.runtime_version,event:health.run?.models?.event?.sha256,actions:health.action_catalog?.actions,
  method:'独立冷启动台词，真实本地推理，按每字 225 毫秒模拟语音，50 毫秒采样，两个决策时刻分开回放。未使用真实 TTS。',summary,rows};
await mkdir(output,{recursive:true});
const prefix=(suite?suite+'-':'')+(health.runtime_version==='native-v7-candidate'?'native-':'probe-');
await writeFile(new URL(prefix+style+'.json',output),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(summary));
for(const row of rows)console.log(row.scene,row.plans.map(p=>[p.emotion,p.intensity,p.action.id,p.confidence.toFixed(2),p.selected].join('/')).join('  '));
