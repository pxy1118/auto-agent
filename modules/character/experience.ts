import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { canonical, sensitive, candidateKind } from './memory-policy.js';
import { followsTopic, queryTerms } from './recall.js';

const minute = 60_000,
  hour = 60 * minute,
  day = 24 * hour;
const timeZone = 'Asia/Shanghai';
const date = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' });
const format = (at: number) => date.format(at);

export type EventSource = 'voice' | 'text' | 'screen' | 'camera' | 'tool' | 'initiative';
export type Observation = {
  source: Exclude<EventSource, 'voice' | 'text'>;
  id: string;
  scope: string;
  at: number;
  expires: number;
  description: string;
  status: 'observed' | 'inferred' | 'delivered';
};
export type Phase = 'open' | 'closed' | 'noted';
export type Delivery = 'pending' | 'interrupted' | 'complete';
export type Episode = {
  id: number;
  topic: string;
  session: string;
  source: 'voice' | 'text';
  at: number;
  seen: number;
  detailUntil: number;
  expires: number;
  halfLife: number;
  reinforced: number;
  mentions: number;
  phase: Phase;
  delivery: Delivery;
  user: string;
  assistant: string;
  gist: string;
  version: number;
};
export type Recollection = {
  now: string;
  lastInteraction: string;
  gap: string;
  ambiguous: boolean;
  events: Array<{
    at: string;
    source: Episode['source'];
    topic: number;
    state: Phase;
    user?: string;
    gist?: string;
    assistant?: string;
    eventId?: number;
    impression?: string;
    summary?: string;
    delivery: Delivery;
    significance: 'shared' | 'milestone' | 'everyday';
  }>;
};
export interface MemoryReader {
  recall(query: string, now: number, exclude?: ReadonlySet<number>): Recollection | undefined;
  observations(now: number): readonly Observation[];
}

// Explicitly scoped observations and a read-only view for future consumers.
// Readers cannot confirm user requests or promote hypotheses to profile facts.
export interface ObservationSink {
  observe(item: Observation, now: number): void;
  release(scope?: string): void;
}

export function privateContent(text: string) {
  return (
    sensitive(text) ||
    /身份证|银行卡|手机号|电话号码|病历|诊断|处方|住址|家庭地址|联系方式|工资|薪资|隐私|秘密|私事|[\w.-]+@[\w.-]+\.|\d{7,}|[零一二三四五六七八九〇]{8,}|https?:\/\/|[a-z]:[\\/]|(?:别|不要|不用|不许|不必)(?:再|帮我)?(?:记|记录|保存|存档)/iu.test(
      text,
    )
  );
}
export const recallOnly = (text: string) =>
  /^(?:你)?(?:还记得|记不记得|记得吗|上次聊到|我们聊到|你刚才说|再说一遍|重复上一句|继续说|接着说|刚才说到|说到哪|我们上次|上次我们|我们多久|隔了多久|我离开多久)/u.test(
    text,
  ) || /(?:上次|之前|刚才|刚刚|昨天).{0,16}(?:说过什么|聊了什么|说的什么|说到哪|聊到哪|说了什么|说过啥)/u.test(text);
const skip = (s: string) =>
  !s ||
  privateContent(s) ||
  recallOnly(s) ||
  /^(?:你好|在吗|好|好的|好吧|谢谢|嗯+|哈哈+|早上好|晚安|再见|接着讲|继续|大肥鱼|我回来啦|我回来了|换个话题|重新开始)$/u.test(
    canonical(s),
  ) ||
  /^(?:\/|帮我|请你|请帮|用DSH)|(?:DSH|执行命令|调用工具|操作电脑|读取文件|删除文件|删掉|忘掉|忘记|改成|更正|记住|请记下|不要保存|如果我说|假设|举个例子|台词是)/iu.test(
    s,
  );

