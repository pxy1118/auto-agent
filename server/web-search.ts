import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type { WebSearchResult } from '@deepseek-ai/dsh-web';
import type { WebSource } from '../shared/protocol.js';

export type SearchHit = WebSource & { excerpt: string; publishedAt?: string };

export const webSearch: ToolSchema = {
  name: 'web_search',
  description: '用 DeepSeek 的原生检索查询真实网页。用户要求查资料，或回答需要核实可能变化的公开信息（例如招聘岗位、活动安排、版本、天气或新闻）时主动使用。用户无需明确说“帮我查”。' +
    '查询只包含公开搜索所需的信息。天气用城市或区县及明确日期，省略住址、门牌和无关个人信息。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: { query: { type: 'string', minLength: 2, maxLength: 220 } },
  },
};

export const forbidsSearch = (text: string) => /(?:不要|不用|不许|别|无需|禁止|不需要|不能)(?:再|去|帮我)?(?:上网|联网|搜索|查网|搜网|在网上|网上查)/u.test(text);

export function needsSearch(text: string) {
  if (forbidsSearch(text)) return false;
  if (/(?:上网|联网|网上).{0,6}(?:查|搜|找)|(?:查|搜).{0,6}(?:网页|网上|全网)/u.test(text)) return true;
  return asksForecast(text);
}

export function asksForecast(text: string) {
  if (forbidsSearch(text) || /^(?:假如|如果|要是)/u.test(text) || text.includes('天气之子')) return false;
  const subject = /(?:天气|气温|降雨|下雨|下不下雨|下雪|要不要带伞|要带伞吗|会有雨|会不会下)/u;
  if (!subject.test(text)) return false;
  if (/(?:查|搜|帮我看|看一下|看看|预报一下).{0,18}(?:天气|气温|下雨|降雨|下雪)/u.test(text)) return true;
  if (!/(?:今天|今早|今晚|明天|后天|现在|这周|下周|最近|周末)/u.test(text)) return false;
  return /(?:天气|气温|下雨|下雪|降雨|带伞|有雨).{0,5}(?:吗|么|呢|如何|怎样|怎么样|多少|几度|[？?])|会不会下|下不下雨|要不要带伞|(?:天气|气温|天气预报)[。！!\s]*$/u.test(text);
}

export function asksForSource(text: string) {
  const request = text.trim();
  if (request.length > 56) return false;
  return /(?:哪里|哪儿|从哪|在哪|哪个网站).{0,5}(?:查|看|搜)(?:的|到的|来的)/u.test(request) ||
    /^(?:你|刚才|请|那|对了|帮我|能不能|可以|麻烦|把|给我|发一下|我想看|那个|这个)*\s*(?:的)?\s*(?:消息|天气|这个|刚才|数据|信息)?(?:的)?\s*(?:来源|出处|原文链接|参考链接)|(?:发|给)(?:给我|我)?(?:一下|看看|下)?(?:来源|出处|原文链接|参考链接)/u.test(request);
}

const dateInChina = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

export function searchDates(now = Date.now()) {
  return `北京时间今天 ${dateInChina.format(now)}，明天 ${dateInChina.format(now + 86_400_000)}，后天 ${dateInChina.format(now + 172_800_000)}。`;
}

export function searchHits(result: WebSearchResult): SearchHit[] {
  const hits = new Map<string, SearchHit>();
  for (const source of result.sources) {
    let url: URL;
    try { url = new URL(source.url); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || hits.has(url.href)) continue;
    const title = source.title?.replace(/\s+/gu, ' ').trim().slice(0, 150) || url.hostname;
    const excerpt = (source.summary || source.snippet || '').replace(/\s+/gu, ' ').trim().slice(0, 880);
    hits.set(url.href, { title, url: url.href, excerpt, publishedAt: source.publishedAt });
    if (hits.size === 6) break;
  }
  return [...hits.values()];
}

export function groundedReply(value: unknown, hits: readonly SearchHit[]) {
  if (typeof value !== 'object' || value === null) return;
  const { answer, sources } = value as Record<string, unknown>;
  if (typeof answer !== 'string' || !answer.trim() || answer.length > 600 || /https?:\/\//iu.test(answer) ||
      !Array.isArray(sources) || sources.length < 1 || sources.length > 4 ||
      !sources.every(id => Number.isSafeInteger(id) && id >= 1 && id <= hits.length)) return;
  return { text: answer.trim(), sources: [...new Set(sources as number[])].map(id => {
    const { title, url } = hits[id - 1];
    return { title, url };
  }) };
}
