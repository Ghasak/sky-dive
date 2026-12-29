import { fastSteps } from "../engine/fast";
import { useEffect, useRef, useState } from "react";
import type { AgentEvent, ShellEvent } from "../shared/types.js";
import { chime } from "./lib/chime.js";
import { isEcho, isFiller, isStop, Listener, rmsOf, SentenceSplitter } from "./lib/speech.js";
import type { Phase, Session } from "./session.js";

type Actions = Pick<Session, "send" | "stop" | "resume" | "toggleMode" | "toggleMute" | "dismissError">;
/** `open`: the microphone is open, muted or not. */
type View = Omit<Session, keyof Actions> & { open: boolean };

const FIRST: View = {
  phase: "starting",
  mode: "voice",
  muted: false,
  open: false,
  level: 0,
  heard: "",
  answer: "",
  action: "",
  error: null,
  missing: [],
};

/** How long the microphone waits for the user before it closes. */
const FOLLOW_UP_MS = 8000;

/** Made once, without the device, so that opening the microphone only has to open the device. */
async function prepareInput() {
  const context = new AudioContext({ sampleRate: 16_000 });
  void context.suspend();
  await context.audioWorklet.addModule("./mic-worklet.js");
  const node = new AudioWorkletNode(context, "mic-frames");
  node.connect(context.destination);
  return { context, node };
}

/** Not for closing and quitting: "close the window" may go on with "of Calculator". */
const isSimple = (text: string) => fastSteps(text)?.steps.every((s) => s.name !== "window") ?? false;

const reason = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (Error: )?/, "");

/** Everything that changes over time lives here; React only gets copies of `view`. */
class Controller implements Actions {
  private view: View = { ...FIRST };
  private alive = true;
  private visible = false; // until the shell says "opened": a start at login stays hidden
  private awake = false; // the user called, so the microphone should be open
  private told = false; // what the shell last heard from listening()
  private until = 0; // the microphone closes after this, when nothing goes on
  private doze: ReturnType<typeof setTimeout> | undefined;
  private parakeet = "loading";
  private problem = "";

  private run = 0; // the request whose events we show
  private asked = 0; // the newest request
  private readonly pending = new Set<number>(); // spoken, and not yet "accepted" or "ignored"
  private running = false;
  private acted = false;
  private paused = false;
  private aloud = false;
  private splitter = new SentenceSplitter();

  private micTurn = 0;
  private micOpen = false;
  private micFailed = false;
  private input: ReturnType<typeof prepareInput> | null = null;
  private closeInput: (() => void) | null = null;
  private track: MediaStreamTrack | null = null;
  private listener: Listener | null = null;
  private micLevel = 0;
  private hearing = false; // the user talks, so our own speech waits
  private ownVoice = false;

  private readonly out = new AudioContext();
  private readonly meter = this.out.createAnalyser();
  private readonly samples = new Float32Array(this.meter.fftSize);
  private queue: Promise<AudioBuffer | null>[] = [];
  private source: AudioBufferSourceNode | null = null;
  private fetching = false;
  private epoch = 0;
  private spoken = "";
  private spokeAt = -Infinity;

  private poll: ReturnType<typeof setTimeout> | undefined;
  private tick: ReturnType<typeof setInterval> | undefined;
  private readonly off: () => void;

  constructor(private readonly publish: (view: View) => void) {
    this.meter.connect(this.out.destination);
    this.off = window.sky.onShell((e) => this.shell(e));
    window.sky.listening(false); // the shell now knows that this page hears its events
    void this.check();
    void this.prepare().catch(() => {}); // openMic reports the error
  }

  dispose(): void {
    this.alive = false;
    this.off();
    this.closeMic();
    this.stopSpeech();
    clearTimeout(this.poll);
    clearTimeout(this.doze);
    clearInterval(this.tick);
    void this.input?.then(({ context }) => context.close()).catch(() => {});
    void this.out.close();
  }

  send = (text: string): void => {
    this.listener?.forget();
    this.ask(text.trim(), false);
  };