function phase(s: string): Phase {
  // A follow-up question about the choice does not revoke the preceding decision.
  const decision = s.split(/(?:[，,。！!；;]\s*)?(?:你还记得|你记得|你知道|你猜|还记得|猜猜)/u, 1)[0];
  if (
    /(?:我|就|还是|最后|决定|我决定)选(?:择|了)?(?:第[一二三四五六七八九十\d]+|前者|后者|这[版个]|那[版个])|两[版个]都(?:不用|不要|不选)|(?:已经|终于)(?:搞定|解决|跑通|做完|完成|修好|通过)了/u.test(
      decision,
    ) &&
    !/(?:要是|假如|如果|是不是|我该|应该|你觉得|要不要|哪[个版]|没选|第几|还没|不确定|改主意|[？?])/u.test(decision)
  )
    return 'closed';
  if (/(?:还没|没有|并未|没能|没法|没)(?:搞定|完成|选|解决|通过|做完|跑通|修好|成功)|(?:不|没)确定/u.test(s))
    return 'open';
  if (
    /还没|没能|没弄好|没搞定|没成功|没做完|没选好|没跑通|失败|卡住|不行|怎么办|纠结|拿不准|待会|一会儿|等下|回来再|稍后|准备|打算|计划|明天要|正在|还在|比较|第几|如果|要是|假如|[？?]$/u.test(
      s,
    )
  )
    return 'open';
  if (
    /都不用|都不要|不做了|不选了|算了|取消了|不用了|选定|决定了|就选|搞定|解决了|完成了|成功了|做完了|通过了|跑通了|修好了|发布了|第[一二三四五\d]+个$/u.test(
      canonical(s),
    )
  )
    return 'closed';
  return 'noted';
}
function lifetime(text: string, state: Phase) {
  if (
    candidateKind(text) === 'episode' ||
    /第一次|印象深刻|特别重要|很重要|最重要|难忘|终于|获奖|毕业|特别开心|特别难过/u.test(text)
  )
    return 30 * day;
  if (/倒杯水|喝口水|去洗澡|去吃饭|点了外卖|去睡觉/u.test(text)) return 2 * hour;
  if (/论文|项目|实验|课题|作品|答辩|比赛|最近一直|连续几天|这几天/u.test(text)) return 4 * day;
  if (/心情|有点累|生气|不开心|好烦|烦死|好困|刚吃/u.test(text)) return 6 * hour;
  return state === 'open' ? 2 * day : 18 * hour;
}
// Extract a clause, never a model-generated assertion. Preserve negation and
// uncertainty. Drop exact parameters and dialogue turns at the first deadline.
function summarize(text: string) {
  const parts = text.split(/[，。！？,;；\n]/u).filter(Boolean);
  const salient =
    parts.findLast((p) => phase(p) === 'closed') ??
    parts.findLast((p) => phase(p) !== 'noted' && p.length >= 5) ??
    parts[0] ??
    text;
  const focus = (parts[0] && parts[0] !== salient ? parts[0].slice(0, 22) + '…' : '') + salient;
  return focus
    .replace(/\d+(?:\.\d+)?(?:[%℃°]|mm|ms|秒|分钟|个|次)?/giu, '…')
    .replace(/^(?:今天|刚刚|刚才|其实|这次|我现在|现在)/u, '')
    .slice(0, 54);
}
function words(text: string) {
  // Common action verbs make unrelated milestones look nearly identical.
  const subject = text.replace(
    /(?:我们|咱们|我)?(?:终于|刚刚|刚才|已经|今天|昨天|刚|又|也)*(?:把|将)|(?:终于|已经|刚才)?(?:发布|完成|上线|搞定|解决|做完|修好|跑通|通过|准备好)了?/gu,
    ' ',
  );
  return new Set(
    queryTerms(subject, '').filter(
      (w) =>
        !w.startsWith('@') &&
        !/^(?:的是|我在|我的|我们|这个|那个|一下|说了|正在|还是|现在|怎么|什么|后来|然后|回来|准备|昨天|感觉|真的|一点|刚才|终于|今天|有点|明天|还有|已经|一个|之前|完成|成功|第二|第一|两个|结果|选择|选了|上次|记得|你说|我说|我想|时候|想要|可以|不知|知道|想问|应该|你觉|觉得|好了|做完|我最|刚刚|好像|未完|我喜|喜欢|我也|一样|了我|我还|我今|还没|有个|我正|很重|重要|了吗|提过)$/u.test(
          w,
        ),
    ),
  );
}
function overlap(tokens: Set<string>, event: Episode) {
  const other = words(event.user || event.gist);
  let matches = 0;
  for (const token of tokens) if (other.has(token)) matches++;
  return matches;
}
export function strength(e: Episode, now: number) {
  return Math.min(1, (1 + Math.log2(e.mentions) * 0.15) * 2 ** (-Math.max(0, now - e.reinforced) / e.halfLife));
}
function gap(ms: number) {
  if (ms < 0) return '时钟异常，间隔未知';
  if (ms < minute) return '不到一分钟';
  if (ms < hour) return Math.floor(ms / minute) + '分钟';
  const minutes = Math.floor((ms % hour) / minute),
    hours = Math.floor((ms % day) / hour);
  if (ms < day) return hours + '小时' + (minutes ? minutes + '分钟' : '');
  return Math.floor(ms / day) + '天' + (hours ? hours + '小时' : '');
}
const returnCue = (s: string) =>
  followsTopic(s) ||
  recallOnly(s) ||
  /^(?:大肥鱼)?(?:我回来了|我回来啦|回来啦|刚才|上次|昨天那个|那就|接着|继续|第二|第一|就它|我选|我决定|这个|那个|你刚|所以呢|为什么|后来|我想好了|我终于|终于|搞定了|我搞定|我成功|解决了|跑通了|还是没|还是不|都不用|都不要|算了|不选了|其实是|不对|我说错|说错了|不是|好啦|那你|她呢|它呢|那是|那这|对了刚才)/u.test(
    canonical(s),
  );
