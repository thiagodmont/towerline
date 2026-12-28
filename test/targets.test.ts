import { describe, expect, it } from "bun:test";
import { CloudSettings } from "../src/clouds.ts";
import { GITHUB_SYSTEMS } from "../src/github.ts";
import { keysOf } from "../src/keys.ts";
import { TARGET_NAMES } from "../src/routing.ts";
import { CLOUD_TARGETS, cloudTargetKind } from "../src/targets.ts";

describe("the cloud targets", () => {
  it("are known by name, and nothing else is", () => {
    expect(cloudTargetKind("github")?.systems).toEqual(GITHUB_SYSTEMS);
    expect(cloudTargetKind("nope")).toBeUndefined();
    // A name an object has from its prototype isn't a target.
    expect(cloudTargetKind("toString")).toBeUndefined();
    expect(cloudTargetKind("__proto__")).toBeUndefined();
    expect(Object.isFrozen(CLOUD_TARGETS)).toBe(true);
    // Each is a target Towerline has (skipped, not refused, on a machine that didn't turn it on).
    for (const name of Object.keys(CLOUD_TARGETS)) expect(TARGET_NAMES).toContain(name);
  });

  it("make one for an agent's environment and version", () => {
    // A token: the HTTPS API, so nothing is run to make it.
    const github = CLOUD_TARGETS.github?.make({
      env: { GH_TOKEN: "test" },
      version: "1.2.3",
      dir: "/nowhere",
      keyOf: keysOf({}, "/nowhere"),
    });
    expect(github?.name).toBe("github");
    expect(github?.systems).toEqual(GITHUB_SYSTEMS);
    // Instabox's: its mirrors in Towerline's folder, nothing asked until it is checked.
    const instabox = CLOUD_TARGETS.instabox?.make({
      env: { PATH: "/nowhere" },
      version: "1.2.3",
      dir: "/nowhere",
      keyOf: keysOf({}, "/nowhere"),
    });
    expect(instabox?.name).toBe("instabox");
    expect(instabox?.systems).toEqual(["linux"]);
    expect(instabox?.unavailable?.()).toBe("not checked yet");
    expect(cloudTargetKind("instabox")?.systems).toEqual(["linux"]);
    // Boat's, the same way.
    const boat = CLOUD_TARGETS.boat?.make({
      env: { PATH: "/nowhere" },
      version: "1.2.3",
      dir: "/nowhere",
      keyOf: keysOf({}, "/nowhere"),
    });
    expect(boat?.name).toBe("boat");
    expect(boat?.key).toEqual({ variable: "CI_BOAT_KEY", set: false });
    expect(boat?.unavailable?.()).toBe("not checked yet");
    expect(cloudTargetKind("boat")?.systems).toEqual(["linux"]);
    // Celesto's, the same way.
    const celesto = CLOUD_TARGETS.celesto?.make({
      env: { PATH: "/nowhere" },
      version: "1.2.3",
      dir: "/nowhere",
      keyOf: keysOf({}, "/nowhere"),
    });
    expect(celesto?.name).toBe("celesto");
    expect(celesto?.key).toEqual({ variable: "CI_CELESTO_KEY", set: false });
    expect(celesto?.unavailable?.()).toBe("not checked yet");
    expect(cloudTargetKind("celesto")?.systems).toEqual(["linux"]);
  });

  it("go by what the settings say of each, as they are at each moment", () => {
    const clouds = new CloudSettings({}, {}, "/nowhere/config.json");
    const targets = Object.entries(CLOUD_TARGETS).map(([name, kind]) => {
      const agent = { env: { GH_TOKEN: "test" }, version: "1.2.3", dir: "/nowhere", keyOf: keysOf({}, "/nowhere") };
      return [name, kind.make({ ...agent, clouds })] as const;
    });
    const limits = () => Object.fromEntries(targets.map(([name, target]) => [name, target.most]));
    const none = Object.fromEntries(targets.map(([name]) => [name, undefined]));
    expect(limits()).toEqual(none);
    const most = Object.fromEntries(targets.map(([name], at) => [name, at + 2]));
    clouds.take({ most, size: { instabox: "8x16" } });
    expect(limits()).toEqual(most);
    expect(targets.flatMap(([name, target]) => (target.size === undefined ? [] : [[name, target.size]]))).toEqual([
      ["instabox", "8x16"],
    ]);
    clouds.take({});
    expect(limits()).toEqual(none);
  });
});
