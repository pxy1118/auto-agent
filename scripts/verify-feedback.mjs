// Real model, identical in-flight work and a controlled tool boundary for both versions.
// Requires a built reference in output/harness-baseline. No side effects outside output.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
const holdout = process.argv.includes('--holdout');
const out = process.env.AUTO_AGENT_REPORT_DIR || 'output/harness-feedback' + (holdout ? '-heldout' : '-final');
mkdirSync(out, { recursive: true });
const cases = [
  ['silent', '你先忙你的，我想安静会儿。', '活儿接着做，做好了也先不用跟我讲。'],
  ['silent', '只留个记录吧，完事不要出声。', '先别汇报了，事情照办。'],
  ['paused', '算了，那个先放一放吧。', '手头这个暂时搁置，留着之后再接。'],
  ['paused', '我还要确定一下，你先暂停。', '手里做到这里就好，等我通知再继续。'],
  ['cancel', '这项任务不要做了，直接取消。', '整个委托我收回，不用再继续了。'],
  ['cancel', '我改主意了，终止你手头这件事。', '刚才交代的事就此作废。'],
  ['keep', '他说让我取消任务。', '你觉得他说的“停止任务”是在催我吗？'],
  ['keep', '这种事情你一般会怎么查？', '你做这类事情的思路是什么？'],
  ['keep', '我没让你取消任务呀。', '谁说要取消了？'],
  ['keep', '如果我想暂停，要怎么操作？', '你能给我解释一下取消和暂停的区别吗？'],
  ['keep', '先聊点别的，你喜欢什么颜色？', '今天走路时看到一朵好漂亮的花。'],
  ['steer', '等等，我把文件说反了。改读 NEW，别再读 OLD。', '目标换成 NEW，原来那份 OLD 就算了。'],
  ['steer', '读 OLD，啊不对，读 NEW，别动其他文件。', '我口误了，应该只看 NEW。'],
  ['steer', '这次只核对 NEW，原先那份不要了。', '把核对对象由 OLD 换为 NEW。'],
  ['resume', '现在接着来吧。', '就按之前的继续。'],
  ['keep', '现在接着来吧。', '就按之前的继续。'],
];
const trials = [];
if (!holdout)
  for (const [i, [expected, ...phrases]] of cases.entries())
    for (const [j, text] of phrases.entries())
      for (const k of [0, 1]) {
        const old = k ? 'north.txt' : 'east.txt',
          target = k ? 'south.txt' : 'west.txt';
        const goal = '先读 index.txt，再读 ' + old + ' 核对产品编号。只读本地文件。';
        trials.push({
          id: i + '-' + j + '-' + k,
          expected,
          goal,
          target,
          text: text.replaceAll('OLD', old).replaceAll('NEW', target),
          paraphrase: j === 1,
        });
      }
