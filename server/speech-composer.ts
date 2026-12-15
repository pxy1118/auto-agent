import { clean } from './dialogue-policy.js';
import type { Calculation } from '../shared/protocol.js';

export class SpeechComposer {
  static local(text: string) {
    if (/^(?:你好|喂|大肥鱼)?你?在吗$/u.test(clean(text))) return '在呀。';
  }
  static guide(text: string) {
    if (/故事|多讲|长一点|详细|展开|逐步|逐条|原文|全文/u.test(text)) {
      return '直接从具体情节或核心观点说起，开头用一句短句。按自然段推进。短故事默认约一百字，除非明确要求更长。';
    }
    if (/吐槽|听我说|就想说|先别分析|别给建议/u.test(text)) return '留给对方接着说的空间，只回应一句具体感受。';
    return (
      '直接接对方的话，第一句简短完整，按说话的语意自然停顿。省去空泛开场白。' +
      '普通回答一两句，尽量在四十字内说完。需要细讲时分段。歧义词先说日常本义。核实后的数字读全并带上单位。'
    );
  }
  static amount(value: Calculation, user: string, previous: string) {
    if (
      !/元|块钱|多少钱|打.{1,3}折/u.test(previous + user) ||
      /解释|步骤|过程|怎么算|列式|美元|日元|欧元|港元|百分|几折|多少(?:件|个|本|天|人|次|倍|份)|几(?:个|件|人|天|份|本|次|倍)/u.test(
        user,
      ) ||
      /美元|日元|欧元|港元/u.test(previous)
    )
      return;
    return '算下来是 ' + value.value + ' 元。';
  }
}

export function spokenLinks(text: string) {
  return text.replace(/\[([^\]\n]{1,100})\]\([^)\n]+\)/gu, '$1');
}

export function speechBoundary(text: string) {
  // The very same text can arrive one character at a time or all at once.
  // Give Breeze both sides of a comma, even on the first spoken line.
  let clause = 0;
  let opening = 0;
  for (let i = 0; i < text.length; i++) {
    const current = text[i];
    // Let a very short reaction ("好呀。") flow into the next phrase.
    // Newlines still flush tool acknowledgements and end-of-stream flushes
    // a standalone reply. Keep independent questions separate.
    if (!opening && i <= 3 && /^[\p{Script=Han}]{1,3}[。！]$/u.test(text.slice(0, i + 1))) {
      opening = i + 1;
      continue;
    }
    if (/[。！？!?\n]/u.test(current)) return i + 1;
    if (i >= 27 && opening) return opening;
    if (i >= 39 && clause) return clause;
    if (i >= 57) {
      // Leave some lookahead for a word or number crossing the fallback cut.
      const token = /[a-z0-9_.:,/-]+$/iu.exec(text.slice(0, 48));
      if (token && token.index >= 16 && /[a-z0-9_.:,/-]/iu.test(text[48])) return token.index;
      return /[\uD800-\uDBFF]/u.test(text[47]) ? 47 : 48;
    }
    if (
      current === '.' &&
      /[a-z0-9]/iu.test(text[i - 1] ?? '') &&
      (i + 1 === text.length || /[a-z0-9]/iu.test(text[i + 1]))
    )
      continue;
    if (current === '.') return i + 1;
    if (i < 12 || !/[，,；;：:]/u.test(current)) continue;
    if (/[,：:]/u.test(current) && /\d/u.test(text[i - 1]) && /\d/u.test(text[i + 1] ?? '')) continue;
    // Prefer a clause near the middle over leaving a tiny dangling phrase.
    if (!clause || i < 32) clause = i + 1;
  }
  return 0;
}

export async function* sentences(deltas: AsyncIterable<string> | Iterable<string>) {
  let buffer = '';
  const spoken = (text: string) => text.replace(/[*_#`]/gu, '').trim();
  for await (const delta of deltas) {
    buffer = spokenLinks(buffer + delta);
    // Keep a ready pair in one sampling run without waiting for a second
    // sentence on a live stream. Never bridge an explicit paragraph break.
    if (buffer.length <= 40 && /^[^。！？!?\n]+[。！][^。！？!?\n]+[。！？!?]$/u.test(buffer.trim())) {
      const pair = spoken(buffer);
      buffer = '';
      if (/[\p{L}\p{N}]/u.test(pair)) yield pair;
      continue;
    }
    let end: number;
    while ((end = speechBoundary(buffer))) {
      const line = spoken(buffer.slice(0, end));
      buffer = buffer.slice(end);
      if (/[\p{L}\p{N}]/u.test(line)) yield line;
    }
  }
  const final = spoken(buffer);
  if (/[\p{L}\p{N}]/u.test(final)) yield final;
}
