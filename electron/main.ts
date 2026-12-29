import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MediaAccessPermissionRequest,
  type MenuItemConstructorOptions,
} from "electron";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Agent } from "../engine/agent.js";
import { decide } from "../engine/decider.js";
import { ConfigStore } from "../engine/config.js";
import { NativeHelper, type HelperCall } from "../engine/helper.js";
import { Memory } from "../engine/memory.js";
import { brainStatus, listModels } from "../engine/providers.js";
import { type ShellEvent, type Status } from "../shared/types.js";
import { syncLaunchAgent } from "./login.js";

const ORIGIN = "app://sky";
const WEB_ROOT = path.join(__dirname, "../dist");
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");
const TOGGLE_KEY = "Command+D";

let win: BrowserWindow;
let tray: Tray;
let config: ConfigStore;
let helper: NativeHelper;
let agent: Agent;
/** Missing when the file cannot be opened, for example on a full disk. */
let memory: Memory | undefined;
let memoryFile = "";
/** The page has the microphone open, or is opening it. */
let listening = false;
/** The page has reported once since it loaded, so it hears our events. */
let pageReady = false;
let statusTimer: NodeJS.Timeout | undefined;
// The menus are built from these at once, and these are refreshed in the background.
let models: Awaited<ReturnType<typeof listModels>> | null = null;
let voices: Array<{ id: string; label: string }> = [];
/** Closes the open shell question. */
let approval: AbortController | null = null;
let quitting = false;
let shortcutTaken = false;

// Place at the top of the screen: 0 is left, 0.5 centre, 1 right.
let anchor = 0.5;
let size = { width: 200, height: 200 };
let placed = { x: 0, y: 0 };
let placing = false;
let snapTimer: NodeJS.Timeout | undefined;

// MARK: the window

function send(channel: string, ...args: unknown[]): void {
  if (!win.isDestroyed()) win.webContents.send(channel, ...args);
}

function emit(event: ShellEvent): void {
  send("sky:shell", event);
  if (event === "opened" || event === "toggle-mode") followField();
}

function place(): void {
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  // macOS starts the sheet of the shell question up to 75 px above the window, so make room for it.
  const asking = approval !== null && !approval.signal.aborted;
  const y = area.y + (asking ? 80 : 0);
  placing = true;
  win.setBounds({ x: area.x + Math.round((area.width - width) * anchor), y, width, height });
  placing = false;
  placed = win.getBounds();
}

/** After a drag: go to the nearest of top left, top centre and top right. */
function snap(): void {
  snapTimer = undefined;
  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const at = (bounds.x - area.x) / Math.max(1, area.width - bounds.width);
  anchor = Math.min(1, Math.max(0, Math.round(at * 2) / 2));
  place();
}

function resize(width: unknown, height: unknown): void {
  if (typeof width !== "number" || typeof height !== "number" || !(width >= 1 && height >= 1)) return;
  size = { width: Math.ceil(width), height: Math.ceil(height) };
  if (!snapTimer) place(); // else the user is dragging, and snap() applies the size
}

function releaseKeyboard(): void {
  if (!win.isVisible() || !win.isFocused()) return;
  win.blur(); // orders the window out and back, the only way it gives up the keyboard
  win.showInactive();
}

/** Only the page knows the mode: a focused text field gets the keys, else the user's app keeps them. */
function followField(): void {
  setTimeout(async () => {
    if (!win.isVisible()) return;
    const typing = await win.webContents.executeJavaScript('!!document.activeElement?.matches("textarea, input")');
    if (typing) win.focus(); // a panel takes the keyboard without activating the app
    else releaseKeyboard();
  }, 150);
}

function syncShortcuts(): void {
  globalShortcut.unregisterAll();
  const { shortcut } = config.getSettings();
  let ok = false;
  try {
    ok = globalShortcut.register(shortcut, shortcutPressed);
  } catch {
    // Not a valid accelerator.
  }
  if (!ok && !shortcutTaken) console.warn(`${shortcut} cannot be registered. Another app or macOS may own it.`);
  shortcutTaken = !ok;
  if (win.isVisible()) globalShortcut.register(TOGGLE_KEY, () => emit("toggle-mode"));
}

