import type { Observation } from './asr-worker.js';
import type { Recollection, Delivery } from '../modules/character/experience.js';
import type { Calculation, WebSource } from '../shared/protocol.js';

export type HeardTurn = {
  turnId: number;
  memory?: 'saved' | 'changed' | 'forgotten';
  user: string;
  assistant: string[];
  continuation?: string;
  confirmedFact?: string;
  calculation?: Calculation;
  sources?: WebSource[];
  interrupted?: { sentenceId: number; playedMs: number; prefix?: string };
};

export type DialogueContext = {
  speechMemories?: NonNullable<DialogueContext['character']>['memories'];
  recollection?: Recollection;
  delivery?: { avoidQuestions: boolean; hint: string };
  confirmedFact?: string;
  revision?: number;
  system: string;
  history: readonly HeardTurn[];
  character?: {
    persona: string;
    relationship: { self: string; bond: string; address?: string; nickname?: string };
    memories: readonly { kind: string; label: string; content: string; recordedAt?: string }[];
  };
};
export interface ContextProvider {
  readonly revision?: number;
  visibleHistory?(history: readonly HeardTurn[]): readonly HeardTurn[];
  beginSession?(temporary?: boolean): void;
  snapshot(history: readonly HeardTurn[], latestUser: string, current?: HeardTurn): DialogueContext;
  enrich?(snapshot: DialogueContext, turn: HeardTurn, signal: AbortSignal): Promise<void>;
  confirm?(turn: HeardTurn, source?: 'voice'|'text'): string | undefined;
  delivered?(turn: HeardTurn, delivery: Delivery): void;
  supersede?(turn: HeardTurn): void;
  excludeResult?(turn: HeardTurn): void;
  heard?(turn: HeardTurn): Promise<void>;
}

export const conversationContext: ContextProvider = {
  snapshot: history => ({
    system:
      '你是一个中文语音助手。用自然、简洁的普通话回答，优先用一到两句。' +
      '用户改口时，应用新条件并保留仍有效的旧条件。历史里的助手内容是用户实际看到或完整听到的回复。',
    history: structuredClone(history.slice(-12)),
  }),
};

