import type { Display, SightStatus, SightSettings, SightCounts } from '../shared/sight.js';
export function mountSight(send: (config?: SightSettings) => void) {
  const el = <T extends HTMLElement>(name: string) => document.getElementById('sight' + name)! as T;
  const panel = el<HTMLDetailsElement>('');
  const displays = el<HTMLSelectElement>('-display');
  const enable = el<HTMLInputElement>('-enable'),
    auto = el<HTMLInputElement>('-auto'),
    speak = el<HTMLInputElement>('-speak');
  const pause = el<HTMLButtonElement>('-pause'),
    stop = el<HTMLButtonElement>('-stop'),
    off = el<HTMLButtonElement>('-off');
  const state = el('-state'),
    usage = el('-usage');
  let paused = false;
  const config = () => ({ display: displays.value, auto: auto.checked, speak: auto.checked && speak.checked });
  const paint = () => {
    speak.disabled = !auto.checked;
    pause.disabled = stop.disabled = off.hidden = !enable.checked;
    pause.textContent = paused ? '恢复观察' : '暂停观察';
    off.textContent = paused ? '已暂停 · 停止' : '停止看屏';
    displays.disabled = enable.checked;
  };
  function reset() {
    paused = enable.checked = auto.checked = speak.checked = false;
    paint();
    state.textContent = '未开启';
  }
  function update() {
    paint();
    if (!enable.checked || paused) {
      send();
      state.textContent = paused ? '已暂停' : '已停止';
      return;
    }
    state.textContent = '正在连接显示器…';
    send(config());
  }
  panel.ontoggle = async () => {
    if (!panel.open || enable.checked) return;
    enable.disabled = true;
    try {
      const res = await fetch('/api/displays', { method: 'POST' });
      const rows: Display[] = await res.json();
      if (!rows.length) throw Error();
      displays.replaceChildren(
        ...rows.map(
          (d, i) => new Option((d.primary ? '主屏' : '显示器 ' + (i + 1)) + '  ·  ' + d.width + ' × ' + d.height, d.id),
        ),
      );
      enable.disabled = false;
    } catch {
      displays.replaceChildren(new Option('显示器不可用，请解锁桌面后重试', ''));
    }
  };
  stop.onclick = off.onclick = () => {
    reset();
    send();
  };
  enable.onchange = () => {
    paused = false;
    update();
  };
  auto.onchange = () => {
    if (!auto.checked) speak.checked = false;
    paint();
    if (enable.checked) update();
  };
  speak.onchange = () => {
    if (enable.checked) update();
  };
  pause.onclick = () => {
    paused = !paused;
    update();
  };
  const line = (c: SightCounts) =>
    c.looks + ' 次观察 · ' + c.images + ' 张图 · ' + c.requests + ' 次请求 · ' + c.tokens + ' Token';
  return {
    reset: () => {
      reset();
      usage.textContent = '';
    },
    status: (s: SightStatus) => {
      if (!s.settings && !paused) reset();
      state.textContent = paused ? '已暂停，已清除画面' : s.message;
      if (!paused && s.settings) off.textContent = s.busy ? '观察中 · 停止' : '停止看屏';
      usage.textContent = [
        '受邀　' + line(s.manual),
        '自主　' + line(s.automatic),
        '后台近一小时剩余 ' + s.left.images + ' 张图、' + s.left.requests + ' 次请求',
        '仅统计视觉请求中模型报告的用量。',
        ...s.recent.map(
          (r) =>
            new Date(r.at).toLocaleTimeString('zh-CN', { hour12: false }) +
            ' ' +
            (r.automatic ? '自主' : '受邀') +
            ' · ' +
            r.images +
            ' 图 · ' +
            r.requests +
            ' 请求 · ' +
            r.tokens +
            ' Token',
        ),
      ]
        .filter(Boolean)
        .join('\n');
    },
  };
}
