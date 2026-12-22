import { describe, expect, it } from "bun:test";
import { type Names, tailscaleHost, tailscaleName } from "../src/tailnames.ts";

describe("the names Tailscale gives its machines", () => {
  const own = "100.64.1.1";
  /** A name server that says this for each name, or fails. */
  const server = (says: Record<string, string[]>): Names & { asked: string[] } => {
    const asked: string[] = [];
    const answer = async (name: string) => {
      asked.push(name);
      const its = says[name];
      if (its === undefined) throw new Error("ENOTFOUND");
      return its;
    };
    return { asked, resolve4: answer as Names["resolve4"], reverse: answer };
  };

  it("lead to a machine on Tailscale, and nowhere else", async () => {
    const its = server({ "mac-mini": ["100.64.1.2"], "example.com": ["192.0.2.1"], both: ["192.0.2.1", "100.64.1.3"] });
    expect(await tailscaleHost("mac-mini", { own, server: its })).toBe("100.64.1.2");
    // The system's to say, as for any other name.
    expect(await tailscaleHost("example.com", { own, server: its })).toBeUndefined();
    expect(await tailscaleHost("both", { own, server: its })).toBe("100.64.1.3");
    expect(await tailscaleHost("nobody", { own, server: its })).toBeUndefined();
    its.asked.length = 0;
    // An address is none; and a machine that isn't on Tailscale asks no one: who has that address there is anyone.
    for (const address of ["100.64.1.2", "[::1]"]) {
      expect(await tailscaleHost(address, { own, server: its })).toBeUndefined();
    }
    expect(await tailscaleHost("mac-mini", { own: null, server: its })).toBeUndefined();
    expect(its.asked).toEqual([]);
  });

  it("say this machine's own: in short, unless `join` would take that for a code", async () => {
    const long = "a".repeat(33);
    const of = (name: string) => tailscaleName(own, { on: own, server: server({ [own]: [name] }) });
    expect(await of("mac-mini.tail1234.ts.net")).toBe("mac-mini");
    expect(await of("mac-mini.tail1234.ts.net.")).toBe("mac-mini");
    expect(await of(`${long}.tail1234.ts.net.`)).toBe(`${long}.tail1234.ts.net`);
    // Shown in a command to run: nothing that isn't a name.
    for (const wrong of ["mac;ls.tail1234.ts.net", "$(id)", "", "-h", "[::1]"]) expect(await of(wrong)).toBeUndefined();
    expect(await tailscaleName(own, { on: own, server: server({}) })).toBeUndefined();
    // An address of the same range, but of the network this machine is on: that network's name server isn't asked.
    const provider = server({ "100.72.3.4": ["evil-host.example"] });
    for (const on of ["100.64.1.1", ""]) {
      expect(await tailscaleName("100.72.3.4", { on, server: provider })).toBeUndefined();
    }
    expect(provider.asked).toEqual([]);
  });

  it("aren't waited for long", async () => {
    const never = () => new Promise<never>(() => {});
    const silent = { resolve4: never, reverse: never } as unknown as Names;
    const from = performance.now();
    expect(
      await Promise.all([
        tailscaleHost("mac-mini", { own, server: silent }),
        tailscaleName(own, { on: own, server: silent }),
      ]),
    ).toEqual([undefined, undefined]);
    expect(performance.now() - from).toBeLessThan(4000);
    // The real one, asked for what no name server has, answers or doesn't: nothing either way.
    expect(await tailscaleHost("no-such-host.invalid", { own })).toBeUndefined();
  });
});
