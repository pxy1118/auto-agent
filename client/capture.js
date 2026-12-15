class ConversationCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.outputRate = 16000;
    this.inputPerOutput = sampleRate / this.outputRate;
    this.remaining = this.inputPerOutput;
    this.mic = 0;
    this.ref = 0;
    this.peak = 0;
    this.refPeak = 0;
    this.count = 0;
    this.frame = new Int16Array(640);
  }

  pcm(value) { return Math.round(Math.max(-1, Math.min(0.999969, value)) * 32768); }

  process(inputs, outputs) {
    const mic = inputs[0]?.[0];
    const reference = inputs[1]?.[0];
    const count = mic?.length ?? reference?.length ?? outputs[0]?.[0]?.length ?? 0;
    for (let index = 0; index < count; index++) {
      let available = 1;
      const ref = reference?.[index] ?? 0;
      while (available > 1e-8) {
        const weight = Math.min(available, this.remaining);
        this.mic += (mic?.[index] ?? 0) * weight;
        this.ref += ref * weight;
        available -= weight;
        this.remaining -= weight;
        if (this.remaining > 1e-8) continue;
        const sample = this.mic / this.inputPerOutput;
        const echo = this.ref / this.inputPerOutput;
        this.frame[this.count] = this.pcm(sample);
        this.frame[320 + this.count++] = this.pcm(echo);
        this.peak = Math.max(this.peak, Math.abs(sample));
        this.refPeak = Math.max(this.refPeak, Math.abs(echo));
        this.remaining = this.inputPerOutput;
        this.mic = 0;
        this.ref = 0;
        if (this.count === 320) {
          const buffer = this.refPeak > 0.0005 ? this.frame.buffer : this.frame.slice(0, 320).buffer;
          this.port.postMessage({ buffer, peak: this.peak }, [buffer]);
          this.frame = new Int16Array(640);
          this.count = this.peak = this.refPeak = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('conversation-capture', ConversationCapture);
