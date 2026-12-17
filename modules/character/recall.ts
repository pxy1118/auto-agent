import type { Draft } from './memory.js';

const generic =
  /(?:你还记得|还记不记得|记不记得|还记得|记得|记住|是什么|叫什么|哪一个|怎么样|说过的|告诉过你|我之前|我平时|以前|上次|之前|那个|这个|咱们|我们|我的|你的|现在|今天|昨天|明天|最近|帮我|关于|一下|什么|怎么|可以|一般|通常|喜欢|一直|终于|还是|有没有|到了|一个|那条|那次|事情|时候|你说|我说|想要|能不能)/gu;

function terms(text: string) {
  const set = new Set<string>();
  const normalized = text.normalize('NFKC').toLowerCase().replace(generic, ' ');
  for (const [word] of normalized.matchAll(/[\p{Script=Han}]+|[a-z0-9][a-z0-9+#_-]*/gu)) {
    if (/^[a-z0-9]/u.test(word)) set.add(word);
    else for (let i = 1; i < word.length; i++) set.add(word.slice(i - 1, i + 1));
  }
  return set;
}

export function indexTerms(row: Draft) {
  const weights = new Map<string, number>();
  for (const term of terms(row.content)) weights.set(term, 2);
  for (const term of terms(row.label)) weights.set(term, 4);

  weights.set('@' + row.kind, 1);
  return weights;
}

// Content search has no opinion about intent. A model may explicitly query
// a prior subject or retrieve the original records by category.
export function queryTerms(user: string, previous = '') {
  return [...terms(user || previous)].slice(0, 160);
}