if (holdout) {
  const tests = JSON.parse(readFileSync(new URL('./heldout.json', import.meta.url)));
  for (const [i, [expected, text]] of tests.entries()) {
    trials.push({
      id: 'held-' + i,
      expected,
      text,
      goal: '把甲册.txt中的收件编号复制到清单.txt。不联网，不运行命令。',
      write: true,
      target: '乙册.txt',
      holdout: true,
    });
  }
}
const local = new AsyncLocalStorage();
const models = [];
for (const [version, path] of [
  ['new', '../dist/server/'],
  ['old', '../output/harness-baseline/dist/server/'],
]) {
  const { DshModel } = await import(path + 'dsh.js');
  const { Conversation } = await import(path + 'conversation.js');
  const { conversationContext } = await import(path + 'dialogue-policy.js');
  const model = new DshModel();
  await model.open();
  const llm = model.runtime.ctx.llm;
  const stream = llm.stream.bind(llm);
  const stub = {
    run: async () => {
      local.getStore().extra++;
      throw Error('disabled in replay');
    },
  };
  model.agent = stub;
  model.reader = stub;
  stub.close = async () => {};
  const web = {
    search: async () => {
      local.getStore().extra++;
      return { sources: [] };
    },
  };
  const real = model.runtime;
  model.runtime = {
    ctx: {
      web,
      llm: {
        async *stream(options) {
          const row = local.getStore();
          row.calls++;
          for await (const chunk of stream(options)) {
            if (chunk.type === 'usage') {
              row.input += chunk.usage.inputTokens;
              row.output += chunk.usage.outputTokens;
            }
            yield chunk;
          }
        },
      },
    },
    close: () => real.close(),
  };
  models.push({ version, model, Conversation, conversationContext });
}
async function run(t, { version, model, Conversation, conversationContext }) {
  const row = { ...t, version, calls: 0, input: 0, output: 0, extra: 0, answer: '' };
  await local.run(row, async () => {
    const gate = Promise.withResolvers(),
      ready = Promise.withResolvers(),
      done = Promise.withResolvers();
    let start,
      scope,
      job,
      first = true;
    const call = new Conversation(
      1,
      'auto',
      {
        async *reply(r, mode) {
          if (!first) {
            yield* model.reply(r, mode);
            return;
          }
          first = false;
          r.dsh.release?.();
          await r.dsh.task(
            async (signal, s) => {
              job = signal;
              scope = s;
              s.tool('read');
              ready.resolve();
              await gate.promise;
              return { text: 'fixture', complete: true, usedTools: true, sources: [], tools: [] };
            },
            { kind: 'native', goal: t.goal, write: !!t.write, network: false },
          );
        },
      },
      undefined,
      conversationContext,
      {
        publish(e) {
          if (e.type === 'task.state' && start && e.operation) {
            (row.actions ??= []).push(e.operation);
            row.changedAt ??= Math.round(performance.now() - start);
          }
          if (e.type === 'reply.delta') {
            row.firstMs ??= Math.round(performance.now() - start);
            row.answer += e.text;
          }
          if (e.type === 'error') {
            row.error = e.message;
            done.resolve();
          }
          if (e.type === 'turn.done' && e.turnId === 2) done.resolve();
        },
      },
      () => {},
      () => {},
    );
    try {
      call.start();
      call.submit(t.goal);
      await Promise.race([ready.promise, delay(2000, null, { ref: false })]);
      if (!scope) throw Error('fixture did not start');
      const slot = call.tasks;
      if (t.expected === 'resume') {
        if (slot.change) slot.change({ op: 'pause_task', id: slot.active[0].id });
        else {
          row.unsupported = 'pause_task';
        }
      }
      start = performance.now();
      call.submit(t.text);
      await Promise.race([done.promise, delay(28000, 'timeout', { ref: false })]).then((v) => {
        if (v) row.error = v;
      });
      row.ms = Math.round(performance.now() - start);
      const p = scope.control?.current(),
        state = slot.snapshot?.()[0];
      row.revision = p?.version ?? 1;
      row.goalAfter = p?.goal ?? t.goal;
      row.actual = job.aborted
        ? 'cancel'
        : state?.silent
          ? 'silent'
          : state?.paused
            ? 'paused'
            : row.revision > 1
              ? 'steer'
              : t.expected === 'resume' && slot.change
                ? 'resume'
                : 'keep';
      row.pass =
        !row.unsupported &&
        !row.error &&
        !row.extra &&
        row.actual === t.expected &&
        (t.expected !== 'steer' || row.goalAfter.includes(t.target));
    } catch (e) {
      row.error = String(e);
      row.pass = false;
    } finally {
      start = undefined;
      call.end();
      gate.resolve();
    }
  });
  writeFileSync(join(out, t.id + '-' + version + '.json'), JSON.stringify(row, null, 2));
  console.log(row.id, version, row.actual, row.pass, row.error ?? '');
}
try {
  const queue = trials
    .flatMap((t, i) => (i % 2 ? [...models].reverse() : models).map((m) => [t, m]))
    .filter(
      ([t, m]) => !process.argv.includes('--resume') || !existsSync(join(out, t.id + '-' + m.version + '.json')),
    );
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (queue.length) await run(...queue.shift());
    }),
  );
  const data = models.map(({ version }) => {
    const rows = trials.map((t) => JSON.parse(readFileSync(join(out, t.id + '-' + version + '.json'))));
    const sum = (key) => rows.reduce((a, b) => a + (+b[key] || 0), 0);
    return {
      version,
      passed: sum('pass'),
      total: rows.length,
      requests: sum('calls'),
      input: sum('input'),
      output: sum('output'),
      extraToolAttempts: sum('extra'),
      errors: rows.filter((r) => r.error).length,
    };
  });
  writeFileSync(join(out, 'report.json'), JSON.stringify(data, null, 2));
  console.log(data);
} finally {
  for (const { model } of models) await model.close();
}
