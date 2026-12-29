export const FRAME_MS = 32;

/** Speech ends when it falls below this part of the speaker's own loudness, so people further away do not keep it going. */
const FAR = 0.4;
/** The same for a start. Lower, because the next sentence may be softer. */
const FAR_START = 0.3;
/** The speaker may move away from the microphone: what we know of the voice fades to half in about 7 s. */
const FADE = 0.997;

/** Finds the start and end of speech from loudness. It learns the room noise and the speaker's voice by itself. */
export class SpeechDetector {
  private noise = 0.003;
  private loud = 0;
  private quiet = 0;
  private level = 0; // loudness, smoothed over about 0.15 s: one loud click is no voice
  private voice = 0; // how loud the speaker is
  speaking = false;

  constructor(private readonly endSilenceMs: number) {}

  /** How long it has been quiet inside the speech. */
  get quietMs(): number {
    return this.speaking ? this.quiet : 0;
  }

  /** `assistantTalking` raises the bar, so left-over echo does not count as the user. */
  push(rms: number, assistantTalking: boolean): "start" | "end" | null {
    const bar = Math.max(0.008, this.noise * 3) * (assistantTalking ? 2.5 : 1);
    this.level += (rms - this.level) * 0.2;
    if (!this.speaking) {
      this.voice *= FADE;
      if (rms > Math.max(bar, this.voice * FAR_START)) {
        this.loud++;
      } else {
        this.loud = 0;
        // Our own left-over echo is not room noise; learning it would raise the bar above the user's voice.
        if (!assistantTalking) this.noise = this.noise * 0.95 + rms * 0.05;
      }
      if (this.loud < (assistantTalking ? 7 : 3)) return null;
      this.speaking = true;
      this.loud = 0;
      this.quiet = 0;
      return "start";
    }
    this.voice = Math.max(this.voice * FADE, this.level);
    // Both must be loud: silence counts at once, and one loud sound of the room does not start the count again.
    this.quiet = Math.min(rms, this.level) > Math.max(bar * 0.6, this.voice * FAR) ? 0 : this.quiet + FRAME_MS;
    if (this.quiet < this.endSilenceMs) return null;
    this.speaking = false;
    return "end";
  }

  /** This sound had no words, like a fan or music, so from now on it counts as room noise. */
  ignore(): void {
    this.noise = Math.max(this.noise, this.level * 0.5);
    this.voice = 0;
  }
}

export function rmsOf(frame: Float32Array): number {
  let sum = 0;
  for (const s of frame) sum += s * s;
  return Math.sqrt(sum / frame.length);
}