function show(): void {
  if (win.isVisible()) return;
  place();
  win.showInactive();
  syncShortcuts();
  emit("opened");
  void helper.call("apps").catch(() => {}); // warms its cache for the first command
  void refreshMenu();
}

function hide(): void {
  if (!win.isVisible()) return;
  stopTask();
  win.hide();
  listening = false;
  // The app is active after a Dock click or a dialog, so give the keyboard back to the user's app.
  if (app.isActive()) app.hide();
  syncShortcuts();
  emit("hidden");
  void refreshMenu();
}

function toggleWindow(): void {
  if (win.isVisible()) hide();
  else show();
}

/** The global shortcut: show it, else listen again, else (while it listens) hide it. */
function shortcutPressed(): void {
  if (!win.isVisible()) show();
  else if (listening) hide();
  else emit("listen");
}

// MARK: status

async function readStatus(): Promise<Status> {
  const [mac, brain] = await Promise.all([
    helper.call("status").catch((e: Error) => ({ parakeet: e.message, accessibility: false, screen: false })),
    brainStatus(config.getSettings().brainModel).catch((e: Error) => e.message),
  ]);
  const status = { parakeet: String(mac.parakeet), brain, accessibility: mac.accessibility === true, screen: mac.screen === true };
  // For scripts, such as scripts/update.sh.
  const file = path.join(app.getPath("userData"), "status.json");
  try {
    const report = { time: Date.now(), pid: process.pid, version: app.getVersion(), ...status };
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(report), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (e) {
    console.warn(`status.json was not written: ${String(e)}`);
  }
  return status;
}

/** Runs also while the window is hidden. */
async function checkStatus(): Promise<void> {
  clearTimeout(statusTimer);
  const loading = (await readStatus()).parakeet === "loading";
  statusTimer = setTimeout(() => void checkStatus(), loading ? 1000 : 300_000);
  if (!loading) void refreshMenu();
}

// MARK: the agent

function stopTask(): void {
  approval?.abort();
  agent.stop("Stopped");
}

/** The agent must act on the user's app: never on our own window, text field or shortcuts. */
const agentCall: HelperCall = async (cmd, args) => {
  const pointer = cmd === "click" || cmd === "scroll";
  if (cmd === "type" || cmd === "keys") releaseKeyboard();
  if (cmd === "keys") globalShortcut.unregisterAll(); // else our own shortcuts swallow the agent's key
  if (pointer) win.setIgnoreMouseEvents(true); // a click under our window must reach the app below
  try {
    return await helper.call(cmd, args);
  } finally {
    if (cmd === "keys") syncShortcuts();
    if (pointer) win.setIgnoreMouseEvents(false);
  }
};

async function approveShell(command: string): Promise<boolean> {
  if (!win.isVisible()) return false;
  // Spell out invisible and direction characters, so the text cannot look unlike what runs.
  const shown = command.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  // A native alert cannot scroll: a long command would push its end and the buttons off the screen.
  const rows = shown.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 50)), 0);
  if (rows > 25) throw new Error("The command is too long to show to the user. Use shorter commands.");
  const question = new AbortController();
  approval = question;
  place();
  // A sheet on our window: on macOS the signal can only close a dialog that has a parent.
  const { response } = await dialog.showMessageBox(win, {
    type: "warning",
    message: "Run this command?",
    detail: shown,
    buttons: ["Don't Run", "Run"],
    defaultId: 0,
    cancelId: 0,
    signal: question.signal,
  });
  if (approval === question) approval = null;
  place();
  releaseKeyboard();
  return response === 1 && !question.signal.aborted;
}

/** The app only uses a local Ollama model. Setup never downloads or runs a model. */
async function localSetup(): Promise<void> {
  app.focus({ steal: true });
  await dialog.showMessageBox({
    type: "info",
    message: "Set up local AI",
    detail: "Install and start Ollama. In Terminal, run: ollama pull qwen3:8b\n\nThen choose Auto or the model under Model. The download needs internet access. After that, the model runs on this Mac.",
    buttons: ["Close"],
  });
  await refreshMenu();
}

// MARK: menus

