import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lock, withoutGitEnv } from "../src/checkout.ts";
import {
  type ContainOptions,
  type ContainSpec,
  contain,
  hasContainers,
  noContainers,
  notOurs,
  resultOf,
  sized,
  sweep,
  sweepHere,
} from "../src/container.ts";
import type { Box, Engine, Image } from "../src/engines.ts";
import { removeTree } from "../src/files.ts";
import { paths } from "../src/paths.ts";
import type { Container } from "../src/routing.ts";
import { realSystem, type StopSignal, type System } from "../src/system.ts";
import { until } from "./until.ts";

let top: string;
let repo: string;
let home: string;
beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), "tl-box-"));
  [repo, home] = [join(top, "repo"), join(top, "home")];
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "gone.txt"), "gone\n");
  git("add", "-A");
  git("commit", "-qm", "one");
});
afterEach(() => removeTree(top));

function git(...args: string[]): string {
  const env = { ...withoutGitEnv(process.env), GIT_CONFIG_GLOBAL: "/dev/null" };
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", repo, ...args],
    { env },
  );
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
}

/** The host's folder a container sees as `/towerline/<name>`. */
const seen = (box: Box, name: string) => box.mounts.find(({ to }) => to === `/towerline/${name}`)?.from as string;
const quoted = (path: string) => `'${path}'`;
/** What a job that passed leaves. */
const passes = (box: Box, outputs = "{}") =>
  `printf '%s' '{"result":"success","outputs":${outputs}}' > ${quoted(join(seen(box, "run"), "result.json"))}`;

