import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { CLOUD_TARGETS } from "../src/targets.ts";

/* The website's docs (site/content/docs): a page for each place a job can run, and links that lead somewhere. */

const DOCS = join(import.meta.dir, "..", "site", "content", "docs");
/** Each page by its address, without what is in a block of code: `/docs/targets/boat`. */
const pages = new Map(
  [...new Glob("**/*.mdx").scanSync({ cwd: DOCS })].map((file) => [
    `/docs/${file.replace(/\.mdx$/, "")}`.replace(/\/index$/, ""),
    readFileSync(join(DOCS, file), "utf8").replace(/^```[\s\S]*?^```/gm, ""),
  ]),
);
const page = (path: string) => pages.get(path) ?? "";
const sections = (path: string) => [...page(path).matchAll(/^## (.*)$/gm)].map(([, heading]) => heading as string);

/** What a link to a page may name after `#`: its headings, and what is folded away (`<Accordion id="…">`). */
function anchors(path: string): Set<string> {
  const names = [...page(path).matchAll(/^##+ (.*)$/gm)].map(([, heading]) =>
    (heading as string)
      .toLowerCase()
      .replace(/[^\w\- ]/g, "")
      .replaceAll(" ", "-"),
  );
  return new Set([...names, ...[...page(path).matchAll(/\bid="([\w-]+)"/g)].map(([, id]) => id as string)]);
}

describe("the pages of the places a job can run", () => {
  /** In this order; a page may have more between them. */
  const SHAPE = [
    "What you need",
    "Set it up",
    "Run your first job",
    "Limits and cost",
    "When it fails",
    "How it works",
    "Read more",
  ];
  const kinds = [...Object.keys(CLOUD_TARGETS), "machine"];

  it("are there for each target, in one shape, from what one needs to a first job", () => {
    for (const kind of kinds) {
      const has = sections(`/docs/targets/${kind}`).filter((heading) => SHAPE.includes(heading));
      expect([kind, has]).toEqual([kind, SHAPE]);
    }
  });

  it("are compared on one page, and listed beside it", () => {
    const listed = JSON.parse(readFileSync(join(DOCS, "targets", "meta.json"), "utf8")).pages as string[];
    for (const kind of kinds) {
      expect(page("/docs/targets/choose")).toContain(`(/docs/targets/${kind})`);
      expect(listed).toContain(kind);
    }
  });

  it("say how to turn one on without turning another off", () => {
    // GitHub's is on by default, and a machine is added another way.
    for (const kind of Object.keys(CLOUD_TARGETS).filter((name) => name !== "github")) {
      expect(page(`/docs/targets/${kind}`) + readFileSync(join(DOCS, "targets", `${kind}.mdx`), "utf8")).toContain(
        `towerline config add targets ${kind}`,
      );
    }
  });
});

it("links between the docs' pages lead to a page, and to a section it has", () => {
  const wrong: string[] = [];
  let found = 0;
  for (const [from, text] of pages) {
    for (const [, to, anchor] of text.matchAll(/\]\((\/docs[\w/-]*)?(?:#([\w-]+))?\)/g)) {
      if (to === undefined && anchor === undefined) continue;
      found++;
      const path = to ?? from;
      if (!pages.has(path) || (anchor !== undefined && !anchors(path).has(anchor))) {
        wrong.push(`${from}: ${path}${anchor === undefined ? "" : `#${anchor}`}`);
      }
    }
  }
  expect(wrong).toEqual([]);
  expect(found).toBeGreaterThan(150);
});