function buildMenu(): void {
  if (quitting) return; // the memory is closed
  const { brainModel, voice, speakAnswers, openAtLogin, shortcut } = config.getSettings();
  const change = (patch: object) => {
    config.update(patch);
    buildMenu();
  };
  const choice = (label: string, checked: boolean, patch: object, type: "radio" | "checkbox" = "radio"): MenuItemConstructorOptions => ({
    label,
    checked,
    type,
    click: () => change(patch),
  });
  // Checkboxes, because Electron checks the first item of every radio group, and each heading starts a new group.
  const model = (id: string, label: string) => choice(label, id === brainModel, { brainModel: id }, "checkbox");
  const localModels = models?.flatMap((p) => p.models.map((m) => model(m.id, m.label))) ?? [];
  const providers: MenuItemConstructorOptions[] = [
    model("auto", "Auto (local)"),
    ...localModels,
    { type: "separator" },
    { label: "Local AI Setup…", click: () => void localSetup() },
  ];
  const items: MenuItemConstructorOptions[] = [
    { label: win.isVisible() ? "Hide sky-dive" : "Show sky-dive", click: toggleWindow },
    ...(shortcutTaken ? [{ label: `${shortcut} is taken by another app or macOS`, enabled: false }] : []),
    { type: "separator" },
    { label: "Model", submenu: providers },
    { label: "Memory", submenu: memoryMenu() },
    {
      label: "Speak Answers",
      type: "checkbox",
      checked: speakAnswers,
      click: () => {
        change({ speakAnswers: !speakAnswers });
        if (speakAnswers) emit("quiet");
      },
    },
    {
      label: "Voice",
      submenu: [{ id: "", label: "Automatic" }, ...voices].map((v) => choice(v.label, v.id === voice, { voice: v.id })),
    },
    {
      label: "Open at Login",
      type: "checkbox",
      checked: openAtLogin,
      click: () => {
        change({ openAtLogin: !openAtLogin });
        syncLogin();
      },
    },
  ];
  tray.setContextMenu(Menu.buildFromTemplate([...items, { type: "separator" }, { role: "quit" }]));
  app.dock?.setMenu(Menu.buildFromTemplate(items)); // the Dock adds its own Quit
}

function memoryMenu(): MenuItemConstructorOptions[] {
  if (!memory) return [{ label: "Memory is not available", enabled: false }];
  const saved = memory.count();
  return [
    { label: `${saved} saved ${saved === 1 ? "item" : "items"}`, enabled: false },
    {
      label: "Forget Last",
      enabled: saved > 0,
      click: () => {
        memory?.forgetLast();
        buildMenu();
      },
    },
    { label: "Show File", click: () => shell.showItemInFolder(memoryFile) },
    { label: "Clear All…", enabled: saved > 0, click: () => void clearMemory() },
  ];
}

async function refreshMenu(): Promise<void> {
  buildMenu(); // at once, from what we know
  [models, voices] = await Promise.all([
    listModels().catch(() => []),
    helper.call("voices").then(
      (r) => r.voices as typeof voices,
      () => voices,
    ),
  ]);
  buildMenu();
}