const resetCue = (s: string) => /^(?:换个话题|换话题|新话题|重新开始|先不聊|不说这个)/u.test(s);
const pause = (s: string) =>
  /^(?:那|好|嗯|我|先|要|去|得|现在|出去)*(?:吃(?:个|点|午|晚|早)?饭|倒杯水|喝口水|洗个?澡|接个电话|离开一下|去睡觉|休息一会)/u.test(
    canonical(s),
  );
const important = (s: string) =>
  /^(?:这件事|这次|这个|刚才那件事|那件事)(?:对我来说|对我)?(?:特别|真的|非常|很)重要/u.test(canonical(s));
const shared = (s: string) =>
  /(?:我们|咱俩|咱们|和你|你陪我|你帮我|一起).{0,20}(?:一起|做完|想出|选定|完成|决定|讨论过|聊过|第一次|成功|约好|说好|解决)/u.test(
    s,
  );

export class ExperienceMemory implements MemoryReader, ObservationSink {
  private session = randomUUID();
  private lastMeeting?: number;
  private temporary = false;
  private readonly inputs = new Map<string, Observation>();
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS last_contact(id INTEGER PRIMARY KEY CHECK(id=1), seen INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS experiences(' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, session TEXT NOT NULL, source TEXT NOT NULL,' +
        'at INTEGER NOT NULL, seen INTEGER NOT NULL, detailUntil INTEGER NOT NULL, expires INTEGER NOT NULL,' +
        'halfLife INTEGER NOT NULL, reinforced INTEGER NOT NULL, mentions INTEGER NOT NULL,' +
        'phase TEXT NOT NULL, delivery TEXT NOT NULL, user TEXT NOT NULL, assistant TEXT NOT NULL, gist TEXT NOT NULL,' +
        'version INTEGER NOT NULL DEFAULT 1);' +
        'CREATE INDEX IF NOT EXISTS experience_topic ON experiences(topic,id);' +
        'CREATE INDEX IF NOT EXISTS experience_expiry ON experiences(expires);' +
        'CREATE TABLE IF NOT EXISTS experience_links(event INTEGER NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,' +
        'entry INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE, PRIMARY KEY(event,entry)) WITHOUT ROWID;',
    );
    this.begin();
  }

  begin(temporary = false) {
    this.inputs.clear();
    this.session = randomUUID();
    this.temporary = temporary;
    this.lastMeeting = temporary
      ? undefined
      : (this.db.prepare('SELECT seen FROM last_contact WHERE id=1').get()?.seen as number | undefined);
  }

