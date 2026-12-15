export function calculate(expression: unknown): number {
  if (typeof expression !== 'string' || expression.length > 160) throw Error('表达式无效');
  const input = expression.replace(/\s/gu, '');
  let position = 0;
  function atom(): number {
    const head = input[position];
    if (head === '+' || head === '-') {
      position++;
      return (head === '-' ? -1 : 1) * atom();
    }
    if (head === '(') {
      position++;
      const number = sum();
      if (input[position++] !== ')') throw Error('括号未闭合');
      return number;
    }
    const value = /^(?:\d+(?:\.\d+)?|\.\d+)/u.exec(input.slice(position))?.[0];
    if (value === undefined) throw Error('只支持十进制数、括号和四则运算');
    position += value.length;
    return Number(value);
  }
  function product() {
    let value = atom();
    while (input[position] === '*' || input[position] === '/') {
      const operator = input[position++];
      const right = atom();
      value = operator === '*' ? value * right : value / right;
    }
    return value;
  }
  function sum() {
    let value = product();
    while (input[position] === '+' || input[position] === '-') {
      const operator = input[position++];
      const right = product();
      value = operator === '+' ? value + right : value - right;
    }
    return value;
  }
  const result = sum();
  if (position !== input.length || !Number.isFinite(result)) throw Error('表达式未得到有限数值');
  return Number(result.toPrecision(13));
}

