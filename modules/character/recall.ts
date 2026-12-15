import type { Draft } from './memory.js';

const generic = /(?:你还记得|还记不记得|记不记得|还记得|记得|记住|是什么|叫什么|哪一个|怎么样|说过的|告诉过你|我之前|我平时|以前|上次|之前|那个|这个|咱们|我们|我的|你的|现在|今天|昨天|明天|最近|帮我|关于|一下|什么|怎么|可以|一般|通常|喜欢|一直|终于|还是|有没有|到了|一个|那条|那次|事情|时候|你说|我说|想要|能不能)/gu;
const categories = [
  /(?:喝|饮品|饮料|奶茶|咖啡|红茶|绿茶|白茶|普洱|乌龙茶)/u,
  /(?:爱吃|喜欢吃|不吃|吃什么|口味|饮食|忌口|食物|辣椒|香菜|甜食)/u,
  /(?:称呼|名字|昵称)/u,
  /(?:语气|口吻|回复方式|说话方式|说话风格|回答风格)/u,
  /(?:短片|影片|电影作品)/u,
  /(?:生日|出生日期)/u,
];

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
  categories.forEach((pattern, i) => {
    if (pattern.test(row.content + ' ' + row.label)) weights.set('@category' + i, 3);
  });
  weights.set('@' + row.kind, 1);
  return weights;
}

export const followsTopic = (user: string) =>
  /^(?:那它|它|那件事|那这次|那上次|上次那个|刚才那个|接着说|继续说|后来呢|然后呢|那现在呢|这次呢|还有呢|那你还记得|那后来|后来怎么样|进展呢|再后来)/u.test(user);

// Expand only a request for progress, through a name actually stated by the user.
export const asksProgress = (user: string) =>
  /后来|进展|进度|怎么样了|发生了什么|(?:忙|做|弄|聊|进行)到哪|做过什么|经历|然后呢|接着说/u.test(user);

export function projectName(content: string) {
  return content.match(/(?:短片|影片|动画|项目|作品|小说|课题|论文|工具|程序)(?:的名字是|的名称是|名叫|叫做|叫|名字是|名称是)[《「“"]?([\p{L}\d_-]{2,32})[》」”"]?[。.!！]*$/u)?.[1];
}

// An unambiguous progress question can be answered from the user's own
// completed-action clauses without inventing emotions or a shared role.
export function projectRecap(user: string, rows: readonly Draft[]) {
  const topic = user.match(/^(?:你还记得|还记得|你记得)?(?:我(?:的|那个))?[《「“"]?([\p{L}\d_-]{2,32}?)[》」”"]?(?:后来)?(?:怎么样了|做到哪了|进展如何|有什么进展)(?:呢|吗|了)?[？?。]*$/u)?.[1];
  const projects = rows.filter(row => row.kind === 'project');
  if (!topic || projects.length !== 1) return;
  const name = projectName(projects[0].content);
  if (!name || (name !== topic && !projects[0].content.includes(topic + '叫'))) return;
  const events = rows.filter(row => row.kind === 'episode');
  if (!events.length) return;
  const clauses = [];
  for (const event of events) {
    const clause = event.content.replace(/^(?:今天|昨天|刚才|这次)?(?:我们|我|咱们)(?:终于)?把/u, '')
      .replace(/[。！!]+$/u, '');
    if (!clause.startsWith(name) || !/^[\p{L}\d_-]{2,48}(?:做完|完成|跑通|发布|上线|修好|实现|解决|通过)了$/u.test(clause)) return;
    clauses.push(clause);
  }
  return '我记得你说过，' + clauses.join('，后来') + '。';
}

export function queryTerms(user: string, previous: string) {
  const query = followsTopic(user) ? user + ' ' + previous : user;
  const tokens = terms(query);
  categories.forEach((pattern, i) => {
    if (pattern.test(query)) tokens.add('@category' + i);
  });
  if (/(?:我喜欢什么|我有什么偏好|我有什么爱好|我的喜好)/u.test(query)) tokens.add('@preference');
  if (/(?:一起经历|共同经历|我们上次做|我们之前做|最近一起做|一起做过什么)/u.test(query) ||
      /^(?:还记得|你还记得|那|我|我们|咱们|一起|上次|最近|之前|前阵子|前几天|以前|都)*(?:忙|做|弄|聊|进行)(?:到哪|过什么|了什么)/u.test(user)) tokens.add('@episode');
  if (/(?:我们的约定|说好了什么|说好什么)/u.test(query)) tokens.add('@agreement');
  if (/(?:什么项目|哪些项目|做过什么)/u.test(query)) tokens.add('@project');
  return [...tokens].slice(0, 160);
}
