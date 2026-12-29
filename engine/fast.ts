import type { Step } from "./memory.js";

type Fast = { steps: Step[]; say: string };

/** The request without sentence punctuation and polite words, in its own case. Keeps google.com, 1,000, c++ and c#. */
export function tidy(text: string): string {
  return text
    .replace(/’/g, "'")
    .replace(/["“”()[\]{}…–—]/g, " ")
    .replace(/[.,!?;:]+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^((hey|ok|okay|please|can you|could you|would you|will you)( |$))+/i, "")
    .replace(/( please)+$/i, "");
}

const BIT = "( a (bit|little|little bit))?";
const SOUND = "(the )?(volume|sound)";
const LIGHT = "(the )?(screen )?brightness";

// Whole requests only: pattern, key, spoken answer.
const PHRASES = (
  [
    [`(turn it up|(turn )?${SOUND} up|turn up ${SOUND}|(increase|raise) ${SOUND}|(make it )?louder)${BIT}`, "volumeup"],
    [`(turn it down|(turn )?${SOUND} down|turn down ${SOUND}|(lower|decrease|reduce) ${SOUND}|(make it )?(quieter|softer))${BIT}`, "volumedown"],
    [`(un)?mute( (the )?(volume|sound|audio|mac))?`, "mute"],
    [`(play|pause)( (the )?(music|song|video))?|resume (the )?(music|song|video)`, "playpause"],
    [`((play|skip to) )?(the )?next (song|track)|skip (this|the) (song|track)`, "nexttrack"],
    [`(play )?(the )?(previous|last) (song|track)|go back a (song|track)`, "previoustrack"],
    [`((turn )?${LIGHT} up|turn up ${LIGHT}|(increase|raise) ${LIGHT}|(make )?(the )?screen brighter|brighter screen)${BIT}`, "brightnessup"],
    [`((turn )?${LIGHT} down|turn down ${LIGHT}|(lower|decrease|reduce) ${LIGHT}|dim the screen|(make )?(the )?screen (darker|dimmer)|darker screen)${BIT}`, "brightnessdown"],
    [`((go|switch|move) to )?(the )?next (desktop|space)`, "ctrl+right", "Switched desktop."],
    [`((go|switch|move) (back )?to )?(the )?previous (desktop|space)`, "ctrl+left", "Switched desktop."],
    [`show (me )?((the|my) )?desktop`, "f11", "Showed the desktop."],
    [`(take )?(a )?screen ?shot`, "cmd+shift+3", "Took a screenshot."],
    [`((open|make) )?(a )?new tab`, "cmd+t", "Opened a new tab."],
    [`((go|switch|move) to )?(the )?next tab`, "ctrl+tab"],
    [`((go|switch|move) (back )?to )?(the )?previous tab`, "ctrl+shift+tab"],
    [`zoom in${BIT}`, "cmd+plus"],
    [`zoom out${BIT}`, "cmd+minus"],
    [`(scroll|go|jump) (back |all the way )?(up )?to (the )?(very )?top( of (the|this) page)?`, "cmd+up"],
    [`(scroll|go|jump) (all the way )?(down )?to (the )?(very )?(bottom|end)( of (the|this) page)?`, "cmd+down"],
  ] as Array<[string, string, string?]>
).map(([pattern, keys, say = ""]) => ({ pattern: new RegExp(`^(?:${pattern})$`, "i"), keys, say }));

// Words that show the request is about something else than an app.
const NOT_APP = new Set(
  ("a an the my your our this that these those it its them all every new next previous last again and or then with for to " +
    "in on of at from by up down over out off some any file folder document page tab tabs window windows note timer link " +
    "email message mode recording tips here there one everything").split(" "),
);

function appName(name: string): string | null {
  const words = name.split(" ");
  const fits = (w: string) => /^[\p{L}\p{N}][\p{L}\p{N}+'-]*$/u.test(w) && !NOT_APP.has(w.toLowerCase());
  // A first word like "smoking" or "recording" is an activity, not an app.
  return words.length <= 3 && words.every(fits) && !/^\S{2,}ing\b/i.test(words[0]) ? name : null;
}

/** "" is the window in front, null is not a window we know. */
function windowTarget(raw: string): string | null {
  if (/^((the|this) )?window$/i.test(raw)) return "";
  const m = /^(?:the (.+) (?:window|app)|(.+?)(?: window| app)?)$/i.exec(raw);
  return m ? appName(m[1] ?? m[2]) : null;
}

const one = (name: string, args: Record<string, unknown>, say: string): Fast => ({ steps: [{ name, args }], say });
const DONE: Record<string, string> = { close: "Closed", minimize: "Minimized", maximize: "Maximized", quit: "Quit" };

/** "open" or a window action, on the named app, or on the window in front when `app` is "". */
export function appSteps(action: string, app: string): Fast {
  const who = app ? app.replace(/^./, (c) => c.toUpperCase()) : "the window";
  if (action === "open") return one("open_app", { name: app }, `Opened ${who}.`);
  const say =
    action === "full_screen"
      ? "Switched full screen."
      : action.endsWith("_half")
        ? `Moved ${who} to the ${action.slice(0, -5)} half.`
        : `${DONE[action]} ${who}.`;
  return one("window", app ? { action, app } : { action }, say);
}

/** The steps for an exact simple command, so it needs no brain. null when there is any doubt. */
export function fastSteps(text: string): Fast | null {
  if (text.length > 80) return null;
  const t = tidy(text);

  const phrase = PHRASES.find((p) => p.pattern.test(t));
  if (phrase) return one("press_keys", { keys: phrase.keys }, phrase.say);
  if (/^(show (me )?all (of )?((the|my) )?(open )?windows|mission control)$/i.test(t)) {
    return one("open_app", { name: "Mission Control" }, "Showed all windows.");
  }

  const scroll = /^(?:keep )?scroll(?:ing)?(?: (?:the|this) page)?( up| down)?( a (?:bit|little|little bit)| a lot| more| further| again)?(?: now)?$/i.exec(t);
  if (scroll) {
    const amount = /bit|little/.test(scroll[2] ?? "") ? 5 : /lot/.test(scroll[2] ?? "") ? 40 : 15;
    return one("scroll", { direction: /up/i.test(scroll[1] ?? "") ? "up" : "down", amount }, "");
  }

  const site = /^go to ((?:[a-z0-9-]+\.)+([a-z]{2,}))$/i.exec(t);
  if (site) {
    if (/^(pdf|png|jpe?g|gif|txt|docx?|xlsx?|pptx?|zip|md|js|ts|py|sh|mov|csv|json|html?|swift|log|key|pages)$/i.test(site[2])) return null;
    return one("open_url", { url: `https://${site[1].toLowerCase()}` }, `Opened ${site[1]}.`);
  }

  const half = /^(?:(?:move|put|snap|send) (?:(.+?) )??)?(?:(?:to|on|into) )?(?:the )?(left|right) half(?: of (?:the|my) screen)?$/i.exec(t);
  if (half) {
    const app = half[1] ? windowTarget(half[1]) : "";
    return app === null ? null : appSteps(`${half[2].toLowerCase()}_half`, app);
  }

  if (/^(go )?full[- ]?screen$/i.test(t)) return appSteps("full_screen", "");
  const win = /^(?:(close|minimi[sz]e|maximi[sz]e|quit|full[- ]?screen) (.+)|make (.+) full[- ]?screen)$/i.exec(t);
  if (win) {
    const verb = (win[1] ?? "full").toLowerCase();
    const app = windowTarget(win[2] ?? win[3]);
    if (app === null || (verb === "quit" && !app)) return null;
    const action = verb.startsWith("full") ? "full_screen" : verb.startsWith("mini") ? "minimize" : verb.startsWith("maxi") ? "maximize" : verb;
    return appSteps(action, app);
  }

  const open = /^(?:open|launch|start|switch to)(?: up)? (?:the (.+?) app|(.+?)(?: app)?)$/i.exec(t);
  const name = open && appName(open[1] ?? open[2]);
  return name ? appSteps("open", name) : null;
}
