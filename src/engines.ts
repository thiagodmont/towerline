import { release } from "node:os";
import type { System } from "./system.ts";

/*
 * What makes a job's container (docs/plan/containers.md › In a container): Docker on Linux, Apple's `container` on a
 * Mac. Both run Linux ones, and take nearly the same words; what differs is here.
 */

/** A container to make: what it is of, what it may use, and all it sees of this machine (`mounts`). */
export interface Box {
  name: string;
  image: string;
  /** Its network's name; none at all without one. */
  network?: string;
  cpus: number;
  /** In MiB. */
  memory: number;
  mounts: readonly { from: string; to: string; readOnly?: true }[];
  env: Readonly<Record<string, string>>;
  workdir: string;
  command: readonly [string, ...string[]];
}

/** An image an engine has: what tells it from any other, and the folders it asks to be volumes. */
export interface Image {
  id: string;
  volumes: string[];
}

export interface Engine {
  /** What it is called, in a sentence. */
  readonly called: string;
  /** Why it can't run a container now, or nothing when it can. */
  unavailable(): Promise<string | undefined>;
  /** An image by its name, or nothing when it isn't there. */
  image(name: string): Promise<Image | undefined>;
  /** The ids of all it has, whatever their names. */
  imageIds(): Promise<Set<string>>;
  /** The command that downloads an image. */
  pull(image: string): string[];
  /** Deletes an image; an error when it can't, as one that another container uses. */
  removeImage(image: string): Promise<void>;
  addNetwork(name: string): Promise<void>;
  /** Removes a container and its network, whatever it is doing: whether neither is there any more. */
  remove(name: string): Promise<boolean>;
  /** The command that runs a container to its end, with its output and its exit code. */
  run(box: Box): Promise<string[]>;
}

/** What an engine needs of the machine it is on. */
export type EngineSystem = Pick<System, "exec" | "env" | "platform" | "uid">;

/** The most processes a job's container may have: a runaway one never takes the machine's. */
const MOST_PROCESSES = 4096;
/** How long an engine has to say how it is: one that is starting may not answer. */
const ANSWER_MS = 10_000;
/** The label its containers and networks carry, for who looks at them: Towerline finds its own by their names. */
export const LABEL = "dev.towerline=job";

/** The machine an engine is looked for on, for tests: its processor, its system's version and its name servers. */
interface EngineOptions {
  arch?: string;
  kernel?: string;
  resolvers?: string[];
  answerMs?: number;
}

/** This machine's engine, whether or not it runs; or why it has none. */
export function engineHere(
  sys: EngineSystem,
  { arch = process.arch, kernel = release(), resolvers, answerMs = ANSWER_MS }: EngineOptions = {},
): Engine | string {
  const which = (program: string) =>
    Bun.which(program, sys.env.PATH === undefined ? {} : { PATH: sys.env.PATH }) ?? undefined;
  if (sys.platform === "darwin") {
    // Its networks need macOS 26 (Darwin 25), and it runs on Apple silicon alone.
    if (arch !== "arm64" || Number(kernel.split(".")[0]) < 25) {
      return "a Mac runs containers with Apple silicon and macOS 26 or later";
    }
    const program = which("container");
    if (program === undefined) return "Apple's `container` isn't installed (`brew install container`)";
    return apple(program, sys, answerMs, resolvers);
  }
  const program = which("docker");
  return program === undefined ? "Docker isn't installed" : docker(program, sys, answerMs);
}

/** Runs one of an engine's commands: what it said, or an error with why it failed. */
async function done(sys: EngineSystem, command: readonly string[]): Promise<string> {
  const { code, out, err } = await sys.exec(command);
  if (code !== 0) throw new Error(lastLine(err) || `\`${command.slice(1, 3).join(" ")}\` ended with ${code}`);
  return out;
}

/** What a command says in JSON, or nothing when it failed. */
async function json(sys: EngineSystem, command: readonly string[]): Promise<unknown> {
  const { code, out } = await sys.exec(command);
  return code === 0 ? JSON.parse(out) : undefined;
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1) ?? "";
}

