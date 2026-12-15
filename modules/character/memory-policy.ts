import type { Entry, Kind } from './memory.js';

type Command =
  | { op: 'address'; address: string }
  | { op: 'remember'; content: string }
  | { op: 'forget'; subject: string }
  | { op: 'correct'; subject: string; content: string };

const hypothetical = /^(?:如果|假如|假设|举个例子|台词是|比如|要是)|[？?]|(?:吗|么|是不是|对不对)[。！!]*$/u;
const fileTarget = /[\\/]|[.．][\w-]{1,12}(?:$|[^\w-])|文件|目录|路径|文件夹|草稿|脚本|代码|工作区|项目里|数据库|表格|文档|照片|视频|邮件|日志|终端|命令|插件|回收站|DSH/iu;
const actionName = /^(?:了|过|人|你|他|她|谁|一下|一声|起床|醒|起来|吃|喝|睡|去|来|看|做|写|帮|给|帮忙|开|打|关|把|去掉|修改|明天|今天|每天|等|记得|不要|别|再|回来|干|说|告诉|上班|下班|外卖|快递|出租车|[一两二三四五六七八九十\d]+[点份辆杯个次])|[了过]一|的时候|可以吗/u;
export const sensitive = (text: string) => /密码|口令|密钥|验证码|私钥|助记词|访问令牌|api[_ -]?key|bearer\s|(?:token|secret|password)\s*[:=]|sk-[\w-]{12,}/iu.test(text);
export const canonical = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[，。！？、,.!?「」《》“”\s]/gu, '');

// A retraction applies before either explicit parsing or automatic classification.
export function retractsMemory(text: string) {
  const statement = text.replace(/[\s，,。；;！!]/gu, '');
  return /(?:别|不要|不用|无需|不必|不再|暂不|先不)(?:再|帮我|给我)?(?:记(?:下来|下|住|录)?|保存|存入记忆|存档)(?:这句|这个|这条|这件事|刚才的)?(?:了|吧|啦|啊)*$/u.test(statement) ||
    /(?:记住|记一下|记下来|以后叫我|改成|忘掉|删除.*记忆).*(?:算了|撤回|取消|不记了|不改了|别改了|别删了|不删了)$/u.test(statement);
}

