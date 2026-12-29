/** Only plain local Ollama model names are accepted. */
export function isLocalModelId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?::[a-zA-Z0-9][a-zA-Z0-9_.-]*)?$/.test(id) && !/cloud/i.test(id);
}

/** The contract between the Electron shell, the engine and the screen. */

export interface AppSettings {
  /** Thinks, plans, writes and speaks. */
  brainModel: string;
  /** Decision model for quick choices, next to the brain. Empty means off. */
  quickModel: string;
  /** macOS voice identifier. Empty means the best installed English voice. */
  voice: string;
  /** Read answers aloud. They always show as text. */
  speakAnswers: boolean;
  /** Start hidden at login, and again after a crash. */
  openAtLogin: boolean;
  /** Electron accelerator that opens the app from anywhere. */
  shortcut: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  brainModel: "auto",
  quickModel: "",
  voice: "",
  speakAnswers: true,
  openAtLogin: false,
  shortcut: "Control+Space",
};

export interface Status {
  /** "ready", "loading", or the reason it failed. */
  parakeet: string;
  /** "ready" or the reason it failed. */
  brain: string;
  accessibility: boolean;
  screen: boolean;
}

/** The first event of a run is always "accepted" or "ignored". */
export type AgentEvent =
  | { type: "accepted" }
  /** Speech that was not meant for us. A task that was running goes on. */
  | { type: "ignored" }
  | { type: "delta"; text: string }
  | { type: "action"; text: string }
  | { type: "done" }
  | { type: "cancelled"; reason: string }
  | { type: "error"; message: string };

export type ShellEvent = "opened" | "hidden" | "toggle-mode" | "stop" | "quiet" | "listen";

/** `window.sky`, made by electron/preload.ts. */
export interface SkyBridge {
  status(): Promise<Status>;
  requestPermission(kind: "accessibility" | "screen"): Promise<void>;
  requestMic(): Promise<boolean>;
  /** 16 kHz mono 16-bit PCM in base64. */
  transcribe(pcm: string): Promise<string>;
  /** Returns a WAV file, or nothing (0 bytes) when Speak Answers is off. */
  speak(text: string): Promise<ArrayBuffer>;
  /** Resolves when the run ends. `onEvent` gets only the events of this run. */
  run(text: string, voice: boolean, onEvent: (e: AgentEvent) => void): Promise<void>;
  stopAgent(): Promise<void>;
  /** The window always has exactly the size of the visible interface. */
  resize(width: number, height: number): void;
  hide(): void;
  /** Tells the shell if the microphone is open, so the shortcut knows whether to listen or to hide. */
  listening(on: boolean): void;
  onShell(listener: (e: ShellEvent) => void): () => void;
}
