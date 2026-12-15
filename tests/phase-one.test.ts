import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay, setImmediate as flush } from 'node:timers/promises';
import { CharacterContext } from '../modules/character/context.js';
import { MemoryRepository } from '../modules/character/memory.js';
import { ActingWorker } from '../modules/live2d/worker.js';
import { Conversation } from '../server/conversation.js';
import { DshModel, type DialogueModel } from '../server/dsh.js';
import type { Synthesizer } from '../server/breeze.js';
import type { TimedEvent } from '../shared/protocol.js';
import type { SemanticInput } from '../shared/semantic-acting.js';

const speech: Synthesizer = { async *speech() { yield Buffer.alloc(4800, 18); } };
const chat: DialogueModel = { async *reply() { yield { type: 'text', text: '这是普通对话的回答。' }; } };

function setup(t: import('node:test').TestContext, model = chat, synth?: Synthesizer) {
  const context = new CharacterContext(new MemoryRepository(':memory:'));
  const events: TimedEvent[] = [];
  const call = new Conversation(1, 'auto', model, synth, context, {
    publish(e) {
      events.push(e);
      if (e.type === 'audio.end') queueMicrotask(() => call.receipt({
        ...e, type:'playback', phase:'finished', playedSamples:e.totalSamples,
      }));
    },
  }, () => {}, () => {});
  call.start();
  t.after(() => { call.end(); context.close(); });
  let segment = 0;
  const say = async (text:string, voice = false) => {
    const i = events.length;
    if (!voice) call.submit(text);
    else {
      const at = 10000 + call.now();
      const o = { segment:++segment, session:1, text, at, onsetAt:at-1900, lastVoiceAt:at-700,
        elapsedMs:1900,voicedMs:1200,silenceMs:700,stableMs:400,echoRatio:0 };
      call.observe({...o,type:'observation'});
      call.observe({...o,type:'final'});
    }
    for (let n=0;n<100;n++) {
      const turn = events.slice(i);
      if (turn.some(e => e.type==='turn.done' || e.type==='error')) return turn;
      await delay(5);
    }
    throw Error('等待话轮结束超时 ' + text);
  };
  return {call, context, events, say};
}

test('已确认的语音和文字撤回会取消执行，问进度、含糊指代和单独停声不取消任务', async t => {
  for (const phrase of ['先不要改了','不要执行了','先别写了','先别动手','不要继续执行了','停止执行','取消任务']) {
    for (const voice of [false,true]) {
      const signals: AbortSignal[] = [];
      const h = setup(t, {
        async *reply(req) {
          if (req.user === '开始任务') await req.dsh!.task!(async (signal,scope) => {
            signals.push(signal);
            scope.tool('mock');
            await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
            return {complete:true,usedTools:true,text:'迟到结果',sources:[],tools:[]};
          });
          yield {type:'text',text:'普通回复。'};
        },
      }, speech);
      h.call.submit('开始任务');
      await flush();
      assert.equal(signals.length,1);
      if (voice) {
        const o = {session:1,segment:22,text:'停一下',at:5000,onsetAt:4000,lastVoiceAt:4500,
          elapsedMs:1000,voicedMs:500,silenceMs:500,stableMs:260,echoRatio:0};
        h.call.observe({...o,type:'observation'});
        h.call.observe({...o,type:'final'});
      }
      await h.say('你做到哪一步了',voice);
      const ambiguous=await h.say('先别改那个文件',voice);
      assert.ok(ambiguous.some(e=>e.type==='sentence.ready' && e.text.includes('还在运行')));
      assert.equal(signals[0].aborted,false);
      const turn = await h.say(phrase,voice);
      assert.equal(signals[0].aborted,true,phrase);
      assert.equal(turn.filter(e=>e.type==='task.state' && e.state==='cancelled').length,1);
      assert.ok(!turn.some(e=>e.type==='task.state' && e.result));
      h.call.end();
    }
  }
});

test('否定、讨论、假设和引用不进原生执行器，明确工作和键盘斜杠仍可执行', async () => {
  const model = new DshModel();
  let starts = 0;
  Object.assign(model, {
    agent:{async run(){ starts++; return {complete:true,usedTools:false,tools:[],sources:[],text:'模拟完成'}; }},
    async *speak(){yield '只作说明。';},
    async think(){throw Error('不应启动工具决策');},
  });
  const run = async (user:string,mode:'native'|'auto') => {
    const previous = starts;
    const stream = model.reply({ user, source:'text',voiceOutput:false,context:{system:'',history:[]},signal:new AbortController().signal },mode);
    const messages = [];
    for await (const message of stream) messages.push(message);
    assert.ok(messages.some(e=>e.type==='text'));
    return starts - previous;
  };
  for (const mode of ['auto','native'] as const) {
    for (const user of ['不用 DSH，直接回答就好','不要调用 DSH','如果让 DSH 读文件会怎样？','我用 DSH 解决了问题',
      '你说的“用 DSH 读文件”是什么意思？','可以用 DSH 吗？','别再用DSH了','不要调用 plugin_manager']) {
      assert.equal(await run(user,mode),0,user);
    }
    for (const user of ['用 DSH 读取项目说明','请帮我用DSH读取 README.md','请用 DSH 的 read 工具读取 sample.txt','/help']) {
      assert.equal(await run(user,mode),1,user);
    }
  }
});