function explicitAddress(text: string) {
  const statement = text.replace(/[。！!]+$/u, '');
  const request = statement.match(/^(?:(?:从现在起|以后|今后|还是|你可以|你就|请你|请)(?:就)?)?(?:叫我|称呼我)\s*(.{1,24})$/u);
  const introduction = statement.match(/^(?:我的(?:名字|昵称|网名)(?:叫|是)|我叫)(.{1,24})$/u);
  const raw = request?.[1]?.replace(/(?<=.)[哦呀啦吧呗]$/u, '') ?? introduction?.[1];
  const address = raw?.replace(/^[「“"](.+)[」”"]$/u, '$1').trim();
  // “我叫小王去买菜” describes asking someone to do something.
  if (address && statement.startsWith('我叫') && !/^[「“"]/u.test(raw ?? '') &&
      (/\p{Script=Han}/u.test(address) && [...address].length > 4 ||
       /^.{1,4}(?:去|来|帮|把|给|替|别|不要|开会|过来|回来|出门|买|拿|送|做|写|看|打|说|等|吃|接|跑|带|走|处理|负责|准备).+/u.test(address) ||
       /(?:过来|回来|开会|帮忙|起床|了)$/u.test(address))) return;
  if (address && /^[\p{L}\p{N}][\p{L}\p{N}·_ -]*$/u.test(address) &&
      !/^(?:什么|啥|谁|随便|都行|都可以|你决定)/u.test(address) &&
      (!/\p{Script=Han}/u.test(address) || address.length <= 8 && !address.includes(' '))) return address;
}

export function classifyNote(text: string): Kind {
  if (candidateKind(text) === 'episode') return 'episode';
  if (/^(?:我们的约定|以后我们|咱们说好|以后你|今后你|我们约好)/u.test(text)) return 'agreement';
  if (/(?:偏好|习惯|喜欢|讨厌|偏爱|平时|不吃)/u.test(text)) return 'preference';
  if (/(?:项目|作品|短片|影片|动画|小说|论文|课题|程序|工具)/u.test(text)) return 'project';
  return 'fact';
}

// Parsing must never mutate the profile. Only a confirmed clause can become evidence.
export function parseMemory(raw: string): { command: Command; evidence: string; followup?: string } | undefined {
  const text = raw.trim();
  if (!text || text.length > 500 || retractsMemory(text)) return;
  const split = text.match(/^(.*?)(?:[，,。；;]\s*(?:然后|顺便|另外|接着|再)?\s*|然后|顺便|另外)((?:帮我|请你|麻烦你|请帮|用\s*DSH|给我|写一|查一|告诉我|你能|现在帮|再帮|能不能).+)$/iu);
  const evidence = (split?.[1] ?? text).trim();
  const followup = split?.[2]?.trim();
  const result = (command: Command) => ({ command, evidence, followup });
  if (hypothetical.test(evidence)) return;
  const address = explicitAddress(evidence);
  if (address && !actionName.test(address) && !fileTarget.test(address) && !sensitive(address) &&
      !/^(?:我叫|叫我).{9,}$/u.test(evidence) && !/(?:然后|顺便|帮我)/u.test(address)) {
    return result({ op: 'address', address });
  }
  const note = evidence.match(/^(?:请|帮我|请你|请帮我)?(?:记住|记一下|记下来)[，,：:\s]*(.+)$/u)?.[1]?.trim();
  if (note && canonical(note) && !/^(?:了|吗|没|什么|了吗|了没有|这件事|这个|它)[。！!]*$/u.test(note)) {
    return result({ op: 'remember', content: note });
  }

  // Generic deletion is never a memory operation. Require an explicit memory noun.
  const correction = evidence.match(/^(?:(?:请|帮我)?(?:把|将)(.+?(?:记忆|记录|偏好|约定|称呼|昵称|片名|短片名|项目名))|(?:更正|纠正)(?:一下)?[，,：:\s]*(.+?))(?:改成|改为|更正为)[，,：:\s]*(.+)$/u);
  if (correction && !fileTarget.test(correction[1] || correction[2])) {
    return result({ op: 'correct', subject: correction[1] || correction[2], content: correction[3].trim() });
  }
  const deletion = /(?:删掉|删除)/u.test(evidence);
  if (deletion && (!/记忆/u.test(evidence) || fileTarget.test(evidence))) return;
  const subject = evidence.match(/^(?:(?:请|你|麻烦|帮我|把|将)\s*)*(?:忘掉|忘记|删掉|删除|别再记|不要再记)[，,：:\s]*(.+)$/u)?.[1] ??
    evidence.match(/^(?:请|帮我)?(?:把|将)(.{1,100})(?:忘掉|忘记|删掉|删除)[吧。！!]*$/u)?.[1];
  if (subject && !/(?:然后|顺便|帮我|不要忘|别忘)/u.test(subject)) return result({ op: 'forget', subject });
}

export function resolveTarget(subject: string, entries: Entry[]) {
  const query = canonical(subject).replace(/^(?:(?:有关|关于|我的|我|之前|那条|这条|那个|记住的|记忆里的|喜欢喝|喜欢|平时))+/u, '')
    .replace(/(?:的那条记忆|的记忆|那条记忆|记忆|吧|这件事)+$/u, '').replace(/^(短片|项目)名$/u, '$1');
  if (!query || (/^\p{Script=Han}$/u.test(query))) return;
  // No approximate deletion by overlapping characters, even for a single hit.
  const hits = entries.filter(item => [item.label, item.content].some(value => canonical(value).includes(query)));
  if (hits.length === 1) return hits[0];
}

export function candidateKind(text: string) {
  if (text.length > 500 || hypothetical.test(text) || sensitive(text) || retractsMemory(text) ||
      /(?:别记|不要记|别保存|不要保存|不用记|比如|假设|如果|帮我|请你|上网查|原话是|台词)/u.test(text)) return;
  if (/^(?:我(?:平时|通常|一般|一直|最喜欢|更喜欢|喜欢|习惯|的生日|不喜欢|讨厌|偏爱|希望你)|(?:以后|今后|从今往后)(?:我们|你|讨论|回答|说话|写))/u.test(text)) return 'preference';
  if (/^(?:我们?(?:的|正在做的|最近做的)(?:项目|课题|短片|小说|论文|宠物|猫|狗|专业|研究方向)|我在做一个|我家(?:的猫|的狗)|我们说好|我们约好)/u.test(text) &&
      !/什么|怎么|哪[个里]|谁|有没有|能不能|是不是|记不记得/u.test(text)) return 'fact';
  if (/^(?:今天|刚才|昨天|这次)?(?:我|我们|咱们).{0,72}(?:终于|第一次|一起完成|一起做完|成功上线|通过了答辩|拿到了|做出了|发布了|上线了|完成了)/u.test(text) &&
      !/(?:准备|计划|打算|希望|争取|差点|还没|并没|没能|能不能|明天|下周)/u.test(text) &&
      /(?:完成|跑通|做完|通过|上线|发布|获奖|毕业|拿到|做出|解决|实现|修好|成功)/u.test(text)) return 'episode';
}
