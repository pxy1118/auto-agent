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

test('合成失败后展示文字，未播句子可重播，模型区分已播放与文字回退', async t => {
  let requests = 0;
  const h = setup(t,{
    async *reply(req){
      requests++;
      if(requests>1){
        const {previous}=req.playback!() as {previous:{heard:string;text:string}};
        yield {type:'text',text:requests===2?previous.heard:previous.text};
        return;
      }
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
  assert.equal(requests,3);
});

test('识别故障保留后台任务，用户显式结束仍可取消',async t=>{
  let job:AbortSignal|undefined;
  const h=setup(t,{async *reply(req){
    if(job){ yield {type:'text',text:req.dsh!.tasks!.snapshot()[0].tool!};return; }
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