  contact(now: number) {
    if (!this.temporary) this.db.prepare('INSERT OR REPLACE INTO last_contact VALUES(1,?)').run(now);
  }
  elapsedReply(text: string, now: number) {
    const value = canonical(text);
    if (
      this.temporary ||
      !/^(?:大肥鱼)?(?:我们|咱们|距离|距|离|从|跟你|和你|咱俩|你我|你还记得|你知道)*(?:上次|上回|上一次|最后一次|上次我们)?(?:我们|和你|跟你|见面|说话|聊天|聊完|聊过|联系|对话|通话|到现在|结束|过去|隔|离开|分开|已经|了|有)*(?:多久|多长时间)(?:了|没见面|没见|没聊|没说话|没聊天|没联系|啊|呀|来着|吗)*$/u.test(
        value,
      ) ||
      !/我们|咱俩|咱们|聊天|通话|见面|联系|没见|上次|上回|上一次/u.test(value)
    )
      return;
    if (this.lastMeeting === undefined || this.lastMeeting > now) return '上次是哪会儿聊的，我这边没法确定。';
    const elapsed = gap(now - this.lastMeeting);
    return now - this.lastMeeting < minute ? '离上次聊天还不到一分钟呢。' : '离上次聊天大概有' + elapsed + '了。';
  }
  // Transient multimodal input has no SQL write path or tool authority.
  observe(item: Observation, now: number) {
    if (
      this.temporary ||
      !item.id ||
      !item.scope ||
      !Number.isFinite(item.at) ||
      !Number.isFinite(item.expires) ||
      item.at > now ||
      item.expires <= now ||
      privateContent(item.description)
    )
      return;
    this.inputs.set(item.id, {
      ...item,
      description: item.description.slice(0, 240),
      expires: Math.min(now + 5 * minute, item.expires),
    });
    if (this.inputs.size > 32) this.inputs.delete(this.inputs.keys().next().value!);
  }
  release(scope?: string) {
    for (const [key, item] of this.inputs) if (!scope || item.scope === scope) this.inputs.delete(key);
  }
  observations(now: number) {
    for (const [key, item] of this.inputs) if (item.expires <= now) this.inputs.delete(key);
    return Array.from(this.inputs.values(), (item) => ({ ...item }));
  }

  prune(now: number) {
    this.db.prepare('DELETE FROM experiences WHERE expires<=?').run(now);
    this.db
      .prepare(
        "UPDATE experiences SET user='',assistant='',version=version+1 WHERE detailUntil<=? AND (user<>'' OR assistant<>'')",
      )
      .run(now);
  }
  list(now: number) {
    const rows = this.db
      .prepare('SELECT * FROM experiences WHERE expires>? ORDER BY id DESC LIMIT 512')
      .all(now) as Episode[];
    for (const row of rows) if (row.detailUntil <= now) row.user = row.assistant = '';
    return rows;
  }

