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
