/** What the voice engine (useSession.ts) gives to the interface (App.tsx). */
export type Phase =
  | "starting"
  | "listening"
  | "thinking" // the brain works, no action yet
  | "working" // the brain controls the Mac
  | "speaking"
  | "paused" // stopped in the middle of a task, can continue
  | "ready"; // typing mode or muted, waiting for the user

export interface Session {
  phase: Phase;
  mode: "voice" | "typing";
  muted: boolean;
  /** 0 to 1: the microphone while listening, the voice while speaking. */
  level: number;
  /** The words the user says right now. */
  heard: string;
  /** The newest answer. */
  answer: string;
  /** The current action, for example "Opening Safari". */
  action: string;
  error: string | null;
  /** Mac permissions that are still missing. */
  missing: Array<"accessibility" | "screen">;
  send(text: string): void;
  stop(): void;
  resume(): void;
  toggleMode(): void;
  toggleMute(): void;
  dismissError(): void;
}