  private match(rows: Episode[], query: string, now: number) {
    if (
      rows.length &&
      (important(query) || (pause(query) && rows[0].session === this.session && now - rows[0].seen < 30 * minute))
    ) {
      return [rows[0].topic];
    }
    const keys = words(query);
    const follow = returnCue(query);
    const choices = new Map<string, number>();
    const states = new Map<string, Phase>();
    const fresh = new Set<string>();
    for (const row of rows) {
      if (now - row.seen <= 3 * day) fresh.add(row.topic);
      const n = overlap(keys, row);
      if (!n && keys.size && row.assistant && /你说|你刚|你提|你觉得|你推荐|你选|你当时/u.test(query)) {
        const spoken = words(row.assistant);
        if ([...keys].some((w) => spoken.has(w))) choices.set(row.topic, Math.max(0.8, choices.get(row.topic) ?? 0));
      }
      if (!states.has(row.topic) && row.phase !== 'noted') states.set(row.topic, row.phase);
      if (n) choices.set(row.topic, Math.max(choices.get(row.topic) ?? 0, n + strength(row, now) * 0.6));
    }
    const ranked = [...choices].sort((a, b) => b[1] - a[1]);
    if (ranked.length)
      return ranked
        .filter(([, score]) => score >= ranked[0][1] - 0.35)
        .slice(0, 2)
        .map(([key]) => key);
    if (!follow || !rows.length || /(?:把|将).{2,40}(?:发布|上线|做完|完成|修好|解决|跑通)/u.test(query)) return [];
    // An explicit unfamiliar subject should not borrow the last episode.
    if (
      /^(?:你)?(?:还记得|记不记得)/u.test(query) &&
      keys.size > 1 &&
      !/刚才|说到哪|聊到哪|那个|这件事|说了什么|聊了什么|哪一版/u.test(query)
    )
      return [];
    const last = rows[0];
    const open = [...states].filter(([key, v]) => v === 'open' && fresh.has(key)).map(([key]) => key);
    if (open.length && /搞定|终于|想好了|结果|成功|解决了|跑通|我选|第.个|昨天那个/u.test(query))
      return open.slice(0, 2);
    if (now - last.seen > 3 * day && !recallOnly(query)) return [];
    return [last.topic];
  }

  // Called inside the same transaction as any change of the durable profile.
  unlink(entry: number, previous: string) {
    const subject = canonical(previous).replace(
      /^(?:我的|我)?(?:短片|项目|作品|小说|课题|论文|宠物|猫|狗|名字|昵称)?(?:的名字是|名叫|叫做|名字是|叫|名称是|平时喜欢喝|平时喜欢|喜欢喝|喜欢)/u,
      '',
    );
    const linked = this.db
      .prepare('SELECT DISTINCT topic FROM experiences JOIN experience_links ON event=id WHERE entry=?')
      .all(entry);
    const topics = new Set(linked.map((row) => String(row.topic)));
    for (const row of this.db.prepare('SELECT * FROM experiences').all() as Episode[]) {
      const raw = canonical(row.user + row.gist + row.assistant);
      if (raw.includes(canonical(previous)) || (subject.length >= 2 && raw.includes(subject))) topics.add(row.topic);
    }
    for (const key of topics) this.db.prepare('DELETE FROM experiences WHERE topic=?').run(key);
  }

  forget(topic: string) {
    this.db.prepare('DELETE FROM experiences WHERE topic=?').run(topic);
  }

  discard(id: number) {
    this.db.prepare('DELETE FROM experiences WHERE id=? AND session=?').run(id, this.session);
  }

  record(text: string, source: Episode['source'], now: number, entries: number[], provisional = false) {
    if (this.temporary || !text || privateContent(text) || (provisional ? text.startsWith('/') : skip(text))) return;
    const rows = provisional ? [] : this.list(now);
    const matches = resetCue(text) ? [] : this.match(rows, text, now);
    if (matches.length > 1 && returnCue(text)) return;
    const chosen = matches.length === 1 ? matches[0] : undefined;
    const interlude = pause(text);
    const state = interlude || provisional ? 'noted' : phase(text);
    const previous =
      rows.find((row) => row.topic === chosen && !pause(row.user || row.gist)) ??
      rows.find((row) => row.topic === chosen);
    const topic = previous?.topic ?? randomUUID();
    let half = provisional ? 6 * hour : interlude ? 2 * hour : shared(text) ? 30 * day : lifetime(text, state);
    let mentions = 1;
    if (previous && !interlude) {
      const reinforce =
        important(text) ||
        shared(text) ||
        now - previous.reinforced >= 6 * hour ||
        (state === 'closed' && previous.phase === 'open');
      mentions = previous.mentions + (reinforce ? 1 : 0);
      half = Math.min(60 * day, Math.max(half, previous.halfLife * (reinforce ? 1.6 : 1)));
      if (reinforce) {
        this.db
          .prepare(
            'UPDATE experiences SET mentions=?,reinforced=?, halfLife=?,expires=max(expires,?),version=version+1 WHERE topic=? AND halfLife>?',
          )
          .run(mentions, now, half, now + half * 4, topic, 2 * hour);
      }
    }
    const until = now + Math.min(day, half);
    const id = Number(
      this.db
        .prepare(
          "INSERT INTO experiences(topic,session,source,at,seen,detailUntil,expires,halfLife,reinforced,mentions,phase,delivery,user,assistant,gist) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,'',?)",
        )
        .run(
          topic,
          this.session,
          source,
          now,
          now,
          until,
          now + half * 4,
          half,
          now,
          mentions,
          state,
          text.slice(0, 420),
          summarize(text),
        ).lastInsertRowid,
    );
    for (const entry of entries) this.db.prepare('INSERT OR IGNORE INTO experience_links VALUES(?,?)').run(id, entry);
    // Reserve room for ordinary fresh conversation even with many milestones.
    this.db.exec(
      'DELETE FROM experiences WHERE id IN (SELECT id FROM experiences WHERE id NOT IN (SELECT id FROM experiences ORDER BY id DESC LIMIT 64) ORDER BY expires DESC,id DESC LIMIT -1 OFFSET 448)',
    );
    return id;
  }

