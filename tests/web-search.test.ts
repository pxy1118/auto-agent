import assert from 'node:assert/strict';
import test from 'node:test';
import { asksForSource, groundedReply, needsSearch, searchDates, searchHits } from '../server/web-search.js';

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