/** Joins frames to 16-bit PCM in base64, the format the helper wants. */
export function toPcmBase64(frames: Float32Array[]): string {
  const pcm = new DataView(new ArrayBuffer(frames.reduce((n, f) => n + f.length, 0) * 2));
  let at = 0;
  for (const f of frames) {
    for (const s of f) {
      pcm.setInt16(at, Math.max(-1, Math.min(1, s)) * 32767, true);
      at += 2;
    }
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const END_SILENCE_MS = 450;
/** Enough silence after a complete simple command, like "open Safari": there is nothing to wait for. */
const QUICK_SILENCE_MS = 224;
/** After so much silence one more caption is made, to know the last words. */
const LAST_WORDS_MS = 96;
/** Interrupting needs 7 loud frames in a row and a consonant resets the count, so the first word can be far back. */
const PRE_ROLL = 24;
const PARTIAL_EVERY = 12;
/** People stop to think in the middle of a sentence. Speech that resumes this soon after the end belongs to it. */
/** Extra wait after words that sound unfinished. Together with the end silence it stays below the join time. */
const HOLD_MS = 800;
const JOIN_FRAMES = Math.ceil(1400 / FRAME_MS);
/** A steady loud noise never ends by itself. */
const MAX_FRAMES = Math.ceil(30_000 / FRAME_MS);
/** So many captions in a row without a new word: the speaker is done, and only the room is still loud. */
const SAME_CAPTIONS = 3;

export interface ListenerEvents {
  start(): void;
  partial(text: string): void;
  /** `text` is the whole instruction. `said` is only the newest part, shorter when speech resumed after a pause. */
  final(text: string, said: string): void;
  error(error: unknown): void;
}

/** The listening loop: microphone frames in, live captions and final instructions out. */
export class Listener {
  private readonly detector = new SpeechDetector(END_SILENCE_MS);
  private frames: Float32Array[] = [];
  private join = 0; // frames left in which new speech continues the last instruction
  private ended = 0; // where the last instruction ends in `frames`
  private from = 0; // where the newest part starts in `frames`
  private sent = 0;
  private turn = 0;
  private busy = false;
  private words = "";
  private same = 0;
  private covered = 0; // the newest caption has the sound up to here
  private complete = false; // and it is a complete simple command

  constructor(
    private readonly transcribe: (pcm: string) => Promise<string>,
    private readonly on: ListenerEvents,
    /** True for words that need no more words and no brain. */
    private readonly isSimple: (text: string) => boolean = () => false,
  ) {}

  get speaking(): boolean {
    return this.detector.speaking;
  }

  push(frame: Float32Array, assistantTalking = false): void {
    let change = this.detector.push(rmsOf(frame), assistantTalking);
    this.frames.push(frame);
    if (change === "start") {
      this.turn++;
      this.from = this.join ? this.ended : 0;
      this.sent = this.frames.length; // a caption of the first fragment would be a guess
      this.join = 0;
      this.words = "";
      this.same = 0;
      this.covered = 0;
      this.complete = false;
      this.on.start();
    }
    const settled = this.same >= SAME_CAPTIONS;
    const quiet = this.detector.quietMs;
    const said = this.frames.length - quiet / FRAME_MS; // where the last word ends
    const simple = this.complete && this.covered >= said && quiet >= QUICK_SILENCE_MS;
    if (this.detector.speaking && (settled || simple || this.frames.length - this.from >= MAX_FRAMES)) {
      if (settled && !this.words) this.detector.ignore();
      this.detector.speaking = false;
      change = "end";
    }
    if (change === "end") {
      this.ended = this.frames.length;
      this.join = this.ended < MAX_FRAMES ? JOIN_FRAMES : 0;
      void this.finish(this.frames.slice(), this.from);
    } else if (this.detector.speaking) {
      this.caption(quiet >= LAST_WORDS_MS && this.sent < said);
    } else if (this.join) {
      this.join--;
    } else {
      this.frames.splice(0, this.frames.length - PRE_ROLL);
    }
  }

  /** The app has answered or acted, so the next words are a new instruction. */
  forget(held = false): void {
    if (held) this.turn++; // also words that still wait for the rest of their sentence
    if (this.detector.speaking) return;
    this.join = 0;
    this.frames.splice(0, this.frames.length - PRE_ROLL);
  }

  private caption(lastWords: boolean): void {
    // Each caption transcribes all of it again, so a long speech gets fewer.
    if (this.busy || (!lastWords && this.frames.length - this.sent < Math.max(PARTIAL_EVERY, this.frames.length / 8))) return;
    this.busy = true;
    this.sent = this.frames.length;
    const turn = this.turn;
    const upTo = this.sent;
    this.transcribe(toPcmBase64(this.frames))
      .then((text) => {
        if (turn !== this.turn || !this.detector.speaking) return;
        const now = words(text);
        this.same = now === this.words ? this.same + 1 : 0;
        this.words = now;
        this.covered = upTo;
        this.complete = this.isSimple(text);
        this.on.partial(text);
      })
      .catch(() => {}) // the final transcription reports the error
      .finally(() => (this.busy = false));
  }

  /** Always transcribes again: a live caption stops mid-sound and misses quiet last words. */
  private async finish(frames: Float32Array[], from: number): Promise<void> {
    try {
      const turn = this.turn;
      const said = await this.transcribe(toPcmBase64(frames.slice(from)));
      const text = from ? await this.transcribe(toPcmBase64(frames)) : said;
      if (isUnfinished(text)) {
        await new Promise((r) => setTimeout(r, HOLD_MS));
        if (turn !== this.turn) return; // the user went on, and the next final has these words too
      }
      this.on.final(text, said);
    } catch (error) {
      this.on.error(error);
    }
  }
}

/** Cuts streamed text into sentences, so speech starts before the full answer is here. */
export class SentenceSplitter {
  private buffer = "";

  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = /^([\s\S]*?(?:[.!?…]["')\]]*(?=\s)|\n|[。！？]))/.exec(this.buffer))) {
      this.buffer = this.buffer.slice(match[0].length);
      out.push(match[0]);
    }
    return out.map(speakable).filter(Boolean);
  }

  flush(): string[] {
    const rest = speakable(this.buffer);
    this.buffer = "";
    return rest ? [rest] : [];
  }
}

/** Removes marks that sound bad when read aloud. */
function speakable(text: string): string {
  const clean = text.replace(/https?:\/\/\S+/g, "the link").replace(/[*_`#>|]/g, "").replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(clean) ? clean : "";
}

const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();

/** True when the speaker probably only stopped to think: no full stop, a last word that needs another, or a long story. */
export function isUnfinished(text: string): boolean {
  const said = words(text);
  if (!said || isStop(text)) return false;
  return !/[.!?。！？]["')\]]*$/.test(text.trim()) || /\b(and|or|but|so|the|a|an|to|of|in|on|with|for|about|is|write|type|say|uh|um)$/.test(said) || said.split(" ").length > 7;
}

/** True for "um", "hmm" and other sounds that are not an instruction. */
export function isFiller(text: string): boolean {
  return /^(?:(?:u+h+|u+m+|h*m+|mhm|a+h+|o+h+|er+m*)\s*)*$/.test(words(text));
}

/** True when the user said only that we should stop. */
export function isStop(text: string): boolean {
  return /^(?:(?:ok|okay|no|please|hey) )*(?:(?:stop(?: it| that| now)?|cancel(?: it| that)?|never ?mind|forget it|abort|be quiet)(?: please)?(?: |$))+$/.test(words(text));
}

/** True when the microphone only heard our own voice from the speakers. */
export function isEcho(heard: string, spoken: string): boolean {
  const h = words(heard);
  return h.length > 3 && ` ${words(spoken)} `.includes(` ${h} `);
}
