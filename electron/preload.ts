import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { AgentEvent, ShellEvent, SkyBridge } from "../shared/types.js";

let runs = 0;

const sky: SkyBridge = {
  status: () => ipcRenderer.invoke("sky:status"),
  requestPermission: (kind) => ipcRenderer.invoke("sky:permission", kind),
  requestMic: () => ipcRenderer.invoke("sky:mic"),
  transcribe: (pcm) => ipcRenderer.invoke("sky:transcribe", pcm),
  speak: (text) => ipcRenderer.invoke("sky:speak", text),
  run: (text, voice, onEvent) => {
    const id = ++runs;
    return new Promise((resolve, reject) => {
      // Events and the invoke reply are not ordered, so the run ends with its last event.
      const listener = (_: IpcRendererEvent, run: number, event: AgentEvent) => {
        if (run !== id) return;
        if (event.type === "ignored" || event.type === "done" || event.type === "cancelled" || event.type === "error") {
          ipcRenderer.removeListener("sky:event", listener);
          resolve();
        }
        onEvent(event);
      };
      ipcRenderer.on("sky:event", listener);
      ipcRenderer.invoke("sky:run", id, text, voice).catch((error: unknown) => {
        ipcRenderer.removeListener("sky:event", listener);
        reject(error);
      });
    });
  },
  stopAgent: () => ipcRenderer.invoke("sky:stop"),
  resize: (width, height) => ipcRenderer.send("sky:resize", width, height),
  hide: () => ipcRenderer.send("sky:hide"),
  listening: (on) => ipcRenderer.send("sky:listening", on),
  onShell: (listener) => {
    const relay = (_: IpcRendererEvent, event: ShellEvent) => listener(event);
    ipcRenderer.on("sky:shell", relay);
    return () => ipcRenderer.removeListener("sky:shell", relay);
  },
};

contextBridge.exposeInMainWorld("sky", sky);
