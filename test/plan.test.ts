import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

/*
 * The plan is in parts (docs/plan), which docs/PLAN.md lists: what names a section of it, in the code, the tests or the
 * docs, names one that is there.
 */

const root = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

const PLAN = "docs/PLAN.md";
const PARTS = readdirSync(join(root, "docs", "plan")).map((file) => `docs/plan/${file}`);

/** A Markdown file's headings, but for its title: those in a block of code are none. */
function headings(file: string): string[] {
  const text = read(file).replace(/^```[\s\S]*?^```/gm, "");
  return [...text.matchAll(/^##+ (.*)$/gm)].map(([, heading]) => heading as string);
}
/** As it is named: without its command or its card (`Boat's boxes (`boat`, TOW-34)`). */
const nameOf = (heading: string) => heading.replace(/\s*\((?:`|TOW-).*\)$/, "");
/** The words after `#` in a link to a heading, as GitHub makes them. */
const anchorOf = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w\- ]/g, "")
    .replaceAll(" ", "-");

const names = new Map([PLAN, ...PARTS].map((file) => [file, headings(file).map(nameOf)]));
const all = [...names.values()].flat();

/** The files that may name a section: all but what is installed or built. */
const FILES = [
  ...new Glob("{src,test,docs,menubar,launcher,scripts,.towerline,.github,.githooks}/**/*").scanSync({
    cwd: root,
    dot: true,
  }),
  ...new Glob("site/{content,app,components,lib}/**/*").scanSync({ cwd: root }),
  ...new Glob("*.md").scanSync({ cwd: root }),
].filter(
  (file) => /(?:\.(?:ts|tsx|js|md|mdx|yml|sh|swift|c)|\.githooks\/[\w-]+)$/.test(file) && !/\/build\//.test(file),
);

/** A file's text with each comment on one line, as a name may be over two. */
const flat = (file: string) => read(file).replace(/\s*\n\s*(?:(?:\*|\/\/|#) )?/g, " ");

describe("the plan", () => {
  it("is short, and each of its parts is one that can be read whole", () => {
    expect(words(read(PLAN))).toBeLessThan(3000);
    expect(PARTS.filter((file) => words(read(file)) > 4000)).toEqual([]);
  });

  it("lists every part, with its sections", () => {
    const listed = [...read(PLAN).matchAll(/^- \[[\w-]+\]\((plan\/[\w-]+\.md)\)(.*\n(?: {2}.*\n)*)/gm)].map(
      ([, file, its]) => {
        const [, ...sections] = (its as string).replace(/\s+/g, " ").split("› ");
        return [`docs/${file}`, sections.map((name) => name.replace(/[ ·]+$/, ""))];
      },
    );
    expect(Object.fromEntries(listed)).toEqual(Object.fromEntries(PARTS.map((file) => [file, names.get(file) ?? []])));
  });

  it("has each section that is named as in one of its files", () => {
    const wrong: string[] = [];
    let found = 0;
    for (const file of FILES) {
      for (const { 1: at, index, 0: whole } of flat(file).matchAll(/(docs\/(?:PLAN|plan\/[\w-]+)\.md)`? › /g)) {
        found++;
        const rest = flat(file).slice(index + whole.length);
        // A section of a part may be named as the plan's: its list says where it is.
        const its = at === PLAN ? all : (names.get(at as string) ?? []);
        if (!its.some((name) => rest.startsWith(name) || rest.startsWith(`${name.split(",")[0]}`))) {
          wrong.push(`${file}: ${at} › ${rest.slice(0, 50)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(80);
  });

  it("has what each link to it leads to", () => {
    const wrong: string[] = [];
    let found = 0;
    for (const file of FILES) {
      for (const [, at, anchor] of read(file).matchAll(/(docs\/(?:PLAN|plan\/[\w-]+)\.md)(?:#([\w-]+))?/g)) {
        found++;
        const there = existsSync(join(root, at as string));
        if (!there || (anchor !== undefined && !headings(at as string).some((its) => anchorOf(its) === anchor))) {
          wrong.push(`${file}: ${at}${anchor === undefined ? "" : `#${anchor}`}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(100);
  });

  it("has the sections that its own files name (`› Locks`), whichever has them", () => {
    // A rule in bold is named so too, in the file it is in.
    const wrong: string[] = [];
    let found = 0;
    for (const file of [PLAN, ...PARTS]) {
      const text = flat(file);
      const rules = [...text.matchAll(/\*\*(.+?)\*\*/g)].map(([, rule]) => rule as string);
      for (const { 0: whole, index } of text.matchAll(/(?:[(|:;] ?|\bis )› /g)) {
        found++;
        const rest = text.slice(index + whole.length);
        const known = [...all, ...rules].some((name) => rest.startsWith(name.split(",")[0] as string));
        if (!known) wrong.push(`${file}: › ${rest.slice(0, 50)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(30);
  });
});
