import assert from 'node:assert/strict';
import test from 'node:test';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { DshModel } from '../server/dsh.js';
import { groundedReply, searchDates, searchHits } from '../server/web-search.js';

test('首问和简短回应都交给模型选择，只有模型实际调用才联网', async () => {
  const first = 'deepseek有没有校招啊？';
  const offer = { turnId: 1, user: first, assistant: ['要我帮你查查今年开了哪些岗位吗？'] };
  for (const user of [first, '好啊', '那又如何']) for (const call of [true, false]) {
    const model = new DshModel();
    const queries: string[] = [];
    const plans: GenerateOptions[] = [];
    const query = 'DeepSeek 校园招聘 官网';
    Object.assign(model, { runtime: { ctx: {
      llm: { async *stream(options: GenerateOptions) {
        if (options.tools) {
          plans.push(options);
          if (call && plans.length===1) {
            yield { type:'tool-call-delta', index:0, id:'1', name:'web_search', argumentsDelta:JSON.stringify({ query }) };
            yield { type:'finish', reason:{ kind:'tool-calls' } };
            return;
          }
        }
        const text = queries.length ? '{"answer":"有研发岗。","sources":[1]}' : '直接回答。';
        yield { type:'text-delta', index:0, text };
        yield { type:'finish', reason:{ kind:'stop' } };
      } },
      web: { async search(input: {query: string}) {
        queries.push(input.query);
        return { sources: [{ title:'校园招聘', url:'https://example.com/jobs', snippet:'研发岗' }] };
      } },
    } } });
    const updates = [];
    for await (const update of model.reply({
      context: { system:'', history:user === '好啊' ? [offer] : [], speechMemories:[] },
      user, source:'text', voiceOutput:false, signal:new AbortController().signal,
    }, 'auto')) updates.push(update);
    const searched = call;
    assert.equal(plans.length, searched ? 2 : 1);
    if (searched) assert.deepEqual(plans[1].tools?.map(t => t.name), ['web_search']);
    if (user === '好啊') assert.match(JSON.stringify(plans[0].messages), /今年开了哪些岗位/);
    assert.deepEqual(queries, searched ? [query] : []);
    assert.equal(updates.some(e => e.type === 'reply.sources'), searched);
    assert.deepEqual(updates.filter(e => e.type === 'text').map(e => e.text), [searched ? '有研发岗。' : '直接回答。']);
  }
});

const draft = '你是想找实习的话，我按多模态、实时交互 Agent 这块来想——不过我得先查查，别瞎报名字。我看看现在手头能不能上网检索。（稍等，我实际去查一下）';

function researchTurn(decisions: string[], speech: string[], options: { cancelAt?: number; priorSearch?: boolean } = {}) {
  const model = new DshModel();
  const plans: GenerateOptions[] = [];
  const queries: string[] = [];
  const controller = new AbortController();
  Object.assign(model, { runtime: { ctx: {
    llm: { async *stream(options: GenerateOptions) {
      if (options.tools) {
        plans.push(options);
        const decision = decisions.shift() ?? 'DONE';
        if (decision === 'DIRECT' || decision === 'DONE') {
          yield {type:'text-delta',index:0,text:queries.length?'{"answer":"还有乙公司。","sources":[1]}':'直接回答。'};
        } else {
          yield { type:'tool-call-delta', index:0, id:'1', name:'web_search', argumentsDelta:JSON.stringify({ query:decision }) };
          yield { type:'finish', reason:{ kind:'tool-calls' } };
          return;
        }
      } else {
        for (const text of queries.length ? ['{"answer":"还有乙公司。","sources":[1]}'] : speech)
          yield { type:'text-delta', index:0, text };
      }
      yield { type:'finish', reason:{ kind:'stop' } };
    } },
    web: { async search({query}: {query:string}) {
      queries.push(query);
      if (queries.length === options.cancelAt) controller.abort();
      if (query === '首次失败') throw Error('offline');
      return { sources: [{ title:query, url:'https://example.com/' + queries.length, snippet:'乙公司多模态实习' }] };
    } },
  } } });
  const run = async () => {
    const updates = [];
    for await (const event of model.reply({
      context:{ system:'', history:[{ turnId:1, user:'我想找多模态、实时交互 Agent 的实习', assistant:['可以看看甲公司。'],
        sources: options.priorSearch ? [{title:'甲公司', url:'https://example.com/a'}] : undefined }] },
      user:'还有什么公司呢？', source:'text', signal:controller.signal,
    }, 'auto')) updates.push(event);
    return updates;
  };
  return { run, plans, queries };
}

test('允许补查并核验实际来源，限制重复、取消和总请求数',async()=>{
  const run=researchTurn(['首次失败','新资料','DONE'],[]);
  const result=await run.run();
  assert.deepEqual(run.queries,['首次失败','新资料']);
  assert.ok(result.some(r=>r.type==='reply.sources'));
  assert.deepEqual(run.plans[1].tools?.map(t=>t.name),['web_search']);
  const repeat=researchTurn(['资料一','资料一'],[]);
  await repeat.run();assert.deepEqual(repeat.queries,['资料一']);
  const stop=researchTurn(['资料甲','资料乙'],[],{cancelAt:1});
  await assert.rejects(stop.run());assert.deepEqual(stop.queries,['资料甲']);
  const many=researchTurn(['资料一','资料二','资料三','资料四','资料五'],[]);
  await many.run();assert.equal(many.queries.length,4);
});

test('来源链接只能由实际检索结果和可验证编号生成', () => {
  const rights = { url: 'https://example.com/forecast', title: '日期明确的预报', snippet: '12日小雨' };
  const hits = searchHits({ sources: [rights, rights, { url: 'javascript:alert(1)' }], truncated: false });
  assert.equal(hits.length, 1);
  assert.equal(groundedReply({ answer: '明天有小雨。', sources: [2] }, hits), undefined);
  assert.equal(groundedReply({ answer: '我在 https://example.net 查的。', sources: [1] }, hits), undefined);
  assert.deepEqual(groundedReply({ answer: '明天有小雨。', sources: [1] }, hits), {
    text: '明天有小雨。', sources: [{ title: rights.title, url: rights.url }],
  });
});
