import type { Entry } from '../modules/character/memory.js';
import type { Episode } from '../modules/character/experience.js';
import type { Reflection } from '../modules/character/semantic-store.js';

const labels = {
  address: '称呼',
  preference: '偏好',
  agreement: '约定',
  fact: '个人资料',
  episode: '经历',
  project: '项目',
};
type Item = Omit<Entry, 'label'>;
type Recent = Episode & { reflection?: Reflection };

export function mountMemoryPanel(settings: HTMLDialogElement) {
  const panel = settings.querySelector<HTMLDetailsElement>('#memories')!;
  const feedback = panel.querySelector<HTMLElement>('#memory-feedback')!;
  const filter = panel.querySelector<HTMLInputElement>('#memory-filter')!;
  const list = panel.querySelector<HTMLElement>('#memory-list')!;
  let entries: Item[] = [];
  let episodes: Recent[] = [];
  let recent = true;
  const recentTab = panel.querySelector<HTMLButtonElement>('#recent-tab')!;
  const profileTab = panel.querySelector<HTMLButtonElement>('#profile-tab')!;
  const hint = panel.querySelector<HTMLElement>('#memory-hint')!;
  const recentHint = hint.textContent;
  const refresh = panel.querySelector<HTMLButtonElement>('#memory-refresh')!;
  let pending = false;

  async function send(
    op: 'list' | 'edit' | 'forget' | 'forget-topic',
    item?: { id: number | string; version: number },
    text?: string,
  ) {
    if (pending) return;
    recentTab.disabled = profileTab.disabled = refresh.disabled = true;
    pending = true;
    feedback.textContent = '正在读取…';
    try {
      const response = await fetch('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          op: op === 'list' && recent ? 'recent' : op,
          id: item?.id,
          version: item?.version,
          text,
        }),
      });
      if (!response.ok) {
        feedback.textContent =
          response.status === 409
            ? '这条记忆有变化，请刷新后重试。'
            : response.status === 423
              ? '大肥鱼正在回复或工作，请等结束后再修改。'
              : '操作未成功，请检查内容是否重复、过长或包含敏感信息。';
        return;
      }
      const data = await response.json();
      if (!panel.open) return;
      if (recent) episodes = data;
      else entries = data;
      if (op !== 'list') filter.value = '';
      render();
    } catch {
      feedback.textContent = '无法读取本地记忆，请检查连接。';
    } finally {
      pending = false;
      recentTab.disabled = profileTab.disabled = refresh.disabled = false;
    }
  }

  function button(name: string, action: () => void) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'secondary';
    el.textContent = name;
    el.onclick = action;
    return el;
  }

  function render() {
    list.replaceChildren();
    const query = filter.value.trim().toLowerCase();
    if (recent) {
      const groups = new Map<string, Recent[]>();
      for (const row of episodes) {
        if (!groups.has(row.topic)) groups.set(row.topic, []);
        groups.get(row.topic)!.push(row);
      }
      const stamp = (at: number) =>
        new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      for (const rows of groups.values()) {
        if (
          !rows.some((r) =>
            [r.user || r.gist, r.assistant, r.reflection?.summary, r.reflection?.cues, r.reflection?.impression]
              .join(' ')
              .toLowerCase()
              .includes(query),
          )
        )
          continue;
        const latest = rows[0];
        const item = document.createElement('article');
        item.className = 'memory-item';
        const meta = document.createElement('span');
        meta.className = 'capture';
        const state = rows.find((r) => r.phase !== 'noted')?.phase;
        meta.textContent = [
          state === 'open' ? '还没聊完' : state === 'closed' ? '已有结果' : '日常',
          rows.length + ' 条',
          latest.mentions > 1 ? '多次提及' : '',
          '预计保留到 ' + stamp(Math.max(...rows.map((r) => r.expires))),
        ]
          .filter(Boolean)
          .join(' · ');
        item.append(meta);
        for (const r of rows.reverse()) {
          const event = document.createElement('div');
          event.className = 'event';
          const info = document.createElement('span');
          info.className = 'capture';
          info.textContent = [
            stamp(r.at),
            r.source === 'voice' ? '语音' : '文字',
            r.user ? '' : '仅剩概要',
            r.delivery === 'interrupted' ? '中途打断' : r.delivery === 'pending' ? '回复未确认' : '',
          ]
            .filter(Boolean)
            .join(' · ');
          const text = document.createElement('p');
          text.textContent = r.user || r.reflection?.summary || r.gist;
          event.append(info, text);
          if (r.assistant) {
            const reply = document.createElement('p');
            reply.className = 'capture';
            reply.textContent = '大肥鱼　' + r.assistant;
            event.append(reply);
          }
          const note = r.reflection;
          if (note) {
            const details = document.createElement('details');
            const title = document.createElement('summary');
            title.textContent = '她记住了什么 · 重要度 ' + Math.round(note.importance * 100) + ' / 100';
            details.append(title);
            const related = episodes.filter((e) => note.links.includes(e.id)).map((e) => stamp(e.at));
            for (const line of [
              r.user && note.summary,
              note.cues && '可能想起的情境　' + note.cues,
              related.length && '关联经历　' + related.join('、'),
              note.impression && '暂时的印象，可能有误　' + note.impression,
            ]) {
              if (!line) continue;
              const p = document.createElement('p');
              p.className = 'capture';
              p.textContent = String(line);
              details.append(p);
            }
            event.append(details);
          }
          item.append(event);
        }
        const actions = document.createElement('div');
        actions.className = 'memory-actions';
        const forget = button('忘掉这段经历', () => {
          const confirm = button('确认忘掉', () => void send('forget-topic', { id: latest.topic, version: latest.id }));
          confirm.classList.add('forget');
          const notice = document.createElement('span');
          notice.className = 'capture';
          notice.textContent = '一起删除由此自动记录的条目，保留你明确保存的记忆。';
          actions.replaceChildren(notice, button('取消', render), confirm);
        });
        actions.append(forget);
        item.append(actions);
        list.append(item);
      }
      feedback.textContent = groups.size
        ? '显示 ' + list.childElementCount + ' / ' + groups.size + ' 个话题'
        : '还没有近期经历。';
      return;
    }
    const rows = entries.filter((e) =>
      (e.content + ' ' + e.evidence + ' ' + labels[e.kind]).toLowerCase().includes(query),
    );
    feedback.textContent = entries.length ? '显示 ' + rows.length + ' / ' + entries.length + ' 条' : '还没有长期记忆。';
    for (const row of rows) {
      const item = document.createElement('article');
      item.className = 'memory-item';
      const meta = document.createElement('span');
      meta.className = 'capture';
      meta.textContent = [
        labels[row.kind],
        row.origin === 'observed' ? '自动记录' : '你已确认',
        new Date(row.updated).toLocaleDateString('zh-CN'),
      ].join(' · ');
      const body = document.createElement('p');
      body.textContent = row.content;
      const source = document.createElement('p');
      source.className = 'capture';
      if (row.content !== row.evidence) source.textContent = '原话  “' + row.evidence + '”';
      const actions = document.createElement('div');
      actions.className = 'memory-actions';
      const edit = button('编辑', () => {
        const field = document.createElement('textarea');
        field.value = row.content;
        field.rows = 3;
        field.maxLength = row.kind === 'address' ? 24 : 500;
        field.setAttribute('aria-label', '记忆内容');
        body.replaceWith(field);
        actions.replaceChildren(
          button('保存', () => void send('edit', row, field.value)),
          button('取消', render),
        );
        field.focus();
      });
      const forget = button('忘掉', () => {
        const confirm = button('确认忘掉', () => void send('forget', row));
        confirm.classList.add('forget');
        actions.replaceChildren(button('取消', render), confirm);
      });
      actions.append(edit, forget);
      item.append(meta, body);
      if (source.textContent) item.append(source);
      item.append(actions);
      list.append(item);
    }
  }

  function select(value: boolean) {
    recent = value;
    recentTab.setAttribute('aria-pressed', String(recent));
    profileTab.setAttribute('aria-pressed', String(!recent));
    hint.textContent = recent ? recentHint : '可编辑或忘掉本地记忆。已有对话及 DSH 存档仍会保留。';
    list.replaceChildren();
    filter.value = '';
    void send('list');
  }
  recentTab.onclick = () => select(true);
  profileTab.onclick = () => select(false);
  filter.oninput = render;
  refresh.onclick = () => void send('list');
  panel.ontoggle = () => {
    if (panel.open) void send('list');
  };
  settings.addEventListener('close', () => {
    panel.open = false;
    filter.value = '';
    entries = [];
    episodes = [];
    list.replaceChildren();
  });
}