async function clearMemory(): Promise<void> {
  app.focus({ steal: true }); // else the question can open behind the user's window
  const { response } = await dialog.showMessageBox({
    type: "warning",
    message: "Clear all memory?",
    detail: "sky-dive forgets every saved task and fact. You cannot undo this.",
    buttons: ["Cancel", "Clear All"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) memory?.clear();
  buildMenu();
}

/** Only for the built app: a run from source must not start at login. */
function syncLogin(): void {
  if (!app.isPackaged) return;
  try {
    const { openAtLogin } = config.getSettings();
    syncLaunchAgent(openAtLogin, process.execPath, path.join(app.getPath("home"), "Library/LaunchAgents"));
  } catch (e) {
    console.warn(`The login item was not changed: ${String(e)}`);
  }
}

type Point = [number, number];
const corners = (n: number, r: number, turn: number, cx: number, cy: number) =>
  Array.from({ length: n }, (_, k): Point => {
    const a = turn + (k * 2 * Math.PI) / n;
    return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  });

/** How far a point is outside a shape with clockwise corners. Negative inside. */
function outside(shape: Point[], x: number, y: number): number {
  let near = Infinity;
  let side = -Infinity;
  shape.forEach(([ax, ay], k) => {
    const [bx, by] = shape[(k + 1) % shape.length];
    const [dx, dy] = [bx - ax, by - ay];
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    near = Math.min(near, Math.hypot(x - ax - t * dx, y - ay - t * dy));
    side = Math.max(side, ((x - ax) * dy - (y - ay) * dx) / Math.hypot(dx, dy));
  });
  return side > 0 ? near : side;
}

/** The glass pentagon, made in code. Black with alpha makes a menu-bar template image. */
function trayImage() {
  const image = nativeImage.createEmpty();
  // One picture for each kind of screen: a Retina one that is made smaller looks blurred on the others.
  for (const scaleFactor of [1, 2]) {
    const px = 18 * scaleFactor;
    const glass = corners(5, 6.4, 0, 9, 9.4);
    const pointer = corners(3, 3, 1.35, 8.8, 9.5);
    const pixels = Buffer.alloc(px * px * 4);
    for (let i = 0; i < px * px; i++) {
      const x = ((i % px) + 0.5) / scaleFactor;
      const y = (Math.floor(i / px) + 0.5) / scaleFactor;
      const cover = (shape: Point[], round: number) => Math.min(1, Math.max(0, (round - outside(shape, x, y)) * scaleFactor + 0.5));
      pixels[i * 4 + 3] = 255 * cover(glass, 2.2) * (1 - cover(pointer, 0.9));
    }
    image.addRepresentation({ scaleFactor, width: px, height: px, buffer: pixels });
  }
  image.setTemplateImage(true);
  return image;
}

// MARK: setup

async function serve(request: Request): Promise<Response> {
  const { host, pathname } = new URL(request.url);
  const file = path.join(WEB_ROOT, decodeURIComponent(pathname === "/" ? "index.html" : pathname));
  // join() resolves "..", also the percent-encoded kind, so this check stops every way out of dist.
  if (host !== "sky" || !file.startsWith(WEB_ROOT + path.sep)) return new Response(null, { status: 404 });
  const res = await net.fetch(pathToFileURL(file).href);
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", CSP);
  return new Response(res.body, { status: res.status, headers });
}

const ours = (url: string | undefined) => url?.startsWith(`${ORIGIN}/`) === true;

/** The page gets the microphone and nothing else. */
function limitPermissions(): void {
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const { mediaTypes } = details as MediaAccessPermissionRequest;
    callback(permission === "media" && contents === win.webContents && ours(details.requestingUrl) && String(mediaTypes) === "audio");
  });
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, origin, details) =>
      permission === "media" && details.mediaType === "audio" && origin.replace(/\/$/, "") === ORIGIN,
  );
}

function createWindow(): void {
  win = new BrowserWindow({
    ...size,
    show: false,
    type: "panel", // can take the keyboard while the user's app stays in front
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  // Without skipTransformProcessType, macOS takes the Dock icon away.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  // The agent never runs without its interface.
  win.webContents.on("render-process-gone", () => {
    stopTask();
    listening = pageReady = false;
    win.reload();
  });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    hide();
  });
  win.on("move", () => {
    const { x, y } = win.getBounds();
    if (placing || (x === placed.x && y === placed.y)) return; // our own setBounds
    clearTimeout(snapTimer);
    // shortcut: macOS gives no mouse-up for a window drag, so a pause this long ends it.
    snapTimer = setTimeout(snap, 350);
  });
}

