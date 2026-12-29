import { describe, expect, it } from "vitest";
import { fastSteps } from "../engine/fast.js";

const key = (keys: string) => ["press_keys", { keys }] as const;
const win = (action: string, app?: string) => ["window", app ? { action, app } : { action }] as const;
const app = (name: string) => ["open_app", { name }] as const;

const match: Array<[string, readonly [string, Record<string, unknown>]]> = [
  ["Open Safari.", app("Safari")],
  ["can you please launch Google Chrome, please", app("Google Chrome")],
  ["start music", app("music")],
  ["switch to Visual Studio Code", app("Visual Studio Code")],
  ["open the Calculator app", app("Calculator")],
  ["close Safari", win("close", "Safari")],
  ["minimize the Terminal window", win("minimize", "Terminal")],
  ["maximize the window", win("maximize")],
  ["quit Mail", win("quit", "Mail")],
  ["full screen Safari", win("full_screen", "Safari")],
  ["make Safari full screen", win("full_screen", "Safari")],
  ["move Safari to the left half", win("left_half", "Safari")],
  ["put the window on the right half", win("right_half")],
  ["left half", win("left_half")],
  ["volume up", key("volumeup")],
  ["turn it down a bit", key("volumedown")],
  ["turn the volume down", key("volumedown")],
  ["mute", key("mute")],
  ["unmute", key("mute")],
  ["pause", key("playpause")],
  ["play the music", key("playpause")],
  ["skip this song", key("nexttrack")],
  ["previous song", key("previoustrack")],
  ["make the screen brighter", key("brightnessup")],
  ["darker screen", key("brightnessdown")],
  ["next desktop", key("ctrl+right")],
  ["go to the previous desktop", key("ctrl+left")],
  ["show desktop", key("f11")],
  ["show all windows", app("Mission Control")],
  ["take a screenshot", key("cmd+shift+3")],
  ["open a new tab", key("cmd+t")],
  ["Scroll down now.", ["scroll", { direction: "down", amount: 15 }]],
  ["scroll up a bit", ["scroll", { direction: "up", amount: 5 }]],
  ["scroll down a lot please", ["scroll", { direction: "down", amount: 40 }]],
  ["scroll to the top", key("cmd+up")],
  ["go to the bottom of the page", key("cmd+down")],
  ["next tab", key("ctrl+tab")],
  ["go to the previous tab", key("ctrl+shift+tab")],
  ["zoom in a bit", key("cmd+plus")],
  ["go to youtube.com", ["open_url", { url: "https://youtube.com" }]],
];

const noMatch = [
  "open the door", "open my Downloads folder", "open the file report.pdf", "open report.pdf", "open Safari and search for cats",
  "close this tab", "close that", "start a timer", "play some jazz on Spotify", "quit smoking tips", "open a new note",
  "scroll down and tell me the price", "scroll to the comments", "zoom in on the map", "go to the end of the month", "quit the window", "close the deal", "move it to the left half", "go to next.js", "go to the shop", "start recording",
  "don't open Safari", "close all windows", "turn it off", "mute the meeting", "open up", "minimize everything", "",
];

describe("fast path", () => {
  it("knows exact simple commands", () => {
    for (const [text, [name, args]] of match) expect([text, fastSteps(text)?.steps]).toEqual([text, [{ name, args }]]);
    expect(fastSteps("open safari")?.say).toBe("Opened Safari.");
    expect(fastSteps("volume up")?.say).toBe("");
  });

  it("leaves everything else to the brain", () => {
    for (const text of noMatch) expect([text, fastSteps(text)]).toEqual([text, null]);
  });
});
