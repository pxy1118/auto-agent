import test from 'node:test';
import assert from 'node:assert/strict';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { defaultAppearance, readLookState, type AvatarLook } from '../shared/appearance.js';
import { appearanceFrom } from '../modules/live2d/director.js';
import { Conversation } from '../server/conversation.js';
import { conversationContext } from '../server/dialogue-policy.js';
import { DshModel, type SpeechRequest } from '../server/dsh.js';
import type { TimedEvent } from '../shared/protocol.js';

const initial: AvatarLook = { ...defaultAppearance, framing:'portrait' };
async function collect<T>(stream: AsyncIterable<T>) {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
}
const request = (user:string): SpeechRequest => ({
  user, context:{ system:'', history:[] }, signal:new AbortController().signal, source:'text', voiceOutput:false,
});

// Exercise the real planner, tool dispatcher, and reply selection with a scripted provider.
function scripted(calls: [string,unknown][]) {
  const model = new DshModel();
  const prompts: GenerateOptions[] = [];
  const native: string[] = [];
  Object.assign(model, {
    runtime:{ctx:{llm:{async *stream(options:GenerateOptions) {
      prompts.push(options);
      if (prompts.length===1 && calls.length) {
        for (const [index,[name,args]] of calls.entries())
          yield { type:'tool-call-delta', index, id:String(index), name, argumentsDelta:JSON.stringify(args) };
        yield {type:'finish',reason:{kind:'tool-calls'}};
      } else {
        yield {type:'text-delta', index:0, text:'回答。'};
        yield {type:'finish',reason:{kind:'stop'}};
      }
    }}}},
    agent:{async run(input:string) {
      native.push(input);
      return {text:'工作完成。',complete:true,usedTools:true,tools:[{name:'read',status:'ok'}],sources:[]};
    }},
  });
  return {model, prompts, native};
}

test('外观只接受模型支持的字段，换裙和鞋子自动展示全身，尊重指定的半身镜头', () => {
  assert.deepEqual(appearanceFrom({skirt:'long'}),{skirt:'long',framing:'full'});
  assert.deepEqual(appearanceFrom({shoes:false}),{shoes:false,framing:'full'});
  assert.deepEqual(appearanceFrom({skirt:'short',framing:'portrait'}),{skirt:'short',framing:'portrait'});
  assert.deepEqual(appearanceFrom({glasses:'black',tail:false}),{glasses:'black',tail:false});
  for (const value of [{},null,[],{skirt:'blue'},{tail:'false'},{Clothes1:1},{framing:'wide'},{body:'preset1',color:'red'}])
    assert.throws(()=>appearanceFrom(value));
  assert.throws(()=>readLookState({skirt:'long'}));
  assert.throws(()=>readLookState({...initial,tail:'no'}));
});

test('能力咨询和未选定的装扮仅说明，自动与原生均不触发工具', async () => {
  for (const mode of ['auto','native'] as const) {
    const {model,prompts,native} = scripted([['dsh_agent',{}]]);
    for (const text of ['可以换身装扮','你能用 DSH 做什么？能直接看本地文件吗？','能读文件吗？','你可以用DSH运行命令吗？']) {
      await collect(model.reply(request(text),mode));
      assert.ok(prompts.at(-1)?.tools?.some(t=>t.name==='dsh_agent'));
    }
    assert.ok(prompts.length>=4);
    assert.equal(native.length,0);
  }
});

test('页面未加载或回执失败时不报告换装成功', async () => {
  const {model,prompts} = scripted([['live2d_appearance',{skirt:'long'}]]);
  let applied = 0;
  const input = request('你现在可以换个红色的裙子吗？');
  input.avatar = {state:initial,apply:async () => { applied++; throw Error('页面没有确认。'); }};
  input.user = '换成长裙';
  input.avatar.state = null;
  await collect(model.reply(input,'auto'));
  assert.equal(applied,0);
  prompts.length=0;
  input.avatar.state = initial;
  await collect(model.reply(input,'auto'));
  assert.equal(applied,1);
  assert.match(JSON.stringify(prompts.at(-1)?.messages),/页面没有确认/);
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)?.messages),/confirmed.*long/);
});

test('换装通过当前话轮的浏览器回执确认，过期回执和不合法状态不起作用', async t => {
  const {model,prompts} = scripted([['live2d_appearance',{skirt:'long'}]]);
  const events:TimedEvent[]=[];
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  const c = new Conversation(1,'auto',model,undefined,conversationContext,{
    publish(e) {
      events.push(e);
      if (e.type==='avatar.appearance') {
        c.avatarState(initial,e.turnId,e.generation-1);
        c.avatarState({skirt:'short'},e.turnId,e.generation);
        c.avatarState({...initial,...e.patch},e.turnId,e.generation);
      }
      if (e.type==='turn.done' || e.type==='error') resolve();
    },
  },()=>{},()=>{});
  t.after(()=>c.end());
  c.start();
  c.avatarState(initial);
  c.submit('长裙子');
  await promise;
  assert.deepEqual(events.find(e=>e.type==='avatar.appearance')?.patch,{skirt:'long',framing:'full'});
  assert.match(JSON.stringify(prompts.at(-1)?.messages),/confirmed.*long/);
});

test('自动及原生均能在同一轮传递换装回执、动作和文件任务', async () => {
  for (const mode of ['auto','native'] as const) {
    const {model,native} = scripted([['dsh_agent',{goal:'读项目说明',write:true,network:false}],['live2d_appearance',{glasses:'black'}],['live2d_direct',{action_id:'nod'}]]);
    const input = request('戴上黑框眼镜，点个头，帮我读一下项目说明');
    input.avatar={state:initial,apply:async patch=>({...initial,...patch})};
    input.voiceOutput=true;
    const replies=await collect(model.reply(input,mode));
    assert.ok(replies.some(r=>r.type==='avatar.direct' && r.direction.action_id==='nod'));
    assert.equal(native.length,1);
    assert.match(native[0],/读项目说明/);
    assert.doesNotMatch(native[0],/black|nod/);
  }
});