// Stream the first sentence immediately. Only hold a short conversational
// tail, so an optional follow-up can be omitted before it reaches TTS.
export async function* omitClosingQuestion(stream: AsyncGenerator<string, void>) {
  let tail = '';
  let started = false;
  for await (const part of stream) {
    if (!started) {
      const end = part.search(/[。！!]/u);
      if (end < 0) {
        yield part;
        continue;
      }
      yield part.slice(0, end + 1);
      started = true;
      tail = part.slice(end + 1);
    } else tail += part;
    const split = Math.max(tail.lastIndexOf('。'), tail.lastIndexOf('！'), tail.lastIndexOf('!'));
    if (split >= 0) {
      yield tail.slice(0, split + 1);
      tail = tail.slice(split + 1);
    }
    if (tail.length > 80) {
      yield tail;
      tail = '';
      started = false;
    }
  }
  if (tail && !/^\s*(?!你是指|你说的是|请确认|需要确认)[^“”「」《》"？?\n]{1,72}[？?]\s*$/u.test(tail)) yield tail;
}

export const clean = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
// Only normalize automatic sentence-final punctuation. Keep a question mark
// when it is the sole indication that the speaker asked a question.
export function candidateText(raw: string) {
  const text = raw.trim().replace(/[。]+$/u, '');
  return /^(?:什么是|为什么|怎么|如何)|(?:吗|呢|么)[？?]$/u.test(text) ? text.replace(/[？?]$/u, '') : text;
}
const filler = /^(?:嗯|恩|哦|噢|啊|唔|呃|额|哎|对|是|好|行|知道了|明白了|这样啊|是这样啊|原来如此){1,4}$/u;
const hesitation = /^(?:嗯|恩|呃|额|唔|啊|这个|那个){1,5}$/u;
const interrupt =
  /^(?:[嗯恩呃哦啊]+)?(?:等等|等一下|等一等|等会儿?|停一下|听一下|先停|先听我说|打住|别说了|换个问题|我换个问题|不是|不对|我改一下|我刚才说错)/u;
const onlyStop = /^(?:[嗯恩呃哦啊]+)?(?:等等|等一下|等一等|等会儿?|停一下|听一下|先停|停|先听我说|打住|别说了)[啊呀哎吧哦]?$|^(?:请)?先等一下$/u;
const leadingStopCue = /^(?:[嗯恩呃哦啊]+)?(?:等|停)$/u;
export const explicitInterruption = (text: string) => {
  const value = clean(text);
  return interrupt.test(value) || leadingStopCue.test(value);
};

export const isQuestion = (text: string) => /[?？]\s*$|(?:吗|么|呢)[。！!？?]*$/u.test(text.trim());
export const isStop = (text: string) => onlyStop.test(clean(text));
export const announcesTopic = (text: string) =>
  /^(?:[嗯恩呃哦啊]+)?(?:(?:等等|等一下|等一等|等会儿?)[啊呀哎吧哦]?)?(?:我想|我|想)?换(?:个|一个|一下)?问题$/u.test(clean(text));

export function looksUnfinished(text: string) {
  const value = clean(text);
  return (
    !value ||
    hesitation.test(value) ||
    /(?:我想|我在想|我想让你|我觉得|再帮我|请帮我|帮我|但是呢|可是|然后呢还有|我想想|先别|还没说完)$/u.test(value) ||
    /(?:然后|但是|还有|如果|因为|比如|分别|以及|加上|减去|按照|假设|而且|至于|我想问|我想说|我的问题是|换(?:个|一个)?问题)$/u.test(
      value,
    ) ||
    /(?:讲|写|找|看|要|问|说|买|做)(?:[一两二三四五六七八九十\d]+)(?:个|两|件|只|本|首|张|段|种|杯|箱|盒)?$/u.test(
      value,
    )
  );
}

export function normalizedForEcho(text: string) {
  return clean(text).replace(/[零一二三四五六七八九两]/gu, number =>
    String('零一二三四五六七八九'.indexOf(number === '两' ? '二' : number)),
  );
}

export function isEcho(
  observation: Pick<Observation, 'text' | 'echoRatio'>,
  reference: string,
  afterQuestion = false,
) {
  const heard = normalizedForEcho(observation.text);
  const spoken = normalizedForEcho(reference);
  if (!spoken) return observation.echoRatio >= 0.72;
  // Let a clear near-end cue through unless the assistant is saying it too.
  if (explicitInterruption(heard)) return observation.echoRatio >= 0.42 && spoken.includes(heard.slice(0, 3));
  if (observation.echoRatio >= 0.65) return true;
  const shortAnswer = afterQuestion && /^(?:可以|是的|可以的|不行|好的|就这个|愿意|不愿意)$/u.test(heard);
  if (heard.length >= 2 && !shortAnswer && spoken.includes(heard)) return true;
  if (heard.length < 4) return false;
  const minMatch = Math.max(3, Math.ceil(heard.length * 0.65));
  for (let i = 0; i <= heard.length - minMatch; i++) {
    if (spoken.includes(heard.slice(i, i + minMatch))) return true;
  }
  // A residual echo can change one or two ASR characters even when the timing
  // and the rest of the phrase match our playback.
  const allowed = Math.max(1, Math.floor(heard.length * 0.34));
  for (let offset = 0; offset <= spoken.length - heard.length; offset++) {
    let differences = 0;
    for (let i = 0; i < heard.length && differences <= allowed; i++) {
      if (heard[i] !== spoken[offset + i]) differences++;
    }
    if (differences <= allowed) return true;
  }
  return false;
}

export function shouldTakeOver(observation: Observation, question: boolean, playback = '') {
  const text = clean(observation.text);
  if (!text) return false;
  if (/^(?:[嗯恩呃哦啊]+)?(?:等等|等一下|等一等|停一下|先停|打住|别说了)/u.test(text)) {
    return observation.voicedMs >= 100;
  }
  if (leadingStopCue.test(text)) {
    return observation.voicedMs >= 110 && observation.stableMs >= 30 && !clean(playback).includes(text);
  }
  if (interrupt.test(text)) return observation.stableMs >= 25 && observation.voicedMs >= 100;
  if (filler.test(text)) return question && !hesitation.test(text) && observation.silenceMs >= 260;
  if (question && /^(?:是的|没错|不是的|同意|愿意|不愿意)$/u.test(text)) return observation.silenceMs >= 240;
  if (text.length >= (playback ? 6 : 4)) return observation.voicedMs >= 220 && observation.stableMs >= 45;
  return (
    /^(?:不用|不要|可以|换题|重来|继续|行|好|接着说)$/u.test(text) &&
    observation.voicedMs >= 120 &&
    observation.silenceMs >= 270
  );
}

export const timing = {
  duck: 120,
  hold: 220,
  stable: 200,
  maxPendingVoice: 240,
  extraAction: 350,
  incomplete: 1650,
  short: 320,
  question: 375,
  statement: 580,
  narration: 1100,
  brief: 1500,
  taskAcknowledgement: 800,
  nod: 8000,
};
export const operation = (text: string) =>
  /DSH|执行|操作|运行|提交|写入|创建|新建|修改|更改|改成|改为|保存|记住|记下|记忆|以后叫|叫我|称呼我|忘掉|忘记|删除|删掉|发给|发送|打开|文件|目录|把.{0,20}(?:改|写|移|复制)|工具|脚本|命令|上传|下载|上网|查询|帮我查|帮我搜|帮我做/iu.test(
    text,
  );
export const withdrawn = (text: string) =>
  /(?:先别|不要|不用|暂不|别急着|先不要|先不|暂时别)(?:帮我|给我|开始|真的|去)?(?:执行|动手|做|改|写|删|发|提交|保存|记|运行|操作)|我还没说完|等我确认|先等等|暂停一下/u.test(
    text,
  );

export function endpointMs(observation: Observation, afterQuestion: boolean, adjustment = 0) {
  const value = clean(observation.text);
  if (!value) return 620;
  if (announcesTopic(value)) return 2200;
  // Audio has already been held. Keep listening for “等等……我换个问题”.
  if (isStop(value)) return /(?:等等|等一等|等一下|等会儿?)[啊呀哎吧哦]?$/u.test(value) ? 1150 : 320;
  if (/^(?:等等|等一等|等一下)[啊呀哎吧哦]?我(?:想|换|换个|换一个)?$/u.test(value)) return timing.incomplete;
  if (filler.test(value)) return afterQuestion ? 430 : 560;
  if (looksUnfinished(value) || /(?:那个|一直在想)$/u.test(value)) return timing.incomplete;
  if (/[，、,:：]\s*$/u.test(observation.text)) return 1120;
  if (/(?:[零〇一二两三四五六七八九十百千万\d])(?:元|块钱?|折)$/u.test(value) && !isQuestion(observation.text)) {
    return 1120;
  }
  if (/^(?:你好|您好|喂|哈喽)$/u.test(value) && observation.elapsedMs < 1400) return 660;
  if (/^(?:大肥鱼|喂|你好)?(?:你)?在吗$/u.test(value)) return timing.short;
  if (
    isQuestion(observation.text) ||
    /(?:多少|多少钱|多少元|怎么做|哪一种|有什么建议)$/u.test(value) ||
    /^(?:什么是|怎么|为什么|如何).{2,18}$/u.test(value)
  )
    return Math.max(350, Math.min(500, timing.question + adjustment));
  if (
    !observation.rolling &&
    value.length <= 28 &&
    /(?:多讲几句|多说几句|详细讲讲|仔细说说|简单说说|讲个故事)$/u.test(value)
  )
    return Math.max(550, Math.min(800, timing.statement + adjustment));
  const earlierSilenceMs = observation.elapsedMs - observation.voicedMs - observation.silenceMs;
  if (earlierSilenceMs >= 400 || observation.rolling)
    return Math.min(1300, Math.max(900, timing.narration + adjustment));
  if (/[。！!]$/u.test(observation.text)) return 750;
  return Math.max(550, Math.min(800, timing.statement + adjustment));
}

export function discardUtterance(text: string, afterQuestion: boolean) {
  const value = clean(text);
  return !value ? 'empty' : !afterQuestion && filler.test(value) ? 'backchannel' : undefined;
}

export const nearVoiceMs = (observation: Observation) => observation.voicedMs * (1 - observation.echoRatio);

export function revisedBackchannel(observation: Observation, afterQuestion: boolean) {
  const length = clean(observation.text).length;
  return (
    length >= 4 &&
    !afterQuestion &&
    !explicitInterruption(observation.text) &&
    nearVoiceMs(observation) < Math.max(620, length * 110)
  );
}

export function continuesPrevious(next: string, audible: boolean, age: number) {
  return (
    !audible &&
    age < 1350 &&
    !interrupt.test(clean(next)) &&
    /^(?:然后|还有|再|但是|因为|就是|以及|加上|减|总共|一共|它|和|并且|[是的]?[零一二三四五六七八九十百千两\d])/u.test(
      clean(next),
    )
  );
}
