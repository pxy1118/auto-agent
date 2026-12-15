import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {readScore, type SemanticInput} from '../shared/semantic-acting.js';
import type {ConversationEvent} from '../shared/protocol.js';
import {ActingTurn} from '../modules/live2d/performance.js';
import {ActingWorker} from '../modules/live2d/worker.js';

test('语义锚点按原句顺序解析，拒绝重复定位、伪造台词、未知指令和参数注入',()=>{
  const text='🌟嗯，嗯，我想想。';
  const beats=readScore([['嗯','犹豫'],['嗯','关注'],['想想','思考']],text);
  assert.deepEqual(beats.map(b=>b.at),[1/9,3/9,6/9]);
  for(const value of [null,[],{},[['嗯','转述',1]],[['我','平静'],['我','坚定']],
    [['想想','思考'],['嗯','关注']],[['嗯','__proto__']],[['不行','劝阻']],[['，','开心']],
    [['嗯',{Param42:1}]],Array(5).fill(['嗯','关注'])])assert.throws(()=>readScore(value,text));
});

const key={turnId:1,generation:1};
function deferred(){
  let resolve!:(value:unknown)=>void;
  const promise=new Promise<unknown>(done=>{resolve=done});
  return {promise,resolve};
}
const id=(sentenceId:number)=>({...key,sentenceId});
const line='我想想，说不定有好办法。';
const worker = new ActingWorker('http://127.0.0.1','test');
worker.request=async <T>(_route:string,body:object)=>{
  const {clauses}=body as {clauses:{clause:number;text:string}[]};
  return {clauses:[{...clauses[0],start_fraction:0,feature_id:'b'.repeat(32)}],affect_timeline:{}} as T;
};

test('语义请求独立于首音准备，跳过短应答，每轮最多两次，保留上句',async()=>{
  const events:ConversationEvent[]=[],inputs:SemanticInput[]=[];
  const pending=deferred();
  const acting=new ActingTurn(worker,key,'有点难办',[],new AbortController().signal,e=>events.push(e),
    async input=>{inputs.push(input);return pending.promise});
  for(const [i,text] of ['嗯。',line,line,line].entries())await acting.prepare(id(i+1),text).ready;
  assert.equal(inputs.length,2);
  assert.equal(inputs[0].previous,'嗯。');
  assert.equal(inputs[1].previous,line);
  assert.deepEqual(events.map(e=>e.type==='avatar.track' && !!e.expectScore),[false,true,true,false]);
  pending.resolve([['我','思考'],['好办法','主意']]);
  await flush();
  assert.equal(events.filter(e=>e.type==='avatar.score'&&e.beats?.length===2).length,2);
});

test('插话、句末和显式指令取消在途编排，迟到的响应不再发送',async()=>{
  for(const stop of ['turn','line','director']){
    const events:ConversationEvent[]=[];
    const pending=deferred(),turn=new AbortController();
    let request:AbortSignal|undefined;
    const acting=new ActingTurn(worker,key,'怎么办',[],turn.signal,e=>events.push(e),
      async (_,signal)=>{request=signal;return pending.promise});
    await acting.prepare(id(1),line).ready;
    if(stop==='turn')turn.abort();
    else if(stop==='line')acting.finish(1);
    else acting.stopPlanning();
    assert.ok(request?.aborted);
    pending.resolve([['想想','思考']]);await flush();
    assert.deepEqual(events.map(e=>e.type),['avatar.track']);
  }
});

test('接口报错或锚点错误时只发回退信号，不泄漏错误和模型原始内容',async()=>{
  for(const bad of ['invalid','unavailable']){
    const events:ConversationEvent[]=[];
    const acting=new ActingTurn(worker,key,'怎么办',[],new AbortController().signal,e=>events.push(e),
      async ()=>{if(bad==='invalid')return [['虚构','思考']];throw Error('private')});
    await acting.prepare(id(1),line).ready;
    await flush();
    assert.deepEqual(events.find(e=>e.type==='avatar.score'),{...id(1),type:'avatar.score',fallback:bad});
  }
});