function registerIpc(): void {
  const fromPage = (e: IpcMainEvent | IpcMainInvokeEvent) => e.sender === win.webContents && ours(e.senderFrame?.url);
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!fromPage(e)) throw new Error("Not allowed.");
      return fn(...args);
    });
  const on = (channel: string, fn: (...args: unknown[]) => void) =>
    ipcMain.on(channel, (e, ...args) => {
      if (fromPage(e)) fn(...args);
    });

  handle("sky:status", readStatus);
  handle("sky:permission", async (kind) => {
    if (kind !== "accessibility" && kind !== "screen") throw new Error("Unknown permission.");
    await helper.call("request_permission", { kind });
  });
  handle("sky:mic", () => systemPreferences.askForMediaAccess("microphone"));
  handle("sky:transcribe", async (pcm) => {
    if (typeof pcm !== "string" || pcm.length > 20_000_000) throw new Error("Bad audio.");
    const text = String((await helper.call("transcribe", { pcm })).text ?? "");
    record("heard", { text });
    return text;
  });
  handle("sky:speak", async (text) => {
    if (typeof text !== "string" || text.length > 10_000) throw new Error("Bad text.");
    const { voice, speakAnswers } = config.getSettings();
    if (!speakAnswers) return new ArrayBuffer(0);
    const { wav } = await helper.call("speak", voice ? { text, voice } : { text });
    return new Uint8Array(Buffer.from(String(wav), "base64")).buffer;
  });
  handle("sky:run", async (id, text, voice) => {
    if (typeof id !== "number" || typeof text !== "string" || !text.trim() || text.length > 20_000) {
      throw new Error("Bad instruction.");
    }
    // A task never starts while its interface is hidden.
    if (!win.isVisible()) return send("sky:event", id, { type: "cancelled", reason: "Stopped" });
    const { brainModel: model } = config.getSettings();
    record("run", { id, text, voice });
    await agent.run(text, { model, quickModel: "", voice: voice === true }, (event) => {
      record("event", { id, event });
      // Only a task that replaces the running one closes its open question, not chatter in the room.
      if (event.type === "accepted") approval?.abort();
      send("sky:event", id, event);
    });
    buildMenu(); // the number of saved items may have changed
  });
  handle("sky:stop", stopTask);
  on("sky:resize", resize);
  on("sky:hide", hide);
  on("sky:listening", (value) => {
    listening = value === true;
    // The first report of a page: it may have missed "opened".
    if (!pageReady && win.isVisible()) emit("opened");
    pageReady = true;
  });
}

/** Off unless SKY_RECORD names a file: then every step goes there, to find out what went wrong. */
function record(kind: string, data: object): void {
  if (!process.env.SKY_RECORD) return;
  const line = JSON.stringify({ time: Date.now(), kind, ...data }, (key, value) => (key === "image" || key === "signal" ? undefined : value));
  fs.appendFileSync(process.env.SKY_RECORD, `${line}\n`, { mode: 0o600 }); // in order
}

async function start(): Promise<void> {
  protocol.handle("app", serve);
  limitPermissions();
  const userData = app.getPath("userData");
  fs.mkdirSync(userData, { recursive: true });
  config = new ConfigStore(path.join(userData, "settings.json"));
  memoryFile = path.join(userData, "memory.db");
  try {
    memory = new Memory(memoryFile);
  } catch (e) {
    console.warn(`Memory is not available: ${String(e)}`);
  }
  const binary = app.isPackaged
    ? path.join(process.resourcesPath, "sky-dive-helper")
    : path.join(__dirname, "../native/build/sky-dive-helper");
  helper = new NativeHelper(binary, () => {
    approval?.abort();
    emit("stop");
  });
  agent = new Agent({
    helper: async (cmd, args) => {
      try {
        const reply = await agentCall(cmd, args);
        if (cmd !== "apps") record("mac", { cmd, args, reply });
        return reply;
      } catch (e) {
        record("mac", { cmd, args, error: String(e) });
        throw e;
      }
    },
    decide: async (...input) => {
      const decision = await decide(...input);
      record("quick", { said: input[1].said, front: input[1].frontApp, decision });
      return decision;
    },
    approveShell,
    memory,
  });
  createWindow();
  registerIpc();
  tray = new Tray(trayImage());
  tray.setToolTip("sky-dive");
  // No View or Window menu: reload and Hide would go around the shell. Edit gives copy and paste.
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: app.name, submenu: [{ role: "quit" }] }, { role: "editMenu" }]));
  app.on("before-quit", () => {
    quitting = true;
    stopTask();
  });
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    helper.dispose();
    memory?.close();
  });
  // A login start that finds the app already running must not show its window.
  app.on("second-instance", (_event, argv) => {
    if (!argv.includes("--hidden")) show();
  });
  buildMenu();
  if (config.getSettings().openAtLogin) syncLogin();
  await win.loadURL(`${ORIGIN}/`);
  app.on("activate", show);
  if (process.argv.includes("--hidden")) syncShortcuts();
  else show();
  void checkStatus();
}

// Keep development and packaged runs in the same separate app data directory.
app.setName("sky-dive");
const userDataPath = path.join(app.getPath("appData"), "sky-dive");
fs.mkdirSync(userDataPath, { recursive: true });
app.setPath("userData", userDataPath);
protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app
    .whenReady()
    .then(start)
    .catch((error: unknown) => {
      dialog.showErrorBox("sky-dive could not start", String(error));
      app.quit();
    });
}
