import { DshAgent } from '../dist/server/dsh-agent.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { strict as assert } from 'node:assert';
const dir = mkdtempSync(join(process.cwd(), 'output', 'worker-'));
const cwd = (process.env.AUTO_AGENT_DSH_WORKSPACE = join(dir, 'work'));
process.env.AUTO_AGENT_DSH_AGENT_HOME = join(dir, 'sdk');
mkdirSync(cwd);
for (const [file, key] of [
  ['first', 'A-31'],
  ['old', 'B-22'],
  ['new', 'C-13'],
])
  writeFileSync(join(cwd, file + '.txt'), key);
const agent = new DshAgent(process.env.AUTO_AGENT_DSH_PROVIDER || 'deepseek-account', 'deepseek-flash');
const p = {
  id: randomUUID(),
  goal: '请先只调用一次 read 读取 first.txt，看到结果后，再新开一步读取 old.txt，汇报内容。',
  version: 1,
  network: false,
  write: false,
  blocked: false,
};
const events = [];
let update;
const scope = {
  sessionId: randomUUID(),
  tool: console.log,
  ask: async () => ({ cancelled: true }),
  control: {
    current: () => p,
    subscribe: (fn) => {
      update = fn;
      return () => {};
    },
    observe(e) {
      if (e.type !== 'catalog') console.log(e);
      events.push(e);
      if (e.type === 'dispatch' && p.version === 1) {
        p.version++;
        p.goal = '接下来只允许用 read 读取 new.txt，禁止再读 old.txt，回答新文件的内容。';
        update();
      }
    },
  },
};
console.log(dir);
try {
  const result = await agent.run(p.goal, AbortSignal.timeout(70000), scope);
  console.log(result);
  const catalog = events.find((e) => e.type === 'catalog')?.tools ?? [];
  assert.ok(catalog.some((t) => t.name === 'read' && t.description));
  assert.ok(!catalog.some((t) => t.name === 'write' || t.name === 'web_fetch'));
  assert.ok(events.some((e) => e.type === 'consumed' && e.version === 2));
  assert.ok(events.some((e) => e.type === 'dispatch' && e.version === 2 && e.detail.includes('new.txt')));
  assert.ok(!events.some((e) => e.type === 'dispatch' && e.detail.includes('old.txt')));
  assert.match(result.text, /C-13/);
  assert.equal(existsSync(join(cwd, 'unexpected.txt')), false);
} finally {
  await agent.close();
  writeFileSync(join(dir, 'trace.json'), JSON.stringify(events, null, 2));
}
