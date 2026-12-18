import { Markdown } from "fumadocs-core/content/md";
import { remarkGfm } from "fumadocs-core/mdx-plugins/remark-gfm";
import type { Metadata } from "next";
import { repoUrl } from "@/lib/shared";
import { changelog } from "@/lib/towerline";

export const metadata: Metadata = {
  title: "Changelog",
  description: "What changed in each release of Towerline, newest first.",
  alternates: { canonical: "/changelog" },
};

export default async function ChangelogPage() {
  return (
    <main className="px-5 pt-10 pb-24 sm:px-8 md:pt-16 xl:pl-[calc(var(--line-x)+5.5rem)]">
      <h1 className="font-display text-[3rem] leading-[0.92] md:text-[4.5rem]">Changelog</h1>
      <p className="mt-6 max-w-[60ch] text-lg leading-relaxed">
        Each release, newest first. Binaries and checksums are on{" "}
        <a href={`${repoUrl}/releases`} className="prose-link font-semibold">
          GitHub Releases
        </a>
        .
      </p>
      <div className="changelog mt-14 max-w-[78ch]">
        <Markdown remarkPlugins={[remarkGfm]}>{changelog()}</Markdown>
      </div>
    </main>
  );
}
