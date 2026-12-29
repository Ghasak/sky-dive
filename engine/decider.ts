import type { Step } from "./memory.js";

export interface Decision {
  steps: Step[] | null;
  say: string;
  addressed: number;
  correction: number;
  needsAnswer: number;
}

// The local brain handles requests. Quick decisions never send screen data anywhere.
export async function decide(
  _model: string,
  _input: { said: string; frontApp: string; lastAction: string; apps: string[]; elements: string[]; running: boolean },
  _signal: AbortSignal,
  _fetchImpl?: typeof fetch,
): Promise<Decision | null> {
  return null;
}

export async function isSeparate(_model: string, _said: string, _task: string, _signal: AbortSignal, _fetchImpl?: typeof fetch): Promise<number> {
  return 0;
}

export async function goalReached(
  _model: string,
  _input: { goal: string; done: string[]; app: string; title: string; elements: string[]; image?: string },
  _signal: AbortSignal,
  _fetchImpl?: typeof fetch,
): Promise<number> {
  return 0;
}

export async function stillLoading(_model: string, _image: string, _signal: AbortSignal, _fetchImpl?: typeof fetch): Promise<number> {
  return 0;
}
