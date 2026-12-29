// Sends 32 ms microphone frames (512 samples at 16 kHz) to the app.
class MicFrames extends AudioWorkletProcessor {
  frame = new Float32Array(512);
  used = 0;
  process([input]) {
    const samples = input[0];
    if (samples) {
      for (const s of samples) {
        this.frame[this.used++] = s;
        if (this.used === 512) {
          this.port.postMessage(this.frame);
          this.frame = new Float32Array(512);
          this.used = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("mic-frames", MicFrames);
