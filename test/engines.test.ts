import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Box, type Engine, type EngineSystem, engineHere } from "../src/engines.ts";

let bin: string;
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "tl-bin-"));
  for (const name of ["docker", "container"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n");
    chmodSync(join(bin, name), 0o755);
  }
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

const MAC = { arch: "arm64", kernel: "25.6.0", resolvers: ["127.0.0.1", "192.0.2.53", "::1", "fe80::1"] };

/** An engine whose program answers as `says` does: what it was asked, and the engine. */
function made(
  platform: string,
  says: (args: string) => { code?: number; out?: string; err?: string } | undefined,
  { uid = 501, answerMs = 1000 } = {},
) {
  const asked: string[] = [];
  const sys: EngineSystem = {
    platform,
    uid,
    env: { PATH: bin },
    exec: async (command) => {
      const args = command.slice(1).join(" ");
      asked.push(args);
      return { code: 0, out: "", err: "", ...says(args) };
    },
  };
  return { asked, engine: engineHere(sys, { ...MAC, answerMs }) as Engine };
}

const box = (change: Partial<Box> = {}): Box => ({
  name: "towerline-1",
  image: "node:24",
  network: "towerline-1",
  cpus: 2,
  memory: 1024,
  mounts: [
    { from: "/h/job", to: "/towerline/job" },
    { from: "/h/bin", to: "/towerline/bin", readOnly: true },
  ],
  env: { HOME: "/towerline/run/home" },
  workdir: "/towerline/job",
  command: ["/towerline/bin/towerline", "steps", "x"],
  ...change,
});

const gid = process.getgid?.();
const INFO = "info --format {{json .SecurityOptions}}";
const COMMON = (user: string, network: string) =>
  `run --rm --init --name towerline-1 --label dev.towerline=job --user ${user} --cap-drop ALL --cpus 2 --memory 1024M ` +
  `--network ${network} --mount type=bind,source=/h/job,target=/towerline/job ` +
  "--mount type=bind,source=/h/bin,target=/towerline/bin,readonly --env HOME=/towerline/run/home " +
  "--workdir /towerline/job --entrypoint /towerline/bin/towerline";

describe("this machine's engine", () => {
  const none: EngineSystem = {
    platform: "linux",
    uid: 501,
    env: { PATH: "/nowhere" },
    exec: async () => ({ code: 0, out: "", err: "" }),
  };

  it("is Docker on Linux and Apple's on a Mac, when they are installed", () => {
    expect(engineHere(none)).toBe("Docker isn't installed");
    expect(engineHere({ ...none, platform: "darwin" }, MAC)).toContain("brew install container");
    expect(made("linux", () => undefined).engine.called).toBe("Docker");
    expect(made("darwin", () => undefined).engine.called).toBe("Apple's `container`");
  });

  it("is none on a Mac with Intel, or before macOS 26", () => {
    const mac = { ...none, platform: "darwin", env: { PATH: bin } };
    expect(engineHere(mac, { ...MAC, arch: "x64" })).toContain("Apple silicon and macOS 26");
    expect(engineHere(mac, { ...MAC, kernel: "24.1.0" })).toContain("Apple silicon and macOS 26");
  });

  it("says why it can't run a container now", async () => {
    const why = (platform: string, code: number, out = "", err = "", uid = 501) =>
      made(platform, () => ({ code, out, err }), { uid }).engine.unavailable();
    expect(await why("linux", 0, "linux\n")).toBeUndefined();
    expect(await why("linux", 1, "", "x\npermission denied\n")).toContain("permission denied");
    expect(await why("linux", 0, "windows")).toContain("doesn't run Linux");
    expect(await why("linux", 0, "linux", "", 0)).toContain("as root");
    expect(await why("darwin", 0)).toBeUndefined();
    expect(await why("darwin", 1)).toContain("container system start");
    expect(await why("darwin", 0, "", "", 0)).toContain("as root");
  });

  it("isn't waited for when it doesn't answer", async () => {
    for (const platform of ["linux", "darwin"]) {
      const engine = engineHere(
        { ...none, platform, env: { PATH: bin }, exec: () => new Promise(() => {}) },
        { ...MAC, answerMs: 5 },
      ) as Engine;
      expect(await engine.unavailable()).toContain("doesn't answer");
    }
  });
});

describe("a container", () => {
  it("of Docker has no privilege, its own user, its limits, and only what it is given", async () => {
    const { engine } = made("linux", (args) => (args === INFO ? { out: '["name=seccomp"]' } : undefined));
    const command = await engine.run(box());
    expect(command[0]).toBe(join(bin, "docker"));
    expect(command.slice(1).join(" ")).toBe(
      `${COMMON(`501:${gid}`, "towerline-1")} --pull never --security-opt no-new-privileges --pids-limit 4096 ` +
        "--memory-swap 1024M --log-driver none node:24 steps x",
    );
  });

  it("of a rootless Docker is its root, who is this user on the machine", async () => {
    const { engine } = made("linux", () => ({ out: '["name=seccomp","name=rootless"]' }));
    const command = (await engine.run(box())).join(" ");
    expect(command).toContain("--user 0:0 --cap-drop ALL");
    expect(command).toContain("no-new-privileges");
  });

  it("of Apple's has the same, and the Mac's own name servers", async () => {
    const command = await made("darwin", () => undefined).engine.run(box());
    expect(command[0]).toBe(join(bin, "container"));
    expect(command.slice(1).join(" ")).toBe(
      `${COMMON(`501:${gid}`, "towerline-1")} --progress none --ulimit nproc=4096 --dns 192.0.2.53 node:24 steps x`,
    );
  });

  it("without a network has none at all", async () => {
    const { network: _, ...alone } = box();
    const linux = made("linux", () => ({ out: "[]" })).engine;
    expect((await linux.run(alone)).join(" ")).toContain("--network none ");
    const mac = (await made("darwin", () => undefined).engine.run(alone)).join(" ");
    expect(mac).toContain("--network none ");
    expect(mac).toContain("--no-dns");
    expect(mac).not.toContain("--dns ");
  });

  it("isn't made with a folder that would be read as an option, or by an engine that stopped", async () => {
    const mounts = [{ from: "/h/a,readonly", to: "/towerline/job" }];
    await expect(made("darwin", () => undefined).engine.run(box({ mounts }))).rejects.toThrow("comma");
    await expect(made("linux", () => ({ code: 1, err: "gone\n" })).engine.run(box())).rejects.toThrow("gone");
  });
});

describe("what an engine has", () => {
  it("is asked for, and made, by name", async () => {
    const images: Record<string, string> = {
      linux: JSON.stringify([{ Id: "sha256:aa", Config: { Volumes: { "/data": {} } } }]),
      darwin: JSON.stringify([{ id: "sha256:aa", variants: [] }]),
    };
    for (const platform of ["linux", "darwin"]) {
      const { asked, engine } = made(platform, (args) =>
        /missing$|taken$/.test(args)
          ? { code: 1 }
          : args.startsWith("image ")
            ? { out: images[platform] as string }
            : undefined,
      );
      const volumes = platform === "linux" ? ["/data"] : [];
      expect(await engine.image("there")).toEqual({ id: "sha256:aa", volumes });
      expect(await engine.image("missing")).toBeUndefined();
      expect(engine.pull("x").at(-1)).toBe("x");
      await engine.removeImage("x");
      await expect(engine.removeImage("taken")).rejects.toThrow("`image rm` ended with 1");
      await engine.addNetwork("n");
      await expect(engine.addNetwork("taken")).rejects.toThrow("`network create` ended with 1");
      expect(asked).toEqual([
        "image inspect there",
        "image inspect missing",
        "image rm x",
        "image rm taken",
        "network create --label dev.towerline=job n",
        "network create --label dev.towerline=job taken",
      ]);
    }
  });

  it("is told from what the user has by its id, whatever its name", async () => {
    const docker = made("linux", () => ({ out: "sha256:aa\nsha256:bb\n" }));
    expect(await docker.engine.imageIds()).toContain("sha256:bb");
    expect(docker.asked).toEqual(["image ls --all --quiet --no-trunc"]);
    const apple = made("darwin", () => ({ out: '[{"id":"aa"},{"id":"bb"}]' }));
    expect(await apple.engine.imageIds()).toEqual(new Set(["aa", "bb"]));
    expect(apple.asked).toEqual(["image ls --format json"]);
    // No volume at all, as Docker says it.
    const none = made("linux", () => ({ out: '[{"Id":"sha256:aa","Config":{"Volumes":null}}]' }));
    expect(await none.engine.image("x")).toEqual({ id: "sha256:aa", volumes: [] });
  });

  it("is gone only once neither the container nor its network is listed", async () => {
    const gone = (platform: string, listed: { code?: number; out?: string }) =>
      made(platform, (args) => (/^ps|ls /.test(args) ? listed : { code: 1 })).engine.remove("towerline-1");
    expect(await gone("linux", { out: "" })).toBe(true);
    expect(await gone("linux", { out: "abc\n" })).toBe(false);
    expect(await gone("linux", { code: 1 })).toBe(false);
    expect(await gone("darwin", { out: "default\ntowerline-12\n" })).toBe(true);
    expect(await gone("darwin", { out: "default\ntowerline-1\n" })).toBe(false);
    expect(await gone("darwin", { code: 1 })).toBe(false);
  });
});
