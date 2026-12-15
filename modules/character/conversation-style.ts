// Keep only a small vocabulary of delivery preferences. Never paste profile text
// into the system prompt or treat it as permission to use a tool.
type Style = { length?: 'short' | 'long'; questions?: 'avoid' | 'allow' };

export function speakingStyle(content: string): Style | undefined {
  if (!/回答|回复|说话|聊天|反问|追问|跟我说|说得|说简短/u.test(content) ||
      /如果|除非|的时候|时[，,]|只在|这次|今天|这回|这轮|举例|台词|假如/u.test(content)) return;
  const length = /(?:别|不要|不用|不喜欢).{0,4}(?:简短|简洁|太短)|(?:回答|回复|说话|说得).{0,6}(?:详细|具体)(?:些|一点|点|一些|为主|[，。！]|$)/u.test(content)
    ? 'long' : /(?:简短|简洁|精简|短一点|简练|长话短说|别太长)/u.test(content) ? 'short' : undefined;
  const questions = /(?:别|不要|不用|不喜欢|少|避免).{0,7}(?:反问|追问|问问题|问我)/u.test(content)
    ? 'avoid' : /(?:可以|欢迎|尽管|多)(?:主动)?(?:反问|追问|问我)/u.test(content) ? 'allow' : undefined;
  if (length || questions) return { length, questions };
}

const listen = /(?:只想|想先|让我|就想)(?:跟你|和你)?(?:吐槽|倾诉|说完|发泄|抱怨)|(?:你先|只要|就|先)(?:听我说|听着|听就好)|(?:先别|别急着|不要|不用)(?:给我|帮我|给|提|出)?(?:建议|分析|想办法|出主意|解决|讲道理)/u;
const pivot = /换个?话题|不聊这个|说点别的|翻篇|先不说|说正事|你怎么看|该怎么办|怎么做|给点建议|(?:现在|可以|开始|请你?|帮我|给我|麻烦你|你来).{0,5}(?:分析|想办法|出主意|建议|做|查|写|算|改|看|读|搜|执行)|用\s*DSH|^\/|[？?]$/iu;

export function interactionGuide(preferences: Iterable<{ content: string }>, recent: readonly string[], current: string) {
  const style: Style = {};
  for (const { content } of preferences) {
    const choice = speakingStyle(content);
    style.length ??= choice?.length;
    style.questions ??= choice?.questions;
    if (style.length && style.questions) break;
  }
  let listening = false;
  for (const text of [...recent, current]) {
    if (listen.test(text)) listening = true;
    else if (pivot.test(text)) listening = false;
  }
  const hints = [];
  if (listening) hints.push('对方想先说完。简短回应这次具体的感受或细节，给他留话口，先不追问、不出主意，不猜别人的想法，也不用每轮重说“我在听”。');
  else if (!/详细|展开|细说|具体说|说细|简短|简洁|一句话|长文|字以内|字以上/u.test(current)) {
    if (style.length === 'short') hints.push('平时尽量简短，能一句讲清就一句。');
    if (style.length === 'long') hints.push('解释时平常可以讲得具体些。');
  }
  const avoidQuestions = (listening || style.questions === 'avoid') &&
    !/问我|采访我|提问|出题|问句|谜语|猜谜|角色扮演|写|翻译|原样|复述|改成|模仿|对话|台词/u.test(current);
  if (avoidQuestions) hints.push('闲聊只用陈述句回应，不以反问、选项或追问收尾。');
  return { avoidQuestions, hint: hints.length ? '优先满足这轮的明确要求。' + hints.join('') : '' };
}

