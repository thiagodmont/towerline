"use client";
import { useEffect, useState } from "react";

/** What the example job says at each station, in the words `towerline ls` uses. */
const STATES: Record<string, { label: string; detail: string; done?: boolean }> = {
  why: { label: "web › e2e", detail: "waiting, 2nd in line" },
  how: { label: "web › e2e", detail: "waiting, 1st in line" },
  see: { label: "web › e2e", detail: "running on local" },
  add: { label: "web › e2e", detail: "passed", done: true },
};

/**
 * An example job riding the queue line while the visitor reads: it sits on the line, sticky, and says where it is
 * as each station passes. Purely illustrative: hidden from assistive technology.
 */
export function JobRider({ stations }: { stations: string[] }) {
  const [at, setAt] = useState(stations[0] ?? "why");

  useEffect(() => {
    const seen = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) seen.set(entry.target.id, entry.intersectionRatio);
        let best = "";
        let ratio = 0;
        for (const id of stations) {
          const r = seen.get(id) ?? 0;
          if (r > ratio) {
            best = id;
            ratio = r;
          }
        }
        if (best) setAt(best);
      },
      { threshold: [0, 0.15, 0.3, 0.5, 0.75, 1], rootMargin: "-35% 0px -35% 0px" },
    );
    for (const id of stations) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [stations]);

  const state = STATES[at] ?? STATES.why;
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-[var(--line-x)] z-10 w-0">
      <div className="sticky top-[58vh] h-0">
        <div className="relative w-max -translate-x-1/2">
          <div
            className={`h-14 w-[calc(var(--line-w)-8px)] min-w-2 rounded-full border-[3px] border-ink transition-colors duration-500 ${
              state.done ? "bg-paper" : "bg-local"
            }`}
          />
          <div className="absolute top-1/2 right-[calc(100%+14px)] hidden -translate-y-1/2 text-right whitespace-nowrap xl:block">
            <div className="font-mono text-sm font-bold">{state.label}</div>
            <div className="font-mono text-sm text-quiet transition-opacity">{state.detail}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
