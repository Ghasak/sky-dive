import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { SkyBridge } from "../shared/types";
import { Cloud } from "./Cloud";
import type { Phase, Session } from "./session";
import { useSession } from "./useSession";

declare global {
  interface Window {
    sky: SkyBridge;
  }
}

const WORDS: Record<Phase, string> = {
  starting: "Starting",
  listening: "Listening",
  thinking: "Thinking",
  working: "Working",
  speaking: "Speaking",
  paused: "Paused",
  ready: "Ready",
};

const NEEDS: Record<Session["missing"][number], string> = {
  accessibility: "Allow Accessibility so I can click and type.",
  screen: "Allow Screen Recording so I can see the screen.",
};

const Icon = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
    {children}
  </svg>
);

export function App() {
  const s = useSession();
  const root = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState("");
  const [faded, setFaded] = useState(false);

  useEffect(() => {
    const el = root.current!;
    const observer = new ResizeObserver(() => window.sky.resize(Math.ceil(el.offsetWidth), Math.ceil(el.offsetHeight)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setFaded(false), [s.answer]);

  const typing = s.mode === "typing";
  const paused = s.phase === "paused";
  const settled = s.phase === "listening" || s.phase === "ready";
  const word =
    s.muted && !typing && settled ? "Muted" : (s.phase === "working" && s.action) || WORDS[s.phase];
  const said = s.heard || (faded ? "" : s.answer);
  const micLabel = typing ? "Talk instead" : !s.open ? "Start listening" : s.muted ? "Unmute microphone" : "Mute microphone";

  function onKeyDown(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (draft.trim()) {
        s.send(draft.trim());
        setDraft("");
      } else if (paused) s.resume();
    } else if (e.key === "Escape" && draft) {
      // Clearing the draft must not also count towards "Esc twice stops the task".
      e.stopPropagation();
      setDraft("");
    }
  }

  return (
    <div className="app" ref={root}>
      <div className="top">
        <button className="extra left" onClick={typing ? s.toggleMode : s.toggleMute} aria-label={micLabel} title={micLabel}>
          <Icon>
            <rect x="9" y="3" width="6" height="11" rx="3" />
            <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
            {s.muted && !typing && <path d="M4 4l16 16" />}
          </Icon>
        </button>
        <Cloud phase={s.phase} level={s.level} />
        <button className="extra right" onClick={() => window.sky.hide()} aria-label="Hide" title="Hide">
          <Icon>
            <path d="M7 7l10 10M17 7L7 17" />
          </Icon>
        </button>
      </div>

      <div className={typing ? "pill typing" : "pill"}>
        <span className={typing ? "sr" : "word"} role="status" aria-live="polite" title={word}>
          {word}
        </span>
        {typing && (
          <textarea
            autoFocus
            rows={1}
            aria-label="Message"
            placeholder={paused ? "Return to continue" : s.phase === "ready" ? "Type a task" : word}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />
        )}
        {paused && !draft && (
          <button className="action" autoFocus={!typing} onClick={s.resume}>
            Continue
          </button>
        )}
        <button className="stop" onClick={s.stop} aria-label="Stop" title="Stop" />
      </div>

      {said && (
        <div
          className={s.heard ? "bubble heard" : settled ? "bubble leaving" : "bubble"}
          onAnimationEnd={() => setFaded(true)}
        >
          {said}
        </div>
      )}

      {s.missing.map((kind) => (
        <div className="card" key={kind}>
          <p>{NEEDS[kind]}</p>
          <button className="action" onClick={() => void window.sky.requestPermission(kind)}>
            Allow
          </button>
        </div>
      ))}

      {s.error && (
        <div className="card" role="alert">
          <p>{s.error}</p>
          <button className="action" onClick={s.dismissError}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
