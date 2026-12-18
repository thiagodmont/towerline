"use client";
import { useEffect, useState } from "react";

/** What the example job says at each station, in the words `towerline ls` uses. */
const STATES: Record<string, { label: string; detail: string; fill: string }> = {
  why: { label: "storefront › ci/e2e", detail: "waiting, 2nd in line", fill: "bg-ink border-paper" },
  how: { label: "storefront › ci/e2e", detail: "waiting, 1st in line", fill: "bg-ink border-paper" },
  see: { label: "storefront › ci/e2e", detail: "running on boat", fill: "bg-boat border-ink" },
  add: { label: "storefront › ci/e2e", detail: "passed on boat", fill: "bg-boat border-ink" },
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
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-y-0 left-[var(--line-x)] z-[4] hidden w-0 pt-36 xl:block"
    >
      <div className="sticky top-[58vh] h-0">
        <div className="relative w-max -translate-x-1/2">
          <div
            className={`h-24 w-[calc(var(--line-w)-6px)] rounded-full border-[4px] transition-colors duration-500 ${state.fill}`}
          />
          <div className="absolute top-1/2 right-[calc(100%+14px)] -translate-y-1/2 text-right whitespace-nowrap">
            <div className="font-mono text-sm font-bold">{state.label}</div>
            <div className="text-sm text-quiet">{state.detail}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
