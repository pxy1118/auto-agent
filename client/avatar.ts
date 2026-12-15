import type { ActingSample } from '../shared/acting.js';
import type { AvatarFrame } from '../shared/avatar.js';
import type { AvatarLook } from '../shared/appearance.js';
import type { ConversationEvent } from '../shared/protocol.js';

function loadCore() {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/live2d/core.js';
    script.onload = () => resolve();
    script.onerror = () => reject(Error('Cubism 运行时未加载。'));
    document.head.append(script);
  });
}

type ActionPreview = { id:string; label:string; added:boolean; variants:string[] };

function setupPreviews(avatar: { previews:ActionPreview[]; preview(id:string, variant:number):boolean }) {
  const panel = document.querySelector<HTMLDetailsElement>('#acting-preview');
  if (!panel || !avatar.previews?.length) return;
  const actions = panel.querySelector<HTMLSelectElement>('#acting-name')!;
  const versions = panel.querySelector<HTMLSelectElement>('#acting-variant')!;
  const note = panel.querySelector<HTMLElement>('#acting-note')!;
  const hint = note.textContent;
  for (const added of [true, false]) {
    const group = document.createElement('optgroup');
    group.label = added ? '新增动作' : '经典动作';
    for (const action of avatar.previews.filter(a => a.added === added)) group.append(new Option(action.label,action.id));
    actions.append(group);
  }
  const select = () => {
    const action = avatar.previews.find(a => a.id === actions.value)!;
    versions.replaceChildren(...action.variants.map((label,i) => new Option('ABC'[i]+' · '+label, String(i))));
    note.textContent = hint;
  };
  actions.addEventListener('change',select);
  select();
  panel.querySelector('#acting-play')!.addEventListener('click', () => {
    if (!avatar.preview(actions.value, Number(versions.value))) {
      note.textContent = '正在对话，请等这轮回复结束再预览。';
      return;
    }
    note.textContent = hint;
    panel.closest('dialog')?.close();
  });
  panel.hidden = false;
}

export async function showAvatar(stage: HTMLElement, clock: () => AvatarFrame | undefined,
  report: (sample: ActingSample) => void): Promise<{ receive(event: ConversationEvent): void; look(): AvatarLook } | undefined> {
  const canvas = stage.querySelector<HTMLCanvasElement>('#avatar-canvas')!;
  const status = stage.querySelector<HTMLElement>('#avatar-status')!;
  const credit = document.getElementById('avatar-credit');
  try {
    const response = await fetch('/live2d/manifest.json', { signal: AbortSignal.timeout(4000) });
    if (response.status === 404) return;
    if (!response.ok) throw Error('角色资源未就绪。');
    const manifest = await response.json();
    status.hidden = false;
    status.textContent = '正在加载角色';
    const rendererUrl = '/live2d/renderer.js';
    const [renderer] = await Promise.all([import(rendererUrl), loadCore()]);
    const avatar = await renderer.mountLive2D(canvas, manifest, clock, (message: string) => { status.textContent = message; }, report);
    canvas.hidden = false;
    stage.dataset.avatar = 'ready';
    stage.querySelector('.avatar-fallback')?.setAttribute('hidden', '');
    status.hidden = true;
    if (credit) credit.hidden = false;
    setupPreviews(avatar);
    return avatar;
  } catch (error) {
    status.hidden = false;
    status.textContent = '角色暂不可用';
    status.title = error instanceof Error ? error.message : String(error);
    stage.dataset.avatar = 'unavailable';
  }
}
