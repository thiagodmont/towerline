/** Towerline's wordmark: the name beside a station disc on a short stretch of the queue line. */
export function Wordmark({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2.5 font-display text-[1.375rem] leading-none ${className}`}>
      <svg aria-hidden="true" width="30" height="18" viewBox="0 0 30 18" className="shrink-0">
        <rect x="0" y="6" width="30" height="6" fill="currentColor" />
        <circle cx="15" cy="9" r="6.5" fill="var(--paper)" stroke="currentColor" strokeWidth="3" />
      </svg>
      Towerline
    </span>
  );
}