  /** A typed task starts at once. A spoken one changes nothing until it is "accepted": it may not be for us. */
  private ask(text: string, voice: boolean): void {
    if (!text) return;
    const id = ++this.asked;
    if (voice) this.pending.add(id);
    else {
      this.begin(id);
      this.set({ heard: "" });
    }
    this.render();
    let fresh = false;
    const current = () => this.alive && id === this.run;
    const finish = (patch: Partial<View> = {}) => {
      // It ended before its first event, so it never started.
      if (this.pending.delete(id)) return this.drop(text, patch);
      if (!current() || !this.running) return;
      this.running = false;
      this.stayAwake();
      this.splitter.flush().forEach((s) => this.say(s));
      this.set({ ...this.doneHearing(), action: "", ...patch });
    };
    const onEvent = (e: AgentEvent) => {
      if (!this.alive) return;
      if (e.type === "ignored" || (e.type === "cancelled" && this.pending.has(id))) return finish();
      if (this.pending.delete(id) && id > this.run) this.begin(id);
      if (!current() || e.type === "accepted") return;
      if (e.type === "delta") {
        const answer = (fresh ? "" : this.view.answer) + e.text;
        fresh = false;
        this.splitter.push(e.text).forEach((s) => this.say(s));
        this.set({ ...this.doneHearing(), answer });
      } else if (e.type === "action") {
        fresh = this.acted = true;
        if (!this.pending.size) this.listener?.forget(); // else the newest words may still go on
        this.splitter.flush().forEach((s) => this.say(s));
        this.set({ ...this.doneHearing(), action: e.text });
      } else if (e.type === "done") {
        finish();
      } else if (e.type === "error") {
        finish({ error: e.message });
      } else {
        // Not stopped or replaced by us, or `run` would have moved on: Esc twice. A newer request is no pause.
        this.paused = !this.pending.size;
        this.stopSpeech();
        this.splitter = new SentenceSplitter();
        finish();
      }
    };
    window.sky.run(text, voice, onEvent).then(
      () => finish(),
      (e) => finish({ error: reason(e) }),
    );
  }

  /** Shows request `id` from now on. */
  private begin(id: number): void {
    this.run = id;
    this.stopSpeech();
    this.running = true;
    this.acted = this.paused = false;
    this.aloud = this.view.mode === "voice";
    this.splitter = new SentenceSplitter();
    this.set({ answer: "", action: "", error: null });
  }

  /** The words were not for us: go on as if nothing was said. */
  private drop(text: string, patch: Partial<View>): void {
    this.set({ ...patch, ...(this.view.heard === text && { heard: "" }) });
    void this.play();
  }

  /** Clears the caption of the last instruction, but not the one the user is saying now. */
  private doneHearing(): Partial<View> {
    return this.hearing || this.pending.size ? {} : { heard: "" };
  }

  stop = (): void => {
    if (this.running) this.paused = true;
    this.run = ++this.asked; // nothing asked before this counts any more
    this.pending.clear();
    this.running = false;
    this.stayAwake();
    this.stopSpeech();
    this.listener?.forget(true);
    void window.sky.stopAgent();
    chime(this.out, "stop");
    this.set({ heard: "", action: "" });
  };

  resume = (): void => {
    if (this.paused) this.send("Continue the task you were doing.");
  };

  toggleMode = (): void => {
    const mode = this.paused || this.view.mode === "typing" ? "voice" : "typing";
    if (mode === "typing") {
      this.aloud = false;
      this.stopSpeech();
      this.set({ mode });
      this.syncMic();
    } else {
      this.set({ mode });
      this.wake();
    }
    this.resume();
  };

  toggleMute = (): void => {
    if (!this.track) return this.wake(); // the microphone is closed, so the button opens it
    const muted = !this.view.muted;
    this.track.enabled = !muted;
    this.stayAwake();
    this.set({ muted });
  };

  dismissError = (): void => this.set({ error: null });

  private shell(e: ShellEvent): void {
    if (e === "stop") return this.stop();
    if (e === "toggle-mode") return this.toggleMode();
    if (e === "quiet") {
      this.stopSpeech();
      return this.render();
    }
    // Typing mode has no microphone to open again, so there the shortcut hides, as before.
    if (e === "listen") return this.view.mode === "typing" ? window.sky.hide() : this.wake();
    this.visible = e === "opened";
    if (this.visible) {
      if (this.view.error === this.problem) this.set({ error: null });
      this.problem = "";
      void this.check();
      this.wake();
    } else {
      this.awake = this.aloud = false;
      this.stopSpeech();
      this.syncMic();
    }
  }

  private wake(): void {
    this.awake = true;
    if (this.micFailed) this.micOpen = this.micFailed = false; // try again
    if (this.track) this.track.enabled = true;
    this.stayAwake();
    this.set({ muted: false });
    this.syncMic();
  }

