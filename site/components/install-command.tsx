"use client";
import { useState } from "react";
import { installCommand } from "@/lib/shared";

/** The install command as a black block with a Copy cap: the page's primary action. */
export function InstallCommand({ className = "", onYellow = false }: { className?: string; onYellow?: boolean }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(installCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className={`flex max-w-full items-stretch ${className}`}>
      <code className="flex min-w-0 items-center bg-ink px-4 py-3.5 font-mono text-[0.95rem] text-paper sm:px-5 sm:text-lg sm:whitespace-nowrap">
        <span aria-hidden="true" className="mr-3 select-none text-local">
          $
        </span>
        <span>
          {installCommand.split("/").map((part, i, all) => (
            <span key={part}>
              {part}
              {i < all.length - 1 ? (
                <>
                  /<wbr />
                </>
              ) : null}
            </span>
          ))}
        </span>
      </code>
      <button
        type="button"
        onClick={copy}
        className={`shrink-0 cursor-pointer px-4 font-semibold text-ink transition-colors active:translate-y-px sm:px-5 sm:text-lg ${
          onYellow ? "border-[3px] border-l-0 border-ink bg-paper hover:bg-wash" : "bg-local hover:bg-[#ffcd2e]"
        }`}
        aria-label={copied ? "Copied the install command" : "Copy the install command"}
      >
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}
