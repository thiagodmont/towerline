import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../src/cli.ts";
import { realSystem, type System } from "../src/system.ts";
import { WORKFLOWS_DIR } from "../src/workflows.ts";

let repo: string;
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "tl-import-"));
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

// Its own Towerline folder (no agent, no config): never this machine's.
const sys = (cwd = repo): System => ({
  ...realSystem(),
  cwd,
  env: { ...process.env, TOWERLINE_HOME: join(repo, ".tl") },
});

async function towerline(at: System, ...args: string[]) {
  const said = { out: "", err: "" };
  const code = await cli(args, { out: (t) => (said.out += t), err: (t) => (said.err += t) }, at);
  return { code, ...said };
}

const CI = `# kept as written
name: CI
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo checked
  deploy:
    needs: check
    runs-on: ubuntu-latest
    steps:
      - run: echo \${{ secrets.TOKEN }}
`;

const github = (name: string, text: string) => writeFileSync(join(repo, ".github", "workflows", name), text);

describe("towerline import", () => {
  it("copies the workflow as it is, lists its jobs, and says to remove the original", async () => {
    github("ci.yml", CI);
    const said = await towerline(sys(join(repo, ".github")), "import", "workflows/ci.yml");
    expect(said.code).toBe(0);
    expect(readFileSync(join(repo, WORKFLOWS_DIR, "ci.yml"), "utf8")).toBe(CI);
    expect(said.out).toBe("ci/check   runs here\nci/deploy  can't run here: the secret `TOKEN` · needs check\n");
    expect(said.err).toContain("towerline import: copied .github/workflows/ci.yml to .towerline/workflows/ci.yml\n");
    expect(said.err).toContain("towerline import: 1 of 2 jobs can't run here yet, for the reasons above");
    expect(said.err).toContain(
      "GitHub still starts .github/workflows/ci.yml: remove it (`git rm .github/workflows/ci.yml`) once its jobs run here",
    );
    // The original stays.
    expect(existsSync(join(repo, ".github", "workflows", "ci.yml"))).toBe(true);
  });

  it("never overwrites a workflow, of the same name or the same stem", async () => {
    github("ci.yml", CI);
    mkdirSync(join(repo, WORKFLOWS_DIR), { recursive: true });
    writeFileSync(
      join(repo, WORKFLOWS_DIR, "ci.yaml"),
      "on: push\njobs:\n  x:\n    runs-on: y\n    steps: [{run: echo}]\n",
    );
    const said = await towerline(sys(), "import", ".github/workflows/ci.yml");
    expect(said).toMatchObject({ code: 1, out: "" });
    expect(said.err).toContain(".towerline/workflows/ci.yaml is there already: Towerline never overwrites a workflow");
    expect(existsSync(join(repo, WORKFLOWS_DIR, "ci.yml"))).toBe(false);
    rmSync(join(repo, WORKFLOWS_DIR, "ci.yaml"));
    expect((await towerline(sys(), "import", ".github/workflows/ci.yml")).code).toBe(0);
    // A valid workflow, changed: refused by the name it would take, never copied over the one there.
    github("ci.yml", CI.replace("echo checked", "echo changed"));
    const again = await towerline(sys(), "import", ".github/workflows/ci.yml");
    expect(again.code).toBe(1);
    expect(again.err).toContain(".towerline/workflows/ci.yml is there already");
    expect(readFileSync(join(repo, WORKFLOWS_DIR, "ci.yml"), "utf8")).toBe(CI);
    // Another case of the same name is the same workflow: `CI.yml` is `ci.yml` on a Mac.
    github("Ci.yml", CI);
    expect((await towerline(sys(), "import", ".github/workflows/Ci.yml")).err).toContain("is there already");
  });

  it("says when it can't copy, and never overwrites what is there", async () => {
    github("ci.yml", CI);
    const workflows = join(repo, WORKFLOWS_DIR);
    mkdirSync(workflows, { recursive: true });
    // A folder it can't write to (root writes through its mode: nothing to see then).
    if (process.getuid?.() !== 0) {
      chmodSync(workflows, 0o500);
      try {
        const said = await towerline(sys(), "import", ".github/workflows/ci.yml");
        expect(said.code).toBe(1);
        expect(said.err).toContain("can't copy it to .towerline/workflows/ci.yml:");
      } finally {
        chmodSync(workflows, 0o700);
      }
    }
    // A name the listing doesn't take for a workflow (`.YML`), but a Mac's file system takes for `ci.yml`: refused.
    writeFileSync(join(workflows, "ci.YML"), "not a workflow");
    // Whether this file system takes `ci.yml` for `ci.YML` (a Mac's, by default), asked before the import makes one.
    const caseless = existsSync(join(workflows, "ci.yml"));
    const clash = await towerline(sys(), "import", ".github/workflows/ci.yml");
    if (caseless) {
      expect(clash.code).toBe(1);
      expect(clash.err).toContain(".towerline/workflows/ci.yml is there already");
      expect(readFileSync(join(workflows, "ci.YML"), "utf8")).toBe("not a workflow");
    } else expect(clash.code).toBe(0);
  });

  it("says GitHub starts only the workflows right in .github/workflows", async () => {
    mkdirSync(join(repo, ".github", "workflows", "sub"));
    github(join("sub", "ci.yml"), CI);
    const said = await towerline(sys(), "import", ".github/workflows/sub/ci.yml");
    expect(said.code).toBe(0);
    expect(said.err).not.toContain("GitHub still starts");
  });

  it("copies nothing GitHub's parser refuses", async () => {
    github("bad.yml", "on: push\njobs:\n  x:\n    steps: [{run: echo}]\n");
    const said = await towerline(sys(), "import", ".github/workflows/bad.yml");
    expect(said.code).toBe(1);
    expect(said.err).toContain("towerline import: .github/workflows/bad.yml: ");
    expect(said.err).toContain("nothing was copied");
    expect(existsSync(join(repo, WORKFLOWS_DIR, "bad.yml"))).toBe(false);
  });

  it("takes a workflow from elsewhere, with the project's actions, and says what is wrong in its settings", async () => {
    writeFileSync(
      join(repo, "build.yaml"),
      "on: push\njobs:\n  b:\n    runs-on: macos-latest\n    steps:\n      - uses: acme/thing@v1\n",
    );
    mkdirSync(join(repo, ".towerline"));
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "actions:\n  acme/thing: skip\n");
    const said = await towerline(sys(), "import", "build.yaml");
    expect(said).toMatchObject({ code: 0, out: "build/b  runs here\n" });
    expect(said.err).not.toContain("GitHub still starts");
    writeFileSync(join(repo, "other.yml"), "on: push\njobs:\n  o:\n    runs-on: x\n    steps: [{run: echo}]\n");
    writeFileSync(join(repo, ".towerline", "towerline.yml"), "nope: 1\n");
    const broken = await towerline(sys(), "import", "other.yml");
    expect(broken.code).toBe(0);
    expect(broken.err).toContain("unknown key");
    expect(broken.out).toBe("other/o  runs here\n");
  });

  it("says, as towerline jobs does, where its jobs can't go and what the settings say wrong of them", async () => {
    github("ci.yml", CI);
    mkdirSync(join(repo, ".towerline"), { recursive: true });
    writeFileSync(
      join(repo, ".towerline", "towerline.yml"),
      "jobs:\n  ci/check: { weight: 4 }\n  ci/deploy: { skip: [nope] }\n",
    );
    const said = await towerline(sys(), "import", ".github/workflows/ci.yml");
    expect(said.code).toBe(0);
    expect(said.out).toContain("ci/check   can't run here: its weight, 4, is more than any of its targets takes");
    expect(said.err).toContain("`jobs: ci/deploy: skip`: .towerline/workflows/ci.yml's `ci/deploy` has no step `nope`");
  });

  it("says what is wrong: usage, no repository, no file, not a workflow, one that is there already", async () => {
    expect(await towerline(sys(), "import")).toMatchObject({ code: 2, err: expect.stringContaining("usage:") });
    expect(await towerline(sys(), "import", "--json", "x.yml")).toMatchObject({
      code: 2,
      err: expect.stringContaining("unknown option `--json`"),
    });
    expect(await towerline(sys(tmpdir()), "import", "x.yml")).toMatchObject({
      code: 1,
      err: expect.stringContaining("not in a git repository"),
    });
    expect(await towerline(sys(), "import", "nope.yml")).toMatchObject({
      code: 1,
      err: expect.stringContaining("no such file: nope.yml"),
    });
    writeFileSync(join(repo, "notes.txt"), "x");
    expect(await towerline(sys(), "import", "notes.txt")).toMatchObject({
      code: 1,
      err: expect.stringContaining("notes.txt isn't a workflow"),
    });
    mkdirSync(join(repo, WORKFLOWS_DIR), { recursive: true });
    writeFileSync(join(repo, WORKFLOWS_DIR, "ci.yml"), CI);
    expect(await towerline(sys(), "import", ".towerline/workflows/ci.yml")).toMatchObject({
      code: 1,
      err: expect.stringContaining("is in .towerline/workflows already"),
    });
  });
});