test('日常使唤他人不改称呼，记忆撤回跨键盘和语音一致，保留明确命名和复合请求', async t => {
  for (const voice of [false,true]) {
    const h = setup(t,chat,speech);
    await h.say('我叫小明',voice);
    const before = h.context.store.all();
    assert.equal(h.context.store.address?.content,'小明');
    for (const user of ['我叫小王去买菜','我叫小张来开会','我叫小明过来','我叫小明帮个忙','记住我喜欢喝茶，算了不用记了',
      '记住我的短片叫蓝纸鲸，然后算了别记了','以后叫我小李，算了别改了']) {
      await h.say(user,voice);
      assert.deepEqual(h.context.store.all(),before,user);
    }
    await h.say('以后叫我小涟',voice);
    assert.equal(h.context.store.address?.content,'小涟');
    const turn = await h.say('记住，我的短片叫蓝纸鲸，然后帮我写个大纲',voice);
    assert.ok(turn.some(e=>e.type==='turn.confirmed' && e.memory==='saved'));
    assert.equal(h.context.store.all().length,2);
  }
});

test('已删、改正、拒存的内容不进入下一轮主回复、本地动作或语义编排，正常上下文仍保留', async t => {
  for (const action of ['面板删除','忘掉蓝纸鲸','把我的短片名改成海盐','拒存','保留']) {
    const scores:SemanticInput[]=[], prefill:object[]=[], contexts:object[]=[];
    const h = setup(t,{
      async *reply(req){ contexts.push(req.context);yield {type:'text',text:'这是普通对话的回答。'}; },
      async choreograph(input){scores.push(input);return [['这','平静']];},
    });
    const actor = new ActingWorker('http://127.0.0.1','test');
    actor.request=async <T>(_route:string,body:object)=>{
      prefill.push(body);
      const {clauses}=body as {clauses:object[]};
      return {clauses:[{...clauses[0],start_fraction:0,feature_id:'f'.repeat(32)}],affect_timeline:[]} as T;
    };
    await h.say(action==='拒存'?'记住，我的密码是蓝纸鲸':'记住，我的短片叫蓝纸鲸');
    h.call.setActing(actor);
    h.call.setVoice(speech);
    if (action==='面板删除') h.context.store.revise(h.context.store.all()[0]);
    if (action==='忘掉蓝纸鲸'||action.includes('改成')) await h.say(action);
    await h.say('今天好开心');
    assert.equal(scores.length,1);
    for (const path of [scores,prefill,contexts]) {
      assert.ok(path.length);
      assert.equal(JSON.stringify(path).includes('蓝纸鲸'),action==='保留',action);
    }
    h.call.setActing(undefined);
    await h.say('你好吗');
    assert.equal(scores.length,1);
  }
});

test('合成失败后展示文字，未播句子可重播，不重新发起工具或模型请求', async t => {
  let requests = 0;
  const h = setup(t,{
    async *reply(){
      requests++;
      yield {type:'text',text:'第一句已经播放。'};
      yield {type:'text',text:'第二句没有播完。'};
      yield {type:'text',text:'第三句继续显示。'};
    },
  },{async *speech(text){
    if (text.includes('第二句')) throw Error('测试中断');
    yield Buffer.alloc(4800,18);
  }});
  const turn = await h.say('说三句话');
  assert.ok(!h.call.voice);
  assert.ok(turn.some(e=>e.type==='speech.fallback' && e.playedMs===100));
  assert.equal(turn.flatMap(e=>e.type==='reply.delta'?[e.text]:[]).join(''),'第二句没有播完。第三句继续显示。');
  assert.ok(turn.some(e=>e.type==='turn.done'));
  const position = await h.say('刚才说到哪里了');
  const heard = position.flatMap(e=>e.type==='reply.delta'?[e.text]:[]).join('');
  assert.match(heard,/第一句/);
  assert.doesNotMatch(heard,/第二句|第三句/);
  h.call.setVoice(speech);
  const repeat = await h.say('再说一遍');
  assert.equal(repeat.flatMap(e=>e.type==='sentence.ready'?[e.text]:[]).join(''),'第二句没有播完。第三句继续显示。');
  assert.equal(requests,1);
});

test('识别故障保留后台任务，用户显式结束仍可取消',async t=>{
  let job:AbortSignal|undefined;
  const h=setup(t,{async *reply(req){
    await req.dsh!.task!(async (signal,scope)=>{
      job=signal;
      scope.tool('mock');
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      return {complete:false,usedTools:true,text:'迟到',sources:[],tools:[]};
    });
    yield {type:'text',text:'完成'};
  }},speech);
  h.call.submit('开始任务');
  await flush();
  h.call.voiceUnavailable('模拟识别中断',false);
  assert.equal(job?.aborted,false);
  assert.equal(h.call.voice,false);
  const progress=await h.say('你做到哪一步了');
  assert.ok(progress.some(e=>e.type==='reply.delta' && e.text.includes('mock')));
  h.call.end();
  assert.equal(job?.aborted,true);
});