/** An engine that runs a script on this machine in place of the container, and remembers what it has. */
class FakeEngine implements Engine {
  readonly called = "a fake";
  readonly has = { images: new Set<string>(), networks: new Set<string>(), containers: new Set<string>() };
  readonly boxes: Box[] = [];
  readonly pulled: string[] = [];
  /** The ids of images, but for those whose id is their name's. */
  readonly ids: Record<string, string> = {};
  volumes: string[] = [];
  why: string | undefined;
  removes = true;
  constructor(readonly script: (box: Box) => string = passes) {}
  unavailable = async () => this.why;
  readonly #id = (image: string) => this.ids[image] ?? `sha256:${image}`;
  image = async (name: string): Promise<Image | undefined> =>
    this.has.images.has(name) ? { id: this.#id(name), volumes: this.volumes } : undefined;
  imageIds = async () => new Set([...this.has.images].map(this.#id));
  pull(image: string): string[] {
    this.pulled.push(image);
    if (image === "missing") return ["sh", "-c", "exit 1"];
    if (image === "slow") return ["sleep", "30"];
    if (image !== "nowhere") this.has.images.add(image);
    return ["sh", "-c", "sleep 0.05; echo quiet"];
  }
  removeImage = async (image: string) => void this.has.images.delete(image);
  addNetwork = async (name: string) => void this.has.networks.add(name);
  async remove(name: string): Promise<boolean> {
    if (!this.removes) return false;
    this.has.containers.delete(name);
    this.has.networks.delete(name);
    return true;
  }
  async run(box: Box): Promise<string[]> {
    this.boxes.push(box);
    this.has.containers.add(box.name);
    return ["sh", "-c", this.script(box)];
  }
}

function start(
  engine: Engine | string,
  change: Partial<ContainSpec> = {},
  options: ContainOptions = {},
  sys: Partial<System> = {},
) {
  const handlers = new Set<(signal: StopSignal) => void>();
  const id = crypto.randomUUID();
  const [file, result] = [join(top, `${id}.json`), join(top, `${id}.result.json`)];
  const spec: ContainSpec = {
    container: { image: "node:24" },
    share: 0.5,
    steps: { command: "t/a" },
    result,
    ...change,
  };
  writeFileSync(file, JSON.stringify(spec));
  let err = "";
  const ended = contain(
    [file],
    { out: () => {}, err: (text) => (err += text) },
    {
      ...realSystem(),
      cwd: repo,
      env: { ...process.env, TOWERLINE_HOME: home, SECRET: "hidden", TOWERLINE_TARGET: "machine" },
      cores: 8,
      onSignal(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      ...sys,
    },
    {
      engine,
      memory: 16 * 1024 ** 3,
      graceMs: 50,
      program: async (_s, _d, to) => writeFileSync(to, "bin"),
      ...options,
    },
  );
  return {
    stop: () => [...handlers].forEach((h) => h("SIGTERM")),
    ended: ended.then((code) => ({
      code,
      err,
      result: existsSync(result) ? JSON.parse(readFileSync(result, "utf8")) : undefined,
    })),
    said: () => err,
  };
}
const left = () => readdirSync(paths(home).containers).filter((name) => name !== "images");

describe("a job in a container", () => {
  it("runs towerline's steps there, and all it had is removed", async () => {
    const engine = new FakeEngine((box) => `echo hello; ${passes(box, '{"n":"1"}')}`);
    const { code, err, result } = await start(engine).ended;
    expect({ code, result }).toEqual({ code: 0, result: { result: "success", outputs: { n: "1" } } });
    expect(err).toBe(
      "towerline: downloading the image node:24\ntowerline: in a container of node:24 (a fake): 4 CPUs, 8192 MB\n",
    );
    const box = engine.boxes[0] as Box;
    expect(box.network).toBe(box.name);
    expect(box.command).toEqual(["/towerline/bin/towerline", "steps", "/towerline/run/steps.json"]);
    // Nothing of this machine: neither its environment nor any folder but the job's own.
    expect(box.env).toEqual({ HOME: "/towerline/run/home", TOWERLINE_CONTAINER: "1", TOWERLINE_TARGET: "machine" });
    expect(box.mounts.map(({ to, readOnly }) => [to, readOnly])).toEqual([
      ["/towerline/job", undefined],
      ["/towerline/run", undefined],
      ["/towerline/bin", true],
    ]);
    for (const { from } of box.mounts) expect(from).toStartWith(`${paths(home).containers}/`);
    expect(engine.has).toEqual({ images: new Set(), networks: new Set(), containers: new Set() });
    expect(left()).toEqual([]);
  });

  it("is told its recipe, with its result's place there", async () => {
    let steps = "";
    const engine = new FakeEngine((box) => {
      steps = readFileSync(join(seen(box, "run"), "steps.json"), "utf8");
      return passes(box);
    });
    await start(engine).ended;
    expect(JSON.parse(steps)).toEqual({ command: "t/a", result: "/towerline/run/result.json" });
  });

  it("gives the files its steps packed there, as a file alone: how it ends doesn't change", async () => {
    let steps = "";
    const packs = (make: (to: string) => string) =>
      new FakeEngine((box) => {
        steps = readFileSync(join(seen(box, "run"), "steps.json"), "utf8");
        return `${make(quoted(join(seen(box, "run"), "files")))}; ${passes(box)}`;
      });
    const files = join(top, "files");
    const given = await start(
      packs((to) => `printf packed > ${to}`),
      { files },
    ).ended;
    expect(JSON.parse(steps)).toMatchObject({ files: "/towerline/run/files" });
    expect([given.code, readFileSync(files, "utf8")]).toEqual([0, "packed"]);
    rmSync(files);
    // One that is a link to a file of this machine's: nothing of it is read.
    writeFileSync(join(top, "secret"), "secret");
    const link = await start(
      packs((to) => `ln -s ${quoted(join(top, "secret"))} ${to}`),
      { files },
    ).ended;
    expect(link).toMatchObject({ code: 0, result: { result: "success" } });
    expect(link.err).toContain("towerline: the files its steps named couldn't be kept: ELOOP");
    expect(existsSync(files)).toBe(false);
    // None packed: nothing to say.
    const none = await start(
      packs(() => "true"),
      { files },
    ).ended;
    expect([none.code, none.err.includes("files"), existsSync(files)]).toEqual([0, false, false]);
  });

  it("has the commit, its history and the working tree's changes, in files of its own", async () => {
    git("remote", "add", "origin", "https://someone:secret@example.com/acme/web.git");
    git("update-ref", "refs/remotes/origin/next", "HEAD");
    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "new.txt"), "new\n");
    writeFileSync(join(repo, "ignored.txt"), "ignored\n");
    writeFileSync(join(repo, ".git", "info", "exclude"), "ignored.txt\n");
    rmSync(join(repo, "gone.txt"));
    const head = git("rev-parse", "HEAD");
    const before = git("count-objects");
    let shared = "";
    let telling: string[] = [];
    let logs = true;
    const engine = new FakeEngine((box) => {
      const job = seen(box, "job");
      const objects = readdirSync(join(job, ".git", "objects"), { recursive: true }) as string[];
      shared = objects
        .map((name) => statSync(join(job, ".git", "objects", name)))
        .filter((s) => s.isFile() && s.nlink > 1)
        .join();
      logs = existsSync(join(job, ".git", "logs"));
      telling = (readdirSync(join(job, ".git"), { recursive: true }) as string[]).filter((name) => {
        const path = join(job, ".git", name);
        return statSync(path).isFile() && readFileSync(path, "utf8").includes(repo);
      });
      return `cd ${quoted(job)}; ls; cat a.txt; git rev-parse HEAD; git branch -r; git remote -v; git status --short;
        ls .git/objects/info; ${passes(box)}`;
    });
    const log = join(top, "log");
    const real = realSystem();
    const { code } = await start(
      engine,
      {},
      {},
      {
        spawn: (command, env, cwd, outputs) =>
          real.spawn(["sh", "-c", '"$@" > "$0" 2>&1', log, ...command], env, cwd, outputs),
      },
    ).ended;
    expect(code).toBe(0);
    const out = readFileSync(log, "utf8");
    expect(out).toStartWith(`a.txt\nnew.txt\ntwo\n${head}\n`);
    expect(out).toContain("origin/next");
    expect(out).toContain("https://example.com/acme/web.git");
    expect(out).not.toContain("secret");
    expect(out).toContain("D  gone.txt");
    expect(out).not.toContain("alternates");
    // A file with two names would be the repository's own, there for the job to change.
    expect(shared).toBe("");
    // Nor is it told where that one is, or whose: git's own log would say.
    expect(telling).toEqual([]);
    expect(logs).toBe(false);
    expect(git("count-objects")).toBe(before);
    expect(git("status", "--short")).toBe("M a.txt\n D gone.txt\n?? new.txt");
  });

  it("starts from a shallow clone, and says which repositories inside it have no files there", async () => {
    git("commit", "-qm", "two", "--allow-empty");
    const shallow = join(top, "shallow");
    git("clone", "-q", "--depth", "1", `file://${repo}`, shallow);
    git("clone", "-q", repo, join(shallow, "vendor", "lib"));
    let there: string[] = [];
    const engine = new FakeEngine((box) => {
      there = [...readdirSync(seen(box, "job")), ...readdirSync(join(seen(box, "job"), "vendor", "lib"))];
      return passes(box);
    });
    const { code, err } = await start(engine, {}, {}, { cwd: shallow }).ended;
    expect(code).toBe(0);
    expect(there.sort()).toEqual([".git", "a.txt", "gone.txt", "vendor"]);
    expect(err).toContain("not in the container: the files of vendor/lib, a repository of its own");
  });

  it("uses a folder that is made already", async () => {
    const work = join(top, "made");
    mkdirSync(work);
    const engine = new FakeEngine();
    expect((await start(engine, { folder: work }, {}, { cwd: top }).ended).code).toBe(0);
    expect(seen(engine.boxes[0] as Box, "job")).toBe(work);
    expect(existsSync(work)).toBe(true);
  });

  it("has no network when its settings say so", async () => {
    const engine = new FakeEngine();
    const { err } = await start(engine, { container: { image: "x", network: false, cpus: 1, memory: 512 } }).ended;
    expect(engine.boxes[0]?.network).toBeUndefined();
    expect(err).toContain("1 CPU, 512 MB, no network");
  });

  it("fails as its steps do, and when they don't say how they ended", async () => {
    const failed = await start(new FakeEngine((box) => `${passes(box).replace("success", "failure")}; exit 7`)).ended;
    expect(failed).toMatchObject({ code: 7, result: { result: "failure" } });
    const silent = await start(new FakeEngine(() => "exit 0")).ended;
    expect(silent).toMatchObject({ code: 125, result: undefined });
    expect(silent.err).toContain("may lack what Towerline needs (glibc");
    expect((await start(new FakeEngine(() => "exit 127")).ended).code).toBe(127);
  });

  it("isn't run at all when no container can be made", async () => {
    const stopped = new FakeEngine();
    stopped.why = "it is stopped";
    for (const [engine, why] of [
      ["none here", "none here"],
      [stopped, "it is stopped"],
    ] as const) {
      const { code, err } = await start(engine).ended;
      expect(code).toBe(125);
      expect(err).toContain(`this machine can't make one: ${why}`);
    }
    const { code, err } = await start(new FakeEngine(), { container: { image: "missing" } }).ended;
    expect(code).toBe(125);
    expect(err).toContain("its image missing couldn't be downloaded");
    expect(left()).toEqual([]);
    const bare = await start(new FakeEngine(), {}, {}, { cwd: top }).ended;
    expect(bare.code).toBe(125);
    expect(bare.err).toContain("couldn't check its commit out");
  });

  it("isn't made of what no settings could ask for: the word of another machine's Towerline", async () => {
    const engine = new FakeEngine();
    for (const container of [
      { image: "--volume=/:/x" },
      { image: "a", cpus: "2" },
      { image: "a", privileged: true },
      null,
    ]) {
      const { code, err } = await start(engine, { container: container as unknown as Container }).ended;
      expect(code).toBe(125);
      expect(err).toContain("what it asks for is none");
    }
    expect([engine.boxes.length, engine.pulled.length]).toEqual([0, 0]);
  });

  it("asks for its file", async () => {
    let err = "";
    const code = await contain([], { out: () => {}, err: (text) => (err += text) }, realSystem(), {
      engine: "none",
    });
    expect(code).toBe(2);
    expect(err).toContain("usage: towerline contain <spec>");
  });
});

describe("a job in a container, stopped", () => {
  it("is asked to stop, then its container is removed", async () => {
    const engine = new FakeEngine(
      (box) => `trap 'exit 3' TERM; touch ${quoted(join(top, box.name))}; sleep 300 & wait`,
    );
    const run = start(engine);
    await until(() => engine.boxes[0] !== undefined && existsSync(join(top, engine.boxes[0].name)));
    run.stop();
    expect((await run.ended).code).toBe(143);
    expect(engine.has.containers.size).toBe(0);
    expect(left()).toEqual([]);
  });

  it("gives the files its steps had packed: whoever stopped it says whether they are kept", async () => {
    const files = join(top, "files of one stopped");
    const engine = new FakeEngine(
      (box) =>
        `trap 'exit 3' TERM; printf packed > ${quoted(join(seen(box, "run"), "files"))}; touch ${quoted(join(top, box.name))}; sleep 300 & wait`,
    );
    const run = start(engine, { files });
    await until(() => engine.boxes[0] !== undefined && existsSync(join(top, engine.boxes[0].name)));
    run.stop();
    expect((await run.ended).code).toBe(143);
    expect(readFileSync(files, "utf8")).toBe("packed");
  });

  it("is removed after its grace when it doesn't stop", async () => {
    const pid = join(top, "pid");
    const engine = new FakeEngine(() => `trap '' TERM; echo $$ > ${quoted(pid)}; while :; do sleep 0.05; done`);
    const { remove } = engine;
    // What removing the container does to the engine's own command.
    engine.remove = async (name) => {
      if (engine.has.containers.has(name)) process.kill(Number(readFileSync(pid, "utf8")), "SIGKILL");
      return remove.call(engine, name);
    };
    const run = start(engine);
    await until(() => existsSync(pid) && readFileSync(pid, "utf8") !== "");
    run.stop();
    expect((await run.ended).code).toBe(143);
  });

  it("never starts when it was stopped as its image came", async () => {
    const engine = new FakeEngine();
    const run = start(engine, { container: { image: "slow" } });
    await until(() => engine.pulled.length > 0);
    await Bun.sleep(20);
    run.stop();
    expect((await run.ended).code).toBe(143);
    expect(engine.boxes).toEqual([]);
    expect(left()).toEqual([]);
  });

  it("never starts when it was stopped as it was made ready", async () => {
    const engine = new FakeEngine();
    let stop = () => {};
    const run = start(engine, {}, { program: async () => stop() });
    stop = run.stop;
    const { code } = await run.ended;
    expect(code).toBe(143);
    expect(engine.boxes).toEqual([]);
  });

  it("is stopped at once when that came as the engine made its command", async () => {
    const engine = new FakeEngine(() => "sleep 300");
    const { run: making } = engine;
    let stop = () => {};
    engine.run = async (box) => {
      stop();
      return making.call(engine, box);
    };
    const run = start(engine);
    stop = run.stop;
    expect((await run.ended).code).toBe(143);
  });
});

describe("the images Towerline downloaded", () => {
  it("are deleted once no job uses them, and one that was there stays", async () => {
    const engine = new FakeEngine(
      (box) => `while [ ! -e ${quoted(join(top, `go-${box.cpus}`))} ]; do sleep 0.01; done; ${passes(box)}`,
    );
    const runs = [1, 2].map((cpus) => start(engine, { container: { image: "node:24", cpus } }));
    await until(() => engine.boxes.length === 2);
    expect(engine.pulled).toEqual(["node:24"]);
    writeFileSync(join(top, "go-1"), "");
    await runs[0]?.ended;
    expect(engine.has.images.has("node:24")).toBe(true);
    writeFileSync(join(top, "go-2"), "");
    await runs[1]?.ended;
    expect(engine.has.images.has("node:24")).toBe(false);

    engine.has.images.add("mine");
    await start(engine, { container: { image: "mine", cpus: 1 } }).ended;
    expect(engine.has.images.has("mine")).toBe(true);
    expect(engine.pulled).toEqual(["node:24"]);
  });

  it("stay when the user has them, by another name or since", async () => {
    const engine = new FakeEngine();
    // The same image, under a name of the user's own: Docker would delete it with its last name.
    engine.has.images.add("mine");
    engine.ids.mine = "sha256:same";
    engine.ids["node:24"] = "sha256:same";
    await start(engine).ended;
    expect([...engine.has.images]).toEqual(["mine", "node:24"]);

    // Another of that name, which the user downloaded as the job ran.
    const newer = new FakeEngine((box) => {
      newer.ids["node:24"] = "sha256:newer";
      return passes(box);
    });
    await start(newer).ended;
    expect([...newer.has.images]).toEqual(["node:24"]);
    // Neither is taken for Towerline's later.
    for (const e of [engine, newer]) {
      await start(e).ended;
      expect(e.has.images.has("node:24")).toBe(true);
      expect(e.pulled).toHaveLength(1);
    }
  });

  it("are deleted by each name Towerline downloaded them by", async () => {
    const engine = new FakeEngine((box) =>
      box.cpus === 1 ? `until [ -e ${quoted(join(top, "go"))} ]; do sleep 0.01; done; ${passes(box)}` : passes(box),
    );
    engine.ids["node:24"] = "sha256:same";
    engine.ids["node:lts"] = "sha256:same";
    const first = start(engine, { container: { image: "node:24", cpus: 1 } });
    await until(() => engine.boxes.length === 1);
    await start(engine, { container: { image: "node:lts", cpus: 2 } }).ended;
    expect([...engine.has.images]).toEqual(["node:24"]);
    writeFileSync(join(top, "go"), "");
    await first.ended;
    expect(engine.has.images.size).toBe(0);
  });

  it("must be there once downloaded, with no volume where the job is", async () => {
    const engine = new FakeEngine();
    const { code, err } = await start(engine, { container: { image: "nowhere" } }).ended;
    expect([code, engine.boxes.length]).toEqual([125, 0]);
    expect(err).toContain("its image nowhere isn't there once downloaded");
    for (const volume of ["/towerline/job/a", "//towerline/./run", "/x/../towerline"]) {
      engine.volumes = ["/data", volume];
      const run = await start(engine).ended;
      expect([run.code, engine.boxes.length]).toEqual([125, 0]);
      expect(run.err).toContain(`its image has a volume in Towerline's own folder: ${volume}`);
    }
    engine.volumes = ["/data", "/towerlines"];
    expect((await start(engine).ended).code).toBe(0);
    expect(engine.has.images.size).toBe(0);
  });

  it("aren't waited for by a job that was stopped, which leaves its own to the next", async () => {
    const engine = new FakeEngine();
    const first = start(engine, { container: { image: "slow" } });
    await until(() => engine.pulled.length > 0);
    const second = start(engine, { container: { image: "slow" } });
    await until(() => left().length === 2);
    await Bun.sleep(50);
    second.stop();
    const { code, err } = await second.ended;
    expect(code).toBe(143);
    expect(err).toContain("its image slow isn't deleted yet (another job is downloading it): Towerline tries again");
    expect(left()).toHaveLength(2);
    first.stop();
    expect((await first.ended).code).toBe(143);
    await sweep(home, engine);
    expect(left()).toEqual([]);
    expect(engine.pulled).toEqual(["slow"]);
    expect(engine.has.images.size).toBe(0);
  });
});

describe("what killed runs left", () => {
  /** A run killed as its container ran, `ageMs` ago. */
  function killed(id: string, { kept = '{"image":"node:24"}', locked = true, ageMs = 0 } = {}): string {
    const at = join(paths(home).containers, id);
    mkdirSync(join(at, "job"), { recursive: true });
    if (locked) writeFileSync(join(at, "lock"), "");
    writeFileSync(join(at, "kept.json"), kept);
    const then = new Date(Date.now() - ageMs);
    utimesSync(at, then, then);
    return at;
  }
  const image = (id?: string) => {
    const images = join(paths(home).containers, "images");
    mkdirSync(images, { recursive: true });
    const name = new Bun.CryptoHasher("sha256").update("node:24").digest("hex").slice(0, 16);
    writeFileSync(join(images, `${name}.json`), JSON.stringify({ image: "node:24", id }));
  };

  it("is removed, with its folder and its image, but not a run's that goes on", async () => {
    const engine = new FakeEngine();
    engine.has.images.add("node:24");
    engine.has.containers.add("towerline-00000000000000aa").add("towerline-00000000000000bb");
    image("sha256:node:24");
    const mine = killed("00000000000000aa");
    const running = lock(join(killed("00000000000000bb", { kept: '{"image":"other"}' }), "lock"));
    // One being made has no lock yet; one from long ago never will.
    killed("00000000000000cc", { locked: false, kept: "half" });
    killed("00000000000000dd", { locked: false, kept: "{}", ageMs: 120_000 });
    await sweep(home, engine);
    expect(existsSync(mine)).toBe(false);
    expect(left().sort()).toEqual(["00000000000000bb", "00000000000000cc"]);
    expect([...engine.has.containers]).toEqual(["towerline-00000000000000bb"]);
    expect(engine.has.images.size).toBe(0);
    running?.close();
  });

  it("in a copy of Towerline's folder is its folder alone: the container and the image are of the first", async () => {
    const engine = new FakeEngine((box) =>
      box.cpus === 1 ? `until [ -e ${quoted(join(top, "go"))} ]; do sleep 0.01; done; ${passes(box)}` : passes(box),
    );
    const run = start(engine, { container: { image: "node:24", cpus: 1 } });
    await until(() => engine.boxes.length === 1);
    try {
      const copy = join(top, "copy");
      cpSync(home, copy, { recursive: true });
      expect(hasContainers(copy)).toBe(true);
      const has = [[...engine.has.containers], [...engine.has.images]];
      expect(has.map((all) => all.length)).toEqual([1, 1]);
      await sweep(copy, engine);
      expect(hasContainers(copy)).toBe(false);
      expect([[...engine.has.containers], [...engine.has.images]]).toEqual(has);
      // Nor is the image the copy's to delete, once a job there used it.
      const env = { ...process.env, TOWERLINE_HOME: copy, TOWERLINE_TARGET: "machine" };
      expect((await start(engine, { container: { image: "node:24", cpus: 2 } }, {}, { env }).ended).code).toBe(0);
      expect(hasContainers(copy)).toBe(false);
      expect([[...engine.has.containers], [...engine.has.images]]).toEqual(has);
    } finally {
      writeFileSync(join(top, "go"), "");
      await run.ended;
    }
    expect((await run.ended).code).toBe(0);
    expect(left()).toEqual([]);
  });

  it("isn't its image when it was killed as that came: the user may have downloaded it since", async () => {
    const engine = new FakeEngine();
    engine.has.images.add("node:24");
    image();
    killed("00000000000000aa");
    await sweep(home, engine);
    expect(left()).toEqual([]);
    expect(engine.has.images.size).toBe(1);
  });

  it("stops no other job when it can't be deleted", async () => {
    const engine = new FakeEngine();
    engine.has.images.add("node:24");
    image("sha256:node:24");
    killed("00000000000000aa");
    engine.removeImage = async () => {
      throw new Error("not now");
    };
    // Another still has to delete it: it is no matter of this one's.
    expect((await start(engine).ended).code).toBe(0);
    expect(left()).toEqual(["00000000000000aa"]);
    const own = await start(engine, { container: { image: "own" } }).ended;
    expect(own.code).toBe(0);
    expect(own.err).toContain("its image own isn't deleted yet (not now): Towerline tries again");
    // Of each, only what says which image it is: what the job left is gone.
    expect(left()).toHaveLength(2);
    for (const id of left()) {
      expect(readdirSync(join(paths(home).containers, id)).sort()).toEqual(["kept.json", "lock"]);
    }
    engine.removeImage = async (image) => void engine.has.images.delete(image);
    await sweep(home, engine);
    expect(left()).toEqual([]);
    expect(engine.has.images.size).toBe(0);
  });

  it("is set aside, and said once with how to delete it, when another user has some of it", async () => {
    // As a container's root would: a folder in the job's that this user can't delete.
    const theirs = { tidy: (path: string) => (path.endsWith("/job") ? false : (removeTree(path), true)) };
    const engine = new FakeEngine();
    const { code, err } = await start(engine, {}, theirs).ended;
    expect(code).toBe(0);
    const [aside] = readdirSync(paths(home).containers).filter((name) => name.endsWith(".left"));
    expect(err).toContain(`\`sudo rm -r '${join(paths(home).containers, aside as string)}'\` does`);
    expect(err).not.toContain("tries again");
    // Its image is gone all the same, and no one tries it again.
    expect(engine.has.images.size).toBe(0);
    expect(hasContainers(home)).toBe(false);
    expect((await start(engine).ended).err).not.toContain("sudo");
    // A killed run's, found by an agent or the next job.
    killed("00000000000000aa");
    const said: string[] = [];
    await sweep(home, engine, (line) => said.push(line), theirs.tidy);
    expect(said).toEqual([expect.stringMatching(/^a job that ended before: .* `sudo rm -r '.*00aa\.left'` does$/)]);
    expect(hasContainers(home)).toBe(false);
  });

  it("is kept whole to be tried again while the engine can't remove its container", async () => {
    const engine = new FakeEngine();
    engine.removes = false;
    const { err } = await start(engine).ended;
    expect(err).toContain("isn't removed yet: Towerline tries again");
    const [id] = left();
    // A container that is still there may write in them.
    expect(readdirSync(join(paths(home).containers, id as string)).sort()).toEqual([
      "bin",
      "job",
      "kept.json",
      "lock",
      "run",
    ]);
    expect(engine.has.images.size).toBe(1);
    engine.remove = async () => {
      throw new Error("gone away");
    };
    await sweep(home, engine);
    expect(left()).toEqual([id as string]);
    const back = new FakeEngine();
    back.has.images.add("node:24");
    await sweep(home, back);
    expect(left()).toEqual([]);
    expect(back.has.images.size).toBe(0);
  });

  it("is looked for by an agent only when there is some, with this machine's engine", async () => {
    const bin = join(top, "bin");
    mkdirSync(bin);
    const asked: string[] = [];
    let code = 0;
    const sys = {
      platform: "linux",
      uid: 501,
      exec: async (command: readonly string[]) => {
        asked.push(command.slice(1).join(" "));
        return { code, out: command[1] === "version" ? "linux" : "", err: "" };
      },
    };
    expect(hasContainers(home)).toBe(false);
    await sweepHere(home, { PATH: bin }, sys);
    expect(asked).toEqual([]);
    killed("00000000000000aa");
    for (const name of ["docker", "container"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\n");
      chmodSync(join(bin, name), 0o755);
    }
    code = 1;
    await sweepHere(home, { PATH: bin }, sys);
    expect(hasContainers(home)).toBe(true);
    code = 0;
    expect(await noContainers({ ...sys, env: { PATH: bin } })).toBeUndefined();
    await sweepHere(home, { PATH: bin }, sys);
    expect(hasContainers(home)).toBe(false);
    expect(asked).toContain("rm --force --volumes towerline-00000000000000aa");
  });

  it("can't be removed by a machine with no engine", async () => {
    killed("00000000000000aa");
    const none = { platform: "darwin", uid: 501, exec: async () => ({ code: 1, out: "", err: "" }) };
    await sweepHere(home, { PATH: "/nowhere" }, none);
    expect(hasContainers(home)).toBe(true);
    expect(await noContainers({ ...none, platform: "linux", env: { PATH: "/nowhere" } })).toBe(
      "Docker isn't installed",
    );
  });
});

describe("a container's size", () => {
  const of = (share: number, container = {}) =>
    sized({ share, container: { image: "x", ...container } }, 8, 8 * 1024 ** 3);
  it("is its job's share of the machine, or what its settings say, never more than there is", () => {
    expect(of(0.5)).toEqual({ cpus: 4, memory: 4096 });
    expect(of(3)).toEqual({ cpus: 8, memory: 8192 });
    expect(of(0.01)).toEqual({ cpus: 1, memory: 512 });
    expect(of(0.5, { cpus: 2, memory: 1024 })).toEqual({ cpus: 2, memory: 1024 });
    expect(of(0.5, { cpus: 99, memory: 99_999 })).toEqual({ cpus: 8, memory: 8192 });
  });
});

describe("a result the job wrote", () => {
  it("is read from a plain file of a result's shape, and nothing else", () => {
    const file = join(top, "r.json");
    writeFileSync(file, '{"result":"success","outputs":{"a":"b"},"more":1}');
    expect(resultOf(file)).toEqual({ result: "success", outputs: { a: "b" } });
    symlinkSync(file, join(top, "link.json"));
    expect(resultOf(join(top, "link.json"))).toBeUndefined();
    Bun.spawnSync(["mkfifo", join(top, "pipe.json")]);
    expect(resultOf(join(top, "pipe.json"))).toBeUndefined();
    expect(resultOf(top)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ result: "success", outputs: { a: "x".repeat(3 * 1024 * 1024) } }));
    expect(resultOf(file)).toBeUndefined();
    writeFileSync(file, "{");
    expect(resultOf(file)).toBeUndefined();
    writeFileSync(file, '{"result":"passed","outputs":{}}');
    expect(resultOf(file)).toBeUndefined();
  });
});

describe("a job's folder", () => {
  it("is this user's alone, or not", () => {
    mkdirSync(join(top, "own", "in"), { recursive: true });
    // A link is the user's own, whatever it leads to.
    symlinkSync("/", join(top, "own", "in", "root"));
    expect(notOurs(join(top, "own"))).toBe(false);
    // To another user. Whose a system's folder is differs: on a phone (proot), all are the user's own.
    expect(notOurs(join(top, "own"), (process.getuid?.() as number) + 1)).toBe(true);
  });

  it("is deleted though the job made it read-only, and never what a link in it leads to", () => {
    const outside = join(top, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "");
    chmodSync(outside, 0o500);
    const at = join(top, "job");
    mkdirSync(join(at, "mod", "deep"), { recursive: true });
    writeFileSync(join(at, "mod", "deep", "file"), "");
    symlinkSync(outside, join(at, "mod", "link"));
    chmodSync(join(at, "mod", "deep"), 0o500);
    chmodSync(join(at, "mod"), 0o000);
    removeTree(at);
    expect(existsSync(at)).toBe(false);
    expect(readdirSync(outside)).toEqual(["keep"]);
    expect(statSync(outside).mode & 0o777).toBe(0o500);
    chmodSync(outside, 0o700);
  });
});