  /** The user gets the full follow-up time again. Noise alone never does this. */
  private stayAwake(): void {
    this.until = performance.now() + FOLLOW_UP_MS;
  }

  private sleep(): void {
    this.awake = false;
    this.syncMic();
    this.set({ muted: false });
  }

  private async check(): Promise<void> {
    clearTimeout(this.poll);
    let missing = this.view.missing;
    let problem = "";
    try {
      const s = await window.sky.status();
      this.parakeet = s.parakeet;
      problem = [s.parakeet, s.brain].find((p) => p !== "ready" && p !== "loading") ?? "";
      missing = [...(s.accessibility ? [] : ["accessibility" as const]), ...(s.screen ? [] : ["screen" as const])];
    } catch (e) {
      problem = reason(e);
    }
    if (!this.alive) return;
    clearTimeout(this.poll); // another check may have started while this one waited
    const loading = this.parakeet === "loading";
    if (loading || (this.visible && missing.length)) this.poll = setTimeout(() => void this.check(), loading ? 500 : 2000);
    // Show a problem once, so a dismissed error stays away.
    let { error } = this.view;
    if (problem !== this.problem) error = problem || (error === this.problem ? null : error);
    this.problem = problem;
    const same = missing.join() === this.view.missing.join();
    this.set({ missing: same ? this.view.missing : missing, error });
    this.syncMic();
  }

  private syncMic(): void {
    const wanted = this.visible && this.awake && this.view.mode === "voice";
    // Also true while Parakeet loads or the device opens: the shortcut then hides.
    if (wanted !== this.told) window.sky.listening((this.told = wanted));
    const open = wanted && this.parakeet === "ready";
    if (open && !this.micOpen) void this.openMic();
    else if (!open && this.micOpen) {
      this.closeMic();
      chime(this.out, "stop");
      this.set({ heard: "" });
    }
  }

  private prepare(): ReturnType<typeof prepareInput> {
    return (this.input ??= prepareInput().catch((e) => {
      this.input = null;
      throw e;
    }));
  }