/** How an engine answers `command`; nothing when it doesn't in time. */
async function answer(sys: EngineSystem, command: readonly string[], ms: number) {
  let timer: Timer | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    return await Promise.race([sys.exec(command).catch(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What both take the same way. */
function shared(program: string, box: Box, user: string): { options: string[]; image: string[] } {
  const [entry, ...args] = box.command;
  const bad = box.mounts.find(({ from }) => from.includes(","));
  if (bad !== undefined) throw new Error(`a folder with a comma in its name can't be in a container: ${bad.from}`);
  return {
    options: [
      program,
      "run",
      "--rm",
      "--init",
      ...["--name", box.name, "--label", LABEL, "--user", user, "--cap-drop", "ALL"],
      ...["--cpus", String(box.cpus), "--memory", `${box.memory}M`, "--network", box.network ?? "none"],
      ...box.mounts.flatMap(({ from, to, readOnly }) => [
        "--mount",
        `type=bind,source=${from},target=${to}${readOnly ? ",readonly" : ""}`,
      ]),
      ...Object.entries(box.env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
      ...["--workdir", box.workdir, "--entrypoint", entry],
    ],
    image: [box.image, ...args],
  };
}

function ownUser(sys: EngineSystem): string {
  return `${sys.uid}:${process.getgid?.() ?? sys.uid}`;
}

/** What Docker says of an image, of what is read here. */
interface DockerImage {
  Id: string;
  Config?: { Volumes?: Record<string, unknown> | null };
}

function docker(program: string, sys: EngineSystem, answerMs: number): Engine {
  const info = [program, "info", "--format", "{{json .SecurityOptions}}"];
  return {
    called: "Docker",
    async unavailable() {
      const said = await answer(sys, [program, "version", "--format", "{{.Server.Os}}"], answerMs);
      if (said === undefined) return "Docker doesn't answer";
      if (said.code !== 0) return `Docker doesn't run, or this user may not use it: ${lastLine(said.err)}`;
      if (said.out.trim() !== "linux") return "Docker here doesn't run Linux containers";
      if (sys.uid === 0) return "Towerline runs as root here: a job would be root on this machine's files too";
      return undefined;
    },
    async image(name) {
      const said = (await json(sys, [program, "image", "inspect", name])) as DockerImage[] | undefined;
      return said?.[0] && { id: said[0].Id, volumes: Object.keys(said[0].Config?.Volumes ?? {}) };
    },
    async imageIds() {
      const out = await done(sys, [program, "image", "ls", "--all", "--quiet", "--no-trunc"]);
      return new Set(out.split("\n").map((line) => line.trim()));
    },
    pull: (image) => [program, "pull", "--quiet", image],
    async removeImage(image) {
      await done(sys, [program, "image", "rm", image]);
    },
    async addNetwork(name) {
      await done(sys, [program, "network", "create", "--label", LABEL, name]);
    },
    async remove(name) {
      // With the volumes its image asks for, which have no name of their own.
      await sys.exec([program, "rm", "--force", "--volumes", name]);
      await sys.exec([program, "network", "rm", name]);
      const left = await Promise.all([
        sys.exec([program, "ps", "--all", "--quiet", "--filter", `name=^${name}$`]),
        sys.exec([program, "network", "ls", "--quiet", "--filter", `name=^${name}$`]),
      ]);
      return left.every(({ code, out }) => code === 0 && out.trim() === "");
    },
    async run(box) {
      // Rootless, its root is this user, and any other is one that can't write in the job's folder. It has no
      // privilege either way.
      const rootless = (await done(sys, info)).includes("name=rootless");
      const { options, image } = shared(program, box, rootless ? "0:0" : ownUser(sys));
      return [
        ...options,
        ...["--pull", "never", "--security-opt", "no-new-privileges", "--pids-limit", String(MOST_PROCESSES)],
        // No swap over its memory, and no second copy of its log.
        ...["--memory-swap", `${box.memory}M`, "--log-driver", "none"],
        ...image,
      ];
    },
  };
}

function apple(program: string, sys: EngineSystem, answerMs: number, resolvers?: readonly string[]): Engine {
  const names = async (what: string[]) => {
    const { code, out } = await sys.exec([program, ...what, "--quiet"]);
    return code === 0 ? out.split("\n").map((line) => line.trim()) : undefined;
  };
  return {
    called: "Apple's `container`",
    async unavailable() {
      const said = await answer(sys, [program, "system", "status"], answerMs);
      if (said === undefined) return "Apple's `container` doesn't answer";
      if (said.code !== 0) return "Apple's `container` isn't started (`container system start`)";
      if (sys.uid === 0) return "Towerline runs as root here: a job would be root on this machine's files too";
      return undefined;
    },
    async image(name) {
      const said = (await json(sys, [program, "image", "inspect", name])) as { id: string }[] | undefined;
      // It makes no volume an image asks for.
      return said?.[0] && { id: said[0].id, volumes: [] };
    },
    async imageIds() {
      const all = JSON.parse(await done(sys, [program, "image", "ls", "--format", "json"])) as { id: string }[];
      return new Set(all.map(({ id }) => id));
    },
    pull: (image) => [program, "image", "pull", "--progress", "none", image],
    async removeImage(image) {
      await done(sys, [program, "image", "rm", image]);
    },
    async addNetwork(name) {
      await done(sys, [program, "network", "create", "--label", LABEL, name]);
    },
    async remove(name) {
      await sys.exec([program, "rm", "--force", name]);
      await sys.exec([program, "network", "rm", name]);
      const left = await Promise.all([names(["ls", "--all"]), names(["network", "ls"])]);
      return left.every((list) => list !== undefined && !list.includes(name));
    },
    async run(box) {
      const { options, image } = shared(program, box, ownUser(sys));
      // The Mac's own name servers: the one its networks have doesn't answer on every Mac.
      const servers = (resolvers ?? (await import("node:dns")).getServers()).filter(
        (server) => !/^(127\.|::1$|\[|fe80:)/i.test(server),
      );
      return [
        ...options,
        ...["--progress", "none", "--ulimit", `nproc=${MOST_PROCESSES}`],
        ...(box.network === undefined ? ["--no-dns"] : servers.flatMap((server) => ["--dns", server])),
        ...image,
      ];
    },
  };
}
