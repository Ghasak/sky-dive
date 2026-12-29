import { useEffect, useRef, type CSSProperties } from "react";
import { burn, type Fire } from "./lib/fire";
import type { Phase } from "./session";

// A pentagon with straight sides and soft corners, the same shape as in public/icon.svg.
const GLASS =
  "M-15.53 -41.71C-6.52 -48.26 6.52 -48.26 15.53 -41.71L34.87 -27.66C43.88 -21.12 47.91 -8.71 44.47 1.88L37.09 24.62C33.64 35.21 23.09 42.88 11.95 42.88L-11.95 42.88C-23.09 42.88 -33.64 35.21 -37.09 24.62L-44.47 1.88C-47.91 -8.71 -43.88 -21.12 -34.87 -27.66Z";
const FACE =
  "M-12.94 -35.10C-5.44 -40.55 5.44 -40.55 12.94 -35.10L29.38 -23.16C36.89 -17.70 40.25 -7.36 37.38 1.47L31.10 20.78C28.23 29.61 19.44 36.00 10.16 36.00L-10.16 36.00C-19.44 36.00 -28.23 29.61 -31.10 20.78L-37.38 1.47C-40.25 -7.36 -36.89 -17.70 -29.38 -23.16Z";
const POINTER =
  "M-15.6-7.6C-17-12.6-12.4-17.6-7-15.9L16-7.8C19-6.7 20.5-4.3 20.5-1.6C20.5 1.7 18.6 4.5 15.6 5.5L10.3 7.4" +
  "C8.8 7.9 8 8.8 7.6 10.3L5.8 16.9C4.9 19.9 2.2 21.8-.9 21.8C-4.4 21.8-7.2 19.7-8.2 16.7Z";

/** Half the width of the canvas (108 px) in the unit of the fire, half the width of the drawing (64 px). */
const REACH = 108 / 64;
/** Height of the flames, and how fast they run around the edge. */
const BURNS: Partial<Record<Phase, [heat: number, spin: number]>> = {
  listening: [1.15, 0],
  speaking: [1.3, 0],
  thinking: [1.25, 1.1],
  working: [1.35, 2],
  paused: [0.55, 0],
};

export function Cloud({ phase, level }: { phase: Phase; level: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const fire = useRef<Fire | null>(null);
  useEffect(() => {
    fire.current = burn(canvas.current!, REACH);
    // The shell also says "opened" to a page that starts in a visible window.
    const off = window.sky.onShell((e) => {
      if (e === "opened" || e === "hidden") fire.current?.show(e === "opened");
    });
    return () => {
      off();
      fire.current?.show(false);
    };
  }, []);
  useEffect(() => {
    const [heat, spin] = BURNS[phase] ?? [0.9, 0];
    fire.current?.set(heat + level * 0.3, spin);
  }, [phase, level]);
  return (
    <div className="cloud" data-phase={phase} style={{ "--level": level } as CSSProperties} aria-hidden="true">
      <div className="cloud-level">
        <canvas ref={canvas} className="cloud-fire" />
        <div className="cloud-turn">
          <svg className="cloud-body" viewBox="-52 -52 104 104">
            <defs>
              <path id="glass" d={GLASS} />
              <clipPath id="glass-clip">
                <use href="#glass" />
              </clipPath>
              {/* Almost clear, so the desktop shows through. */}
              <linearGradient id="tint" x1="0.62" y1="0" x2="0.38" y2="1">
                <stop offset="0" stopColor="#e8f7ff" stopOpacity="0.16" />
                <stop offset="0.55" stopColor="#8fd0ff" stopOpacity="0.12" />
                <stop offset="1" stopColor="#ff9a3c" stopOpacity="0.26" />
              </linearGradient>
              <linearGradient id="shine" x1="0.4" y1="0" x2="0.55" y2="1">
                <stop offset="0" stopColor="#fff" stopOpacity="0.6" />
                <stop offset="1" stopColor="#fff" stopOpacity="0.02" />
              </linearGradient>
              <linearGradient id="bevel" x1="0.25" y1="0" x2="0.75" y2="1">
                <stop offset="0" stopColor="#fff" stopOpacity="0.95" />
                <stop offset="0.5" stopColor="#fff" stopOpacity="0.15" />
                <stop offset="1" stopColor="#ffdca8" stopOpacity="0.85" />
              </linearGradient>
              <filter id="soft" x="-30%" y="-30%" width="160%" height="160%">
                <feGaussianBlur stdDeviation="3" />
              </filter>
            </defs>
            <g clipPath="url(#glass-clip)">
              <use href="#glass" fill="url(#tint)" />
              <use href="#glass" fill="none" stroke="#fff" strokeWidth="9" strokeOpacity="0.4" filter="url(#soft)" />
              <path d="M-54-58H54V-18C32-22 6-19-15-11C-28-6-41 1-54 14Z" fill="url(#shine)" opacity="0.55" />
            </g>
            <path d={FACE} fill="none" stroke="url(#bevel)" strokeWidth="1.1" />
          </svg>
        </div>
        <svg viewBox="-52 -52 104 104">
          <linearGradient id="ink" x1="0.4" y1="0" x2="0.6" y2="1">
            <stop offset="0" stopColor="#fff" />
            <stop offset="1" stopColor="#ffe2b8" />
          </linearGradient>
          {/* Light with a dark edge, so it can be seen on every desktop. */}
          <path d={POINTER} fill="url(#ink)" stroke="#3a1204" strokeOpacity="0.75" strokeWidth="2.4" paintOrder="stroke" />
        </svg>
      </div>
    </div>
  );
}
