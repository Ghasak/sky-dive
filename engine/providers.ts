import { randomUUID } from "node:crypto";
import { isLocalModelId } from "../shared/types.js";

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface Message {
  role: "user" | "assistant" | "tool";
  content: string;
  /** JPEG in base64. */
  image?: string;
  /** The area around a terminal prompt in full size. */
  zoom?: string;
  calls?: ToolCall[];
  callId?: string;
  toolName?: string;
}
interface ChatRequest {
  /** For tests. */
  stallMs?: number;
  system: string;
  messages: Message[];
  tools: unknown[];
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}

const OLLAMA = "http://127.0.0.1:11434";
type Route = "/api/tags" | "/api/show" | "/api/chat";
interface Model {
  name: string;
  remote_model?: unknown;
  remote_host?: unknown;
  remote?: unknown;
  capabilities?: string[];
}

function local(model: Model): boolean {
  return !!model && isLocalModelId(model.name) && !model.remote_model && !model.remote_host && !model.remote;
}

// Never follow redirects, even from a local Ollama server.
async function request(route: Route, body: object | undefined, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Response> {
  return fetchImpl(OLLAMA + route, {
    method: body ? "POST" : "GET",
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    redirect: "error",
    signal,
  });
}

async function tags(fetchImpl: typeof fetch, signal: AbortSignal): Promise<Model[]> {
  const res = await request("/api/tags", undefined, fetchImpl, signal);
  if (!res.ok) throw new Error("Ollama is not running. Open the Ollama app.");
  const data = (await res.json()) as { models?: Model[] };
  if (!Array.isArray(data.models)) throw new Error("Ollama returned an invalid model list.");
  return data.models.filter(local);
}

async function showModel(model: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Model> {
  if (!isLocalModelId(model)) throw new Error("Select a local Ollama model.");
  const res = await request("/api/show", { model }, fetchImpl, signal);
  if (!res.ok) throw new Error("The local model could not be checked.");
  const info = (await res.json()) as Model;
  // Ollama includes remote_model and remote_host for cloud-backed aliases.
  if (!info || info.remote_model || info.remote_host || info.remote) throw new Error("Cloud models are not allowed.");
  return info;
}

async function installed(id: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  if (id !== "auto" && !isLocalModelId(id)) throw new Error("Select a local Ollama model.");
  const models = await tags(fetchImpl, signal);
  const candidates = id === "auto"
    ? [...models].sort((a, b) => Number(b.name === "qwen3:8b") - Number(a.name === "qwen3:8b") || a.name.localeCompare(b.name))
    : models.filter((m) => m.name === id || m.name === `${id}:latest`);
  for (const m of candidates) {
    try {
      const info = await showModel(m.name, fetchImpl, signal);
      if (info.capabilities?.includes("tools")) return m.name;
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error(id === "auto" ? "No local model with tool support. Run: ollama pull qwen3:8b" : "This local model is unavailable or does not support tools.");
}

export async function listModels(): Promise<Array<{ provider: string; models: Array<{ id: string; label: string }> }>> {
  try {
    const signal = AbortSignal.timeout(5000);
    const models = await tags(fetch, signal);
    const checked = await Promise.all(models.map(async (m) => {
      try {
        return (await showModel(m.name, fetch, signal)).capabilities?.includes("tools") ? { id: m.name, label: m.name } : null;
      } catch {
        return null;
      }
    }));
    const available = checked.filter((m): m is { id: string; label: string } => m !== null);
    return available.length ? [{ provider: "Ollama", models: available }] : [];
  } catch {
    return [];
  }
}

export async function brainStatus(id: string): Promise<string> {
  try {
    await installed(id, fetch, AbortSignal.timeout(5000));
    return "ready";
  } catch (err) {
    return err instanceof Error && !/fetch failed|timeout|aborted/i.test(err.message)
      ? err.message : "Ollama is not running. Open the Ollama app.";
  }
}

export async function pickBrain(id: string, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<{ id: string; note?: string }> {
  return { id: await installed(id, fetchImpl, signal) };
}

async function post(route: Route, body: object, fetchImpl: typeof fetch, signal: AbortSignal) {
  let res: Response;
  try {
    res = await request(route, body, fetchImpl, signal);
  } catch {
    signal.throwIfAborted();
    throw new Error("Ollama is not running. Open the Ollama app.");
  }
  if (!res.ok || !res.body) throw new Error(`Ollama error ${res.status}.`);
  return res.body as unknown as AsyncIterable<Uint8Array>;
}

const errorText = (e: unknown) => typeof e === "string" ? e : JSON.stringify(e);

async function* lines(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const part of body) {
    buffer += decoder.decode(part, { stream: true });
    const rows = buffer.split("\n");
    buffer = rows.pop()!;
    yield* rows;
  }
  yield buffer;
}

function reply(content: string, calls: ToolCall[], onDelta: (text: string) => void): Message {
  if (calls.length && content) onDelta("\n");
  return { role: "assistant", content, ...(calls.length > 0 && { calls }) };
}

const BLIND = "\n(The screenshot is left out because this model cannot see pictures. Use the control list.)";

async function ollamaChat(model: string, req: ChatRequest, fetchImpl: typeof fetch, signal: AbortSignal, onDelta: (text: string) => void) {
  const see = !req.messages.some((m) => m.image) || ((await showModel(model, fetchImpl, signal)).capabilities?.includes("vision") ?? false);
  const messages = req.messages.map((m) => ({
    role: m.role,
    content: m.image && !see ? m.content + BLIND : m.content,
    images: m.image && see ? [m.image, ...(m.zoom ? [m.zoom] : [])] : undefined,
    tool_calls: m.calls?.map((c) => ({ function: { name: c.name, arguments: c.args } })),
    tool_name: m.toolName,
  }));
  const body = await post(
    "/api/chat",
    {
      model,
      think: false,
      stream: true,
      keep_alive: "30m",
      messages: [{ role: "system", content: req.system }, ...messages],
      tools: req.tools,
    },
    fetchImpl,
    signal,
  );
  let content = "";
  const calls: ToolCall[] = [];
  for await (const line of lines(body)) {
    if (!line.trim()) continue;
    const chunk = JSON.parse(line) as {
      error?: unknown;
      message?: { content?: string; tool_calls?: Array<{ id?: string; function: { name: string; arguments?: Record<string, unknown> } }> };
    };
    if (chunk.error) throw new Error(`Ollama error: ${errorText(chunk.error).slice(0, 300)}`);
    if (chunk.message?.content) {
      content += chunk.message.content;
      onDelta(chunk.message.content);
    }
    for (const c of chunk.message?.tool_calls ?? []) {
      onDelta("");
      calls.push({ id: c.id || `call_${randomUUID()}`, name: c.function.name, args: c.function.arguments ?? {} });
    }
  }
  return reply(content, calls, onDelta);
}


const STALL_MS = 12_000;

export async function chat(id: string, req: ChatRequest, onDelta: (text: string) => void): Promise<Message> {
  const fetchImpl = req.fetchImpl ?? fetch;
  const model = await installed(id, fetchImpl, req.signal);
  const limit = req.stallMs ?? STALL_MS;
  for (let attempt = 1; ; attempt++) {
    const stalled = new AbortController();
    const signal = AbortSignal.any([req.signal, stalled.signal]);
    let timer = setTimeout(() => stalled.abort(), limit);
    let started = false;
    const alive = (text: string) => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), limit);
      started = true;
      onDelta(text);
    };
    try {
      return await ollamaChat(model, req, fetchImpl, signal, alive);
    } catch (err) {
      req.signal.throwIfAborted();
      if (!stalled.signal.aborted) throw err;
      if (started || attempt === 2) throw new Error("The brain did not answer in time. Please say it again.");
    } finally {
      clearTimeout(timer);
    }
  }
}
