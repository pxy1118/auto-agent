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
