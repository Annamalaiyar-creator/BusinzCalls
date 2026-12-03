const SAMPLE_MS = 20;

/**
 * Remembers when the microphone last carried sound above the room's noise.
 * Recognised words arrive some time after they're spoken, so this is the
 * closer measure of when the caller stopped. Audio is only measured here:
 * nothing is recorded or sent.
 */
export class MicLevel {
  lastLoudAt = 0;
  private closed = false;
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  /** Best effort: without it, timing falls back to when words arrived. */
  async open() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, autoGainControl: false },
      });
      if (this.closed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      this.context = new AudioContext();
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 1024;
      this.context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      let floor = 0.005;
      this.timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const s of samples) sum += s * s;
        const level = Math.sqrt(sum / samples.length);
        // Falls to a quieter room at once, rises to a louder one slowly.
        floor = level < floor ? level : floor + (level - floor) * 0.005;
        if (level > Math.max(0.008, floor * 3))
          this.lastLoudAt = performance.now();
      }, SAMPLE_MS);
    } catch {
      this.close();
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.context?.close().catch(() => {});
    this.context = null;
  }
}