  private async openMic(): Promise<void> {
    const turn = ++this.micTurn;
    this.micOpen = true;
    let stream: MediaStream | null = null;
    const release = () => stream?.getTracks().forEach((t) => t.stop());
    try {
      if (!(await window.sky.requestMic()))
        throw new Error("Allow the microphone for sky-dive in System Settings, Privacy & Security.");
      const { context, node } = await this.prepare();
      if (turn !== this.micTurn) return;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (turn !== this.micTurn) return release();
      const source = context.createMediaStreamSource(stream);
      const listener = this.listen(() => turn === this.micTurn);
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        if (turn !== this.micTurn) return;
        this.micLevel = rmsOf(data);
        listener.push(data, this.source !== null);
      };
      source.connect(node);
      void context.resume();
      this.listener = listener;
      this.closeInput = () => {
        source.disconnect();
        release();
        void context.suspend();
      };
      this.track = stream.getAudioTracks()[0]!;
      this.track.enabled = !this.view.muted;
      this.track.onended = () => {
        this.closeMic();
        this.syncMic();
        void this.play();
      };
      this.stayAwake();
      chime(this.out, "start");
      this.render();
    } catch (e) {
      release();
      // `micOpen` stays true, so only a new call from the user tries again.
      if (turn !== this.micTurn) return;
      this.micFailed = true;
      this.set({ error: `The microphone did not start: ${reason(e)}` });
    }
  }

  private closeMic(): void {
    this.micTurn++;
    this.micOpen = this.hearing = false;
    this.micLevel = 0;
    this.closeInput?.();
    this.closeInput = this.track = this.listener = null;
  }

  private listen(current: () => boolean): Listener {
    const listener: Listener = new Listener((pcm) => window.sky.transcribe(pcm), {
      start: () => {
        this.hearing = true;
        this.ownVoice = this.source !== null || performance.now() - this.spokeAt < 1000;
        this.silence();
        this.set({ heard: "" });
      },
      partial: (heard) => {
        if (current()) this.set({ heard });
      },
      final: (text, said) => {
        if (!current()) return;
        this.hearing = listener.speaking; // the user may have gone on while we transcribed
        if (isStop(said)) return this.stop();
        if (!isFiller(said) && !(this.ownVoice && isEcho(said, this.spoken))) {
          this.set({ heard: text });
          return this.ask(text, true);
        }
        this.set({ heard: "" });
        void this.play();
      },
      error: (e) => {
        if (!current()) return;
        this.hearing = listener.speaking;
        this.set({ heard: "", error: reason(e) });
        void this.play();
      },
    }, isSimple);
    return listener;
  }

  private say(sentence: string): void {
    if (!this.aloud) return;
    const epoch = this.epoch;
    this.spoken = `${this.spoken} ${sentence}`.slice(-2000);
    this.queue.push(
      window.sky
        .speak(sentence)
        .then((wav) => (wav.byteLength ? this.out.decodeAudioData(wav) : null))
        .catch((e) => {
          if (this.alive && epoch === this.epoch) this.set({ error: reason(e) });
          return null;
        }),
    );
    void this.play();
  }

  private async play(): Promise<void> {
    // Speech also waits while we do not know if the newest words replace it.
    if (this.source || this.fetching || this.hearing || this.pending.size || !this.queue.length) return this.render();
    const epoch = this.epoch;
    this.fetching = true;
    this.render();
    const buffer = await this.queue[0]!;
    if (epoch !== this.epoch) return;
    this.fetching = false;
    if (this.hearing || this.pending.size) return;
    this.queue.shift();
    if (!buffer) return this.play();
    const source = this.out.createBufferSource();
    source.buffer = buffer;
    source.connect(this.meter);
    source.onended = () => {
      if (this.source !== source) return;
      this.source = null;
      this.spokeAt = performance.now();
      this.stayAwake();
      void this.play();
    };
    this.source = source;
    this.listener?.forget();
    void this.out.resume();
    source.start();
    this.render();
  }

  /** Cuts the sentence that plays now and keeps the ones that wait. */
  private silence(): void {
    if (!this.source) return;
    this.source.stop();
    this.source = null;
    this.spokeAt = performance.now();
  }

  private stopSpeech(): void {
    this.epoch++;
    this.queue = [];
    this.fetching = false;
    this.silence();
  }

  private measure(): void {
    let rms = 0;
    if (this.source) {
      this.meter.getFloatTimeDomainData(this.samples);
      rms = rmsOf(this.samples);
    } else if (this.view.phase === "listening") rms = this.micLevel;
    // Coarse steps, so a quiet room causes no renders.
    this.set({ level: Math.round(Math.min(1, rms * 6) * 20) / 20 });
  }

  private phase(): Phase {
    if (this.parakeet === "loading") return "starting";
    if (this.hearing) return "listening";
    if (this.source || this.queue.length) return "speaking";
    if (this.running) return this.acted ? "working" : "thinking";
    if (this.pending.size) return "thinking";
    if (this.paused) return "paused";
    return this.view.mode === "typing" || this.view.muted || !this.track ? "ready" : "listening";
  }

  private render(): void {
    this.set({});
  }

  /** After every change: meter only while there is sound, and close what nothing uses. */
  private watch(view: View): void {
    if (this.source || (this.track && !view.muted)) this.tick ??= setInterval(() => this.measure(), 50);
    else {
      clearInterval(this.tick);
      this.tick = undefined;
      view.level = 0;
    }
    clearTimeout(this.doze);
    if (this.hearing || this.running || this.pending.size || this.source || this.queue.length) return;
    this.doze = this.track
      ? setTimeout(() => this.sleep(), Math.max(0, this.until - performance.now()))
      : // A running output keeps the audio device, and so the Mac, awake. The last chime ends first.
        setTimeout(() => void this.out.suspend(), 500);
  }

  private set(patch: Partial<View>): void {
    if (!this.alive) return;
    const next = { ...this.view, ...patch };
    this.view = next;
    next.phase = this.phase();
    next.open = this.track !== null;
    this.watch(next);
    const keys = Object.keys(next) as (keyof View)[];
    if (keys.every((k) => next[k] === this.shown[k])) return;
    this.shown = { ...next };
    this.publish(this.shown);
  }

  private shown: View = FIRST;
}

export function useSession(): Session & { open: boolean } {
  const [view, setView] = useState(FIRST);
  const controller = useRef<Controller | null>(null);
  const [actions] = useState<Actions>(() => ({
    send: (text) => controller.current?.send(text),
    stop: () => controller.current?.stop(),
    resume: () => controller.current?.resume(),
    toggleMode: () => controller.current?.toggleMode(),
    toggleMute: () => controller.current?.toggleMute(),
    dismissError: () => controller.current?.dismissError(),
  }));
  useEffect(() => {
    const c = new Controller(setView);
    controller.current = c;
    return () => c.dispose();
  }, []);
  return { ...view, ...actions };
}