  delivered(id: number, answer: string, delivery: Delivery, now: number) {
    const safe = privateContent(answer) ? '' : answer.slice(-400);
    this.db
      .prepare(
        "UPDATE experiences SET assistant=?,seen=max(seen,?),delivery=?,version=version+1 WHERE id=? AND session=? AND detailUntil>? AND (delivery<>'complete' OR ?='complete')",
      )
      .run(safe, now, delivery, id, this.session, now, delivery);
  }

  recall(
    query: string,
    now: number,
    exclude: ReadonlySet<number> = new Set(),
    picked?: number[],
  ): Recollection | undefined {
    if (this.temporary || resetCue(query) || privateContent(query)) return;
    const rows = this.list(now).filter((row) => !exclude.has(row.id));
    const asksGap =
      /上次见|隔了多久|离开了多长|有几天没|上次.{0,6}(?:几点|哪天|什么时候)|(?:我们|聊天|说话|离开|联系).{0,8}多久/u.test(
        query,
      );
    if (!rows.length && !(asksGap && this.lastMeeting !== undefined)) return;
    const matches = picked
      ? [...new Set(rows.filter((r) => picked.includes(r.id)).map((r) => r.topic))].slice(0, 2)
      : this.match(rows, query, now);
    if (
      !picked &&
      !matches.length &&
      /^(?:大肥鱼)?(?:早上好|早安|嗨|你好|我回来了|我回来啦)$/u.test(canonical(query)) &&
      rows[0]?.phase === 'open' &&
      now - rows[0].seen < day
    )
      matches.push(rows[0].topic);
    const reference = this.lastMeeting ?? rows[0].seen;
    const events: Recollection['events'] = [];
    const current = matches.map(
      (key) => rows.find((row) => row.topic === key && row.phase !== 'noted')?.phase ?? 'noted',
    );
    for (const topic of matches) {
      const history = rows.filter((r) => r.topic === topic);
      const index = matches.indexOf(topic);
      const chosen = picked ? history.filter((r) => picked.includes(r.id)).slice(0, 4) : history.slice(0, 3);
      const first = history.at(-1)!;
      if (!picked && !chosen.includes(first)) chosen.push(first);
      for (const e of chosen.reverse()) {
        const detail = !!e.user && (returnCue(query) || strength(e, now) > 0.55);
        events.push({
          ...(picked ? { eventId: e.id } : {}),
          at: format(e.at),
          source: e.source,
          topic: index + 1,
          state: current[index],
          delivery: e.delivery,
          significance: shared(e.user || e.gist) ? 'shared' : e.halfLife >= 30 * day ? 'milestone' : 'everyday',
          ...(detail
            ? { user: e.user.slice(0, 220), assistant: e.assistant.slice(-180) || undefined }
            : { gist: e.gist }),
        });
      }
    }
    if (!events.length && !asksGap) return;
    return {
      now: format(now),
      lastInteraction: format(reference),
      gap: gap(now - reference),
      ambiguous: matches.length > 1,
      events,
    };
  }
}
