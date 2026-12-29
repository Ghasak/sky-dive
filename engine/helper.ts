import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";

type Reply = Record<string, unknown>;
export type HelperCall = (cmd: string, args?: Record<string, unknown>) => Promise<Reply>;

/** A helper that lived this long is healthy again. */
const STEADY_MS = 60_000;
const MAX_PAUSE_MS = 30_000;
/** The longest wait for an answer. Almost all take less than a second, so a longer wait means that the helper hangs. */
const LIMIT_MS = 10_000;
const LIMITS: Record<string, number> = { type: 60_000, request_permission: 60_000, transcribe: 15_000, speak: 15_000, open_app: 20_000 };

/** Talks to the Swift helper with one JSON object per line. Starts it again when it dies. */
export class NativeHelper {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: Reply) => void; reject: (e: Error) => void }>();
  private pause = 0;
  private restart: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private lose: (why: string) => void = () => {};

  constructor(
    private readonly binary: string,
    private readonly onStop: () => void,
    private readonly limitMs = LIMIT_MS,
  ) {
    this.start();
  }

  private start(): void {
    const started = Date.now();
    const child = spawn(this.binary, [], { stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    readline.createInterface({ input: child.stdout! }).on("line", (line) => {
      let msg: Reply;
      try {
        msg = JSON.parse(line) as Reply;
      } catch {
        return;
      }
      if (msg.event === "stop") return this.onStop();
      const waiter = this.pending.get(msg.id as number);
      this.pending.delete(msg.id as number);
      if (msg.ok) waiter?.resolve(msg);
      else waiter?.reject(new Error(String(msg.error)));
    });
    const gone = (why: string) => {
      if (this.child !== child) return;
      this.child = null;
      for (const w of this.pending.values()) w.reject(new Error(why));
      this.pending.clear();
      // At once the first time. Dying again soon doubles the pause, so a broken helper cannot spin.
      const delay = Date.now() - started > STEADY_MS ? 0 : this.pause;
      this.pause = Math.min(MAX_PAUSE_MS, delay * 2 || 500);
      this.restart = setTimeout(() => this.start(), delay);
    };
    this.lose = gone;
    child.on("error", (e) => gone(`The Mac helper could not start: ${e.message}`));
    child.on("exit", () => gone("The Mac helper stopped. Try again."));
    child.stdin!.on("error", () => {});
  }

  call: HelperCall = async (cmd, args = {}) => {
    // While the helper restarts, wait a little for the new one.
    for (let i = 0; i < 50 && !this.child && !this.disposed; i++) await new Promise((r) => setTimeout(r, 100));
    const child = this.child;
    if (!child) throw new Error("The Mac helper stopped. Try again.");
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The Mac helper did not answer (${cmd}).`));
        // It would hang for the next command too, so a new one takes over at once.
        if (this.child !== child) return;
        child.kill("SIGKILL");
        this.lose("The Mac helper stopped. Try again.");
      }, (LIMITS[cmd] ?? this.limitMs) + Number(args.ms ?? 0));
      this.pending.set(id, {
        resolve: (r) => (clearTimeout(timer), resolve(r)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      child.stdin!.write(`${JSON.stringify({ ...args, id, cmd })}\n`);
    });
  };

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.restart);
    const child = this.child;
    this.child = null;
    child?.kill();
  }
}
