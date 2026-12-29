import { describe, expect, it, vi } from "vitest";
import { chat, pickBrain } from "../engine/providers.js";

const signal = new AbortController().signal;
const request = { system: "Test", messages: [{ role: "user" as const, content: "Hello", image: "IMG" }], tools: [], signal };

function fake(models: object[], details: Record<string, object>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/tags")) return Response.json({ models });
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/api/show")) return Response.json(details[body.model] ?? {});
    if (String(url).endsWith("/api/chat")) return new Response('{"message":{"content":"Hi."}}\n{"done":true}\n');
    throw new Error("Unexpected route");
  };
  return { fetchImpl, calls };
}

describe("local Ollama", () => {
  it("uses installed tool models on loopback without following redirects", async () => {
    const f = fake([{ name: "qwen3:8b" }], { "qwen3:8b": { capabilities: ["tools", "vision"] } });
    const deltas: string[] = [];
    const reply = await chat("auto", { ...request, fetchImpl: f.fetchImpl }, (d) => deltas.push(d));
    expect(reply.content).toBe("Hi.");
    expect(deltas).toEqual(["Hi."]);
    expect(f.calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/show",
      "http://127.0.0.1:11434/api/show", "http://127.0.0.1:11434/api/chat",
    ]);
    expect(f.calls.every((c) => c.init?.redirect === "error")).toBe(true);
    expect(JSON.parse(String(f.calls.at(-1)?.init?.body)).messages[1].images).toEqual(["IMG"]);
  });

  it("rejects legacy providers, cloud names, and URLs before any request", async () => {
    const fetchImpl = vi.fn();
    for (const id of ["remote|model", "model:cloud", "https://example.com", "../model"]) {
      await expect(pickBrain(id, signal, fetchImpl)).rejects.toThrow("local Ollama");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects cloud-backed aliases even when their names look local", async () => {
    const f = fake([{ name: "alias" }, { name: "other", remote_host: "remote" }], { alias: { capabilities: ["tools"], remote_model: "remote" } });
    await expect(chat("alias", { ...request, fetchImpl: f.fetchImpl }, () => {})).rejects.toThrow("unavailable");
    expect(f.calls.some((c) => c.url.endsWith("/api/chat"))).toBe(false);
  });

  it("omits pictures for models without vision", async () => {
    const f = fake([{ name: "text" }], { text: { capabilities: ["tools"] } });
    await chat("text", { ...request, fetchImpl: f.fetchImpl }, () => {});
    const message = JSON.parse(String(f.calls.at(-1)?.init?.body)).messages[1];
    expect(message.images).toBeUndefined();
    expect(message.content).toContain("cannot see pictures");
  });
});
