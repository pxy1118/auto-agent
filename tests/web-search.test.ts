import assert from 'node:assert/strict';
import test from 'node:test';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { DshModel } from '../server/dsh.js';
import { asksForSource, groundedReply, needsSearch, searchDates, searchHits } from '../server/web-search.js';

test('首问和简短回应都交给模型选择，只有模型实际调用才联网', async () => {
  const first = 'deepseek有没有校招啊？';
  const offer = { turnId: 1, user: first, assistant: ['要我帮你查查今年开了哪些岗位吗？'] };
  for (const user of [first, '好啊', '不要联网查校招']) for (const call of [true, false]) {
    const model = new DshModel();
    const queries: string[] = [];
    const plans: GenerateOptions[] = [];
    const query = 'DeepSeek 校园招聘 官网';
    Object.assign(model, { runtime: { ctx: {
      llm: { async *stream(options: GenerateOptions) {
        if (options.tools) {
          plans.push(options);
          if (call) {
            yield { type:'tool-call-delta', index:0, id:'1', name:'web_search', argumentsDelta:JSON.stringify({ query }) };
            yield { type:'finish', reason:{ kind:'tool-calls' } };
            return;
          }
        }
        const text = options.tools ? 'DIRECT' : queries.length ? '{"answer":"有研发岗。","sources":[1]}' : '直接回答。';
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
    const searched = call && user !== '不要联网查校招';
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
          yield { type:'text-delta', index:0, text:decision };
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

test('口播没有工具，思考流在同轮承接资料不足信号或口头承诺，搜索失败后换词补查', async () => {
  for (const speech of [['NEED_', 'EVIDENCE'], [draft.slice(0, 20), draft.slice(20)]]) {
    const { run, plans, queries } = researchTurn(['DIRECT', '首次失败', '乙公司 实习', 'DONE'], speech);
    const updates = await run();
    assert.deepEqual(queries, ['首次失败', '乙公司 实习']);
    assert.equal(plans.length, 4);
    for (const step of plans.slice(1)) {
      assert.deepEqual(step.tools?.map(t => t.name), ['web_search']);
      assert.match(JSON.stringify(step.messages), /多模态/);
      assert.doesNotMatch(JSON.stringify(step.messages), /别瞎报名字/);
    }
    assert.match(JSON.stringify(plans[2].messages), /失败/);
    assert.match(JSON.stringify(plans[3].messages), /乙公司多模态实习/);
    assert.equal(updates.find(e => e.type === 'reply.sources')?.sources[0].url, 'https://example.com/2');
    assert.deepEqual(updates.at(-1), { type:'text', text:'还有乙公司。' });
    assert.doesNotMatch(JSON.stringify(updates), /NEED_|EVIDENCE/);
  }
});

test('重复查询保留已有结果，取消后不复查，不让口播代替思考流决定联网', async () => {
  const duplicate = researchTurn(['实习', ' 实习 '], [draft]);
  const updates = await duplicate.run();
  assert.deepEqual(duplicate.queries, ['实习']);
  assert.deepEqual(updates.filter(e => e.type === 'text').map(e => e.text), ['还有乙公司。']);
  for (const cancelAt of [1, 2]) {
    const stopped = researchTurn(['实习', '下一步', '不应执行'], [draft], { cancelAt });
    await assert.rejects(stopped.run(), { name:'AbortError' });
    assert.equal(stopped.plans.length, cancelAt);
    assert.equal(stopped.queries.length, cancelAt);
  }
  const declined = researchTurn(['DIRECT', 'DIRECT'], [draft]);
  const result = await declined.run();
  assert.deepEqual(declined.queries, []);
  assert.match(JSON.stringify(result.at(-1)), /没能启动查询/);
});

test('有来源的上轮追问先复核，按证据提前收尾，持续缺资料也有上限', async () => {
  const follow = researchTurn(['DIRECT', '乙公司', 'DONE', '不应执行'], ['未核实草稿。'], { priorSearch:true });
  const events = await follow.run();
  assert.deepEqual(follow.queries, ['乙公司']);
  assert.doesNotMatch(JSON.stringify(events), /未核实草稿/);
  const limited = researchTurn(['初查', '补查一', '补查二', '补查三', '不应执行'], ['未核实草稿。']);
  const result = await limited.run();
  assert.deepEqual(limited.queries, ['初查', '补查一', '补查二', '补查三']);
  assert.equal(result.filter(e => e.type === 'analysis.ready').length, 1);
  assert.equal(result.find(e => e.type === 'reply.sources')?.sources[0].url, 'https://example.com/4');
});

test('实时天气和追问来源可以识别，聊天和天气常识保持通用对话', () => {
  assert.ok(needsSearch('杭州拱墅区明天的天气怎么样？'));
  assert.ok(needsSearch('请上网搜一下 Node.js 的发布记录。'));
  assert.equal(needsSearch('今天下班吃了碗面。'), false);
  assert.equal(needsSearch('什么是天气预报？'), false);
  assert.equal(needsSearch('如果明天下雨，我该怎么安排？'), false);
  assert.ok(asksForSource('你哪里看的天气啊？把来源发给我。'));
  assert.equal(asksForSource('你今天在哪里看电影？'), false);
  assert.match(searchDates(Date.parse('2026-12-11T17:00:00Z')), /今天 2026-12-12，明天 2026-12-13/u);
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
