function spokenNumber(value) {
  if (/\d/u.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  let total = 0, section = 0, current = 0;
  for (const character of value) {
    const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 }[character];
    if (!unit) current = Math.max(0, digits.indexOf(character === '两' ? '二' : character));
    else if (unit < 10000) {
      section += (current || 1) * unit;
      current = 0;
    } else {
      total += (section + current) * unit;
      section = current = 0;
    }
  }
  return total + section + current;
}

export const lastNumber = text => (text.match(/\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+/gu) ?? [])
  .map(spokenNumber).at(-1);
