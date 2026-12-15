type AudioDevice = Pick<MediaDeviceInfo, 'kind' | 'label' | 'deviceId' | 'groupId'>;
type AudioKind = 'audioinput' | 'audiooutput';
type RoutedContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };
export type AudioRoute = { microphone: string; speaker: string; echoCancellation: boolean; listening: boolean };

export const microphoneOptions: MediaTrackConstraints = {
  channelCount: { ideal: 1 }, echoCancellation: { ideal: true },
  noiseSuppression: { ideal: true }, autoGainControl: { ideal: false },
};

const headset = /headset|headphones?|hands[ -]?free|earphones?|earbuds?|airpods|耳机|头戴|免提/u;
const external = /\busb\b|bluetooth|蓝牙/u;
const alias = (device: AudioDevice) => !device.deviceId || ['default', 'communications'].includes(device.deviceId);
const label = (device: AudioDevice) => device.label.normalize('NFKC').toLowerCase()
  .replace(/^(?:default|communications|默认|通信)\s*[-–—:：]\s*/u, '').trim();
const group = (a: AudioDevice, b: AudioDevice) => !!a.groupId && a.groupId === b.groupId;

function endpointName(device: AudioDevice) {
  // Windows can give Bluetooth stereo and hands-free separate group IDs.
  const name = label(device);
  const opening = name.indexOf('(');
  return (opening >= 0 && name.endsWith(')') ? name.slice(opening + 1, -1) : name)
    .replace(/hands[ -]?free(?: ag audio)?|stereo|headphones?|headset|earphones?|microphone|耳机|麦克风/gu, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function systemDefault(devices: readonly AudioDevice[], kind: AudioKind) {
  const entries = devices.filter(device => device.kind === kind);
  const current = entries.find(device => device.deviceId === 'default');
  if (!current) return entries.find(device => !alias(device));
  return entries.find(device => !alias(device) && group(device, current) && label(device) === label(current)) ??
    entries.find(device => !alias(device) && label(device) === label(current)) ?? current;
}

export function chooseAudioRoute(devices: readonly AudioDevice[]) {
  const defaultInput = systemDefault(devices, 'audioinput');
  const defaultOutput = systemDefault(devices, 'audiooutput');
  const microphones = devices.filter(device => device.kind === 'audioinput' && !alias(device));
  const outputs = devices.filter(device => device.kind === 'audiooutput' && !alias(device));
  const choices = outputs.map(output => {
    const name = endpointName(output);
    const grouped = microphones.filter(input => group(input, output));
    const paired = grouped.find(input => headset.test(label(input))) ?? grouped[0] ?? (name.length >= 4
      ? microphones.find(input => endpointName(input) === name && headset.test(label(input) + ' ' + label(output))) : undefined);
    const names = label(output) + (paired ? ' ' + label(paired) : '');
    if (!headset.test(names) && !(paired && external.test(names))) return;
    const score = (paired ? 8 : 0) + (paired && group(paired, output) ? 4 : 0) +
      (output.deviceId === defaultOutput?.deviceId ? 2 : 0) + (paired && paired.deviceId === defaultInput?.deviceId ? 1 : 0);
    return { output, paired, score };
  }).filter(choice => choice !== undefined).sort((a, b) => b.score - a.score);
  const chosen = choices[0];
  return { input: chosen?.paired ?? defaultInput, output: chosen?.output ?? defaultOutput,
    sinkId: chosen?.output.deviceId ?? '', defaultOutput };
}

export class AudioRouteController {
  private input?: { track: MediaStreamTrack; source: MediaStreamAudioSourceNode; stream: MediaStream; routeKey?: string };
  private sink = '';
  private timer?: number;
  private poll?: number;
  private closed = false;
  private refreshing = false;
  private needsRefresh = false;
  private output = '跟随系统默认';
  private readonly media = navigator.mediaDevices;

  constructor(private readonly context: RoutedContext, private readonly capture: AudioWorkletNode,
    private readonly changed: (state: AudioRoute) => void) {}

  async start(stream: MediaStream) {
    this.attach(stream);
    this.media.addEventListener('devicechange', this.schedule);
    // Recheck defaults when a driver's hot-plug notification is absent or delayed.
    this.poll = window.setInterval(this.schedule, 2500);
    await this.refresh();
  }

  private schedule = () => {
    window.clearTimeout(this.timer);
    if (!this.closed) this.timer = window.setTimeout(() => void this.refresh(), 180);
  };

  private async refresh() {
    if (this.closed) return;
    if (this.refreshing) { this.needsRefresh = true; return; }
    this.refreshing = true;
    try {
      do {
        this.needsRefresh = false;
        const devices = await this.media.enumerateDevices();
        if (this.closed) return;
        const route = chooseAudioRoute(devices);
        await Promise.all([this.switchInput(route.input), this.switchOutput(route)]);
        if (!this.closed) this.report();
      } while (this.needsRefresh && !this.closed);
    } catch {
      if (!this.closed) this.report();
    } finally {
      this.refreshing = false;
    }
  }

  private attach(stream: MediaStream, routeKey?: string) {
    const track = stream.getAudioTracks()[0];
    if (this.closed || !track) {
      for (const candidate of stream.getTracks()) candidate.stop();
      return;
    }
    const source = this.context.createMediaStreamSource(stream);
    source.connect(this.capture, 0, 0);
    this.releaseInput();
    this.input = { track, source, stream, routeKey };
    track.onended = () => { this.report(); this.schedule(); };
  }

  private async switchInput(device?: AudioDevice) {
    const current = this.input;
    const live = current?.track.readyState === 'live';
    const routeKey = device && [device.deviceId, device.groupId, label(device)].join('|');
    const id = current?.track.getSettings().deviceId;
    if (live && (!device || current.routeKey === routeKey || (!current.routeKey && id === device.deviceId))) return;
    try {
      const specific = device?.deviceId && device.deviceId !== 'default';
      this.attach(await this.media.getUserMedia({
        audio: specific ? { ...microphoneOptions, deviceId: { exact: device.deviceId } } : microphoneOptions,
      }), routeKey);
    } catch {
      if (this.input?.track.readyState === 'live' || this.closed || !device?.deviceId || device.deviceId === 'default') return;
      this.attach(await this.media.getUserMedia({ audio: microphoneOptions }));
    }
  }

  private async switchOutput(route: ReturnType<typeof chooseAudioRoute>) {
    if (this.context.setSinkId && route.sinkId !== this.sink) {
      try {
        await this.context.setSinkId(route.sinkId);
        this.sink = route.sinkId;
      } catch {
        if (this.closed) return;
        await this.context.setSinkId('').then(() => { this.sink = ''; }).catch(() => {});
      }
    }
    this.output = (this.sink ? route.output?.label : route.defaultOutput?.label) || '跟随系统默认';
  }

  private report() {
    const track = this.input?.track;
    const listening = track?.readyState === 'live';
    this.changed({ microphone: listening ? track.label || '系统麦克风' : '等待麦克风',
      speaker: this.output, echoCancellation: !!listening && track.getSettings().echoCancellation === true,
      listening: !!listening });
  }

  private releaseInput() {
    if (!this.input) return;
    const { track, source, stream } = this.input;
    track.onended = null;
    source.disconnect();
    for (const part of stream.getTracks()) part.stop();
    this.input = undefined;
  }

  close() {
    this.closed = true;
    window.clearTimeout(this.timer);
    window.clearInterval(this.poll);
    this.media.removeEventListener('devicechange', this.schedule);
    this.releaseInput();
  }
}
