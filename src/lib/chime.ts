/** Two quiet notes: rising when listening starts, falling when it stops. */
export function chime(out: AudioContext, kind: "start" | "stop"): void {
  void out.resume(); // suspended while the app rests
  (kind === "start" ? [660, 880] : [880, 660]).forEach((hz, i) => {
    const at = out.currentTime + i * 0.07;
    const tone = out.createOscillator();
    const volume = out.createGain();
    tone.frequency.value = hz;
    volume.gain.setValueAtTime(0.04, at);
    volume.gain.exponentialRampToValueAtTime(0.001, at + 0.09);
    tone.connect(volume).connect(out.destination);
    tone.start(at);
    tone.stop(at + 0.09);
  });
}
