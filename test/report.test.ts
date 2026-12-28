import { afterEach, describe, expect, it } from "bun:test";
import type { CodeHost, CommitStatus, Posted } from "../src/codehost.ts";
import type { Job, JobRequest } from "../src/model.ts";
import { GAVE_UP, Reporter, SUPERSEDED, statusOf } from "../src/report.ts";
import { Store } from "../src/store.ts";
import { until } from "./until.ts";

const sha = "4e3f386b6521138b8ff3e3fc20ebdf1810c007f7";
const request: JobRequest = {
  project: "web",
  name: "check",
  command: ["pnpm", "check"],
  weight: 1,
  targets: ["local"],
  commit: sha,
  repo: "https://github.com/acme/web.git",
  report: true,
};

/** A code host that answers each post as `answer` says, and keeps what was posted. */
function host(answer: (status: CommitStatus) => Posted | Promise<Posted> = () => "posted") {
  const posted: string[] = [];
  const fake: CodeHost = {
    pullUrl: (n) => `u/${n}`,
    pullRequest: async () => undefined,
    hasStatus: async () => undefined,
    mayPush: async () => undefined,
    postStatus: async (commit, status) => {
      const said = await answer(status);
      posted.push(`${commit.slice(0, 7)} ${status.context} ${status.state}: ${status.description} → ${said}`);
      return said;
    },
  };
  return { posted, fake };
}

let store: Store | undefined;
let reporter: Reporter | undefined;
/** Every store and reporter a test made, closed after it. */
let made: { store: Store; reporter: Reporter }[] = [];
afterEach(async () => {
  for (const m of made) await m.reporter.close(0);
  for (const m of made) m.store.close();
  made = [];
  reporter = undefined;
  store = undefined;
});

/** A store whose changes a reporter posts, through `fake`. */
function reporting(fake: CodeHost, options: { retryMs?: number; giveUpMs?: number; tries?: number } = {}) {
  const said: string[] = [];
  const canceled: string[] = [];
  const s = new Store(":memory:");
  const r = new Reporter({
    store: s,
    hostOf: (repo) => (repo.includes("github.com") ? fake : undefined),
    cancel: (id) => {
      canceled.push(id);
      s.end(id, "canceled");
    },
    retryMs: 5,
    say: (text) => said.push(text),
    ...options,
  });
  s.onChange = (job) => r.changed(job);
  store = s;
  reporter = r;
  made.push({ store: s, reporter: r });
  return { store: s, reporter: r, said, canceled };
}

describe("a job's status", () => {
  const job = (fields: Partial<Job>): Job => ({
    ...request,
    id: "j",
    state: "queued",
    target: null,
    createdAt: 0,
    startedAt: null,
    endedAt: null,
    exitCode: null,
    log: null,
    ...fields,
  });

  it("is pending while it waits and runs, then says how it ended, where it ran and how long it took", () => {
    const ran = { startedAt: 1000, endedAt: 373_000 };
    expect(statusOf(job({}))).toEqual({
      state: "pending",
      context: "towerline/check",
      description: "waiting for a slot on local",
    });
    // Where it waits to run is said only when one target may run it: the first with room takes it.
    expect(statusOf(job({ targets: ["local", "github"] }))).toMatchObject({ description: "waiting for a slot" });
    const page = { id: "7", url: "https://github.com/acme/web/actions/runs/7" };
    expect(statusOf(job({ state: "running", target: "github", remote: page, startedAt: 1 }))).toMatchObject({
      state: "pending",
      description: "running on github",
    });
    // Its target is still asked to start it, and may refuse to: said as it was, the status never goes back.
    const asked = { targets: ["github"], target: "github", startedAt: 1 };
    expect(statusOf(job({ state: "running", ...asked }))).toEqual(statusOf(job({ targets: ["github"] })));
    // On a standby this machine is another too: `local` runs once that one has the job.
    const own = job({ state: "running", target: "local", startedAt: 1 });
    expect(statusOf(own)).toMatchObject({ description: "running on local" });
    expect(statusOf(own, false, [], true)).toMatchObject({ description: "waiting for a slot on local" });
    expect(statusOf({ ...own, remote: { id: "mac" } }, false, [], true)).toMatchObject({
      description: "running on mac",
    });
    // One its provider has no machine for yet, with its page there; and one it gave none, with why.
    const page_ = "https://github.com/acme/web/actions/runs/7";
    const waits = { target: "github", remote: { id: "7", url: page_, waits: true as const } };
    expect(statusOf(job({ state: "running", ...waits, startedAt: 1 }))).toEqual({
      state: "pending",
      context: "towerline/check",
      description: "waiting for a machine on github",
      url: page_,
    });
    const why = `it couldn't start on \`github\`: recent account payments have failed ${"or ".repeat(60)}`;
    const refused = statusOf(job({ state: "failed", target: "github", startedAt: 1, endedAt: 2, why }));
    expect(refused).toMatchObject({ state: "failure", description: `failed: ${why}`.slice(0, 140) });
    expect(statusOf(job({ state: "running", target: "local", startedAt: 1 })).description).toBe("running on local");
    // One of the user's machines by its name, once one has it; with no link: it has no page.
    const there = { target: "machine", remote: { id: "phone" } };
    expect(statusOf(job({ state: "running", ...there, startedAt: 1 })).description).toBe("running on phone");
    expect(statusOf(job({ state: "passed", ...there, ...ran })).description).toStartWith("passed on phone in ");
    expect(statusOf(job({ state: "passed", ...there, ...ran }))).not.toHaveProperty("url");
    expect(statusOf(job({ state: "passed", target: "local", ...ran }))).toMatchObject({
      state: "success",
      description: "passed on local in 6 min 12 s",
    });
    expect(statusOf(job({ state: "failed", target: "github", exitCode: 3, ...ran }))).toMatchObject({
      state: "failure",
      description: "failed on github (exit 3) in 6 min 12 s",
    });
    expect(statusOf(job({ state: "failed" }))).toMatchObject({ description: "failed" });
    expect(statusOf(job({ state: "canceled" }))).toMatchObject({ state: "error", description: "canceled" });
    expect(statusOf(job({ state: "canceled", replacedBy: "j2" }))).toMatchObject({
      state: "error",
      description: "replaced by a newer run",
    });
    expect(statusOf(job({ state: "lost" }))).toMatchObject({ state: "error", description: "lost: its run went away" });
    // The name stays the job's, wherever it ran: the code host keys a status by it.
    expect(statusOf(job({ state: "passed", target: "github" })).context).toBe("towerline/check");
    expect(statusOf(job({ name: "x".repeat(300) })).context).toHaveLength(200);
  });

  it("links to where it runs, when that has a page", () => {
    expect(
      statusOf(job({ state: "running", remote: { id: "7", url: "https://github.com/acme/web/actions/runs/7" } })),
    ).toMatchObject({ url: "https://github.com/acme/web/actions/runs/7" });
    expect(statusOf(job({ state: "running", remote: { id: "7" } }))).not.toHaveProperty("url");
  });
});

describe("the reporter", () => {
  it("posts each change of a job that reports, its latest state once, and keeps what it posted", async () => {
    const { posted, fake } = host();
    const { store } = reporting(fake);
    const job = store.add(request);
    store.add({ ...request, report: false });
    await until(() => posted.length === 1);
    store.start(job.id, "local");
    await until(() => posted.length === 2);
    store.end(job.id, "passed", 0);
    await until(() => posted.length === 3);
    expect(posted).toEqual([
      "4e3f386 towerline/check pending: waiting for a slot on local → posted",
      "4e3f386 towerline/check pending: running on local → posted",
      expect.stringMatching(/^4e3f386 towerline\/check success: passed on local in \d+ s → posted$/),
    ]);
    expect(store.reported(job.id)).toMatch(/^success: passed on local in/);
  });

  it("posts it again once it is known where it runs, with the link", async () => {
    const { posted, fake } = host();
    const urls: (string | undefined)[] = [];
    const linking: CodeHost = {
      ...fake,
      postStatus: (commit, status) => {
        urls.push(status.url);
        return fake.postStatus(commit, status);
      },
    };
    const { store } = reporting(linking);
    const job = store.add({ ...request, targets: ["github"] });
    await until(() => posted.length >= 1 && store.reported(job.id) === "pending: waiting for a slot on github");
    store.start(job.id, "github");
    // Refused there, and taken there later: nothing is posted until it runs.
    store.takeBack(job.id, "github");
    store.start(job.id, "github");
    await Bun.sleep(20);
    expect(posted).toHaveLength(1);
    store.setRemote(job.id, { id: "7", url: "https://github.com/acme/web/actions/runs/7" });
    await until(
      () => store.reported(job.id) === "pending: running on github https://github.com/acme/web/actions/runs/7",
    );
    expect(urls.at(-1)).toBe("https://github.com/acme/web/actions/runs/7");
  });

  it("posts only the latest state, when a job changed while its post was on its way", async () => {
    let release!: () => void;
    const first = new Promise<Posted>((resolve) => {
      release = () => resolve("posted");
    });
    const { posted, fake } = host((status) =>
      status.description === "waiting for a slot on local" ? first : "posted",
    );
    const { store } = reporting(fake);
    const job = store.add(request);
    store.start(job.id, "local");
    store.end(job.id, "failed", 1);
    release();
    await until(() => posted.length === 2);
    await Bun.sleep(20);
    expect(posted.map((p) => p.split(": ")[1])).toEqual([
      "waiting for a slot on local → posted",
      "failed on local (exit 1) in 0 s → posted",
    ]);
  });

  it("tries again while the commit isn't at the code host, and gives up on it, canceling the job, in time", async () => {
    let there = false;
    const { posted, fake } = host(() => (there ? "posted" : "no-commit"));
    const { store } = reporting(fake);
    const job = store.add(request);
    await until(() => posted.length >= 3);
    there = true;
    await until(() => store.reported(job.id) === "pending: waiting for a slot on local");

    const never = host(() => "no-commit");
    const gone = reporting(never.fake, { giveUpMs: 0 });
    const lost = gone.store.add({ ...request, background: true });
    await until(() => gone.store.reported(lost.id) === GAVE_UP);
    expect(gone.canceled).toEqual([lost.id]);
    expect(gone.store.get(lost.id)?.state).toBe("canceled");
    expect(gone.said).toEqual([
      `job \`${lost.id}\`: its commit 4e3f386b6521 never reached the code host: not reported`,
    ]);
    // Given up: its cancel isn't posted either.
    await Bun.sleep(20);
    expect(never.posted).toHaveLength(1);
  });

  it("never cancels a foreground job for its commit: its push waits for it; its time counts from its end", async () => {
    const never = host(() => "no-commit");
    const { store, canceled } = reporting(never.fake, { giveUpMs: 0 });
    const job = store.add(request);
    store.start(job.id, "local");
    await until(() => never.posted.length >= 3);
    expect(canceled).toEqual([]);
    expect(store.reported(job.id)).toBeUndefined();
    store.end(job.id, "passed", 0);
    await until(() => store.reported(job.id) === GAVE_UP);
    expect(canceled).toEqual([]);
  });

  it("tries a job's post again as soon as it changes, not after its wait", async () => {
    let there = false;
    const { posted, fake } = host(() => (there ? "posted" : "no-commit"));
    const { store } = reporting(fake, { retryMs: 60_000 });
    const job = store.add(request);
    store.start(job.id, "local");
    await until(() => posted.length === 1);
    there = true;
    store.end(job.id, "passed", 0);
    await until(() => store.reported(job.id)?.startsWith("success") === true);
  });

  it("gives up on a job that ended without its commit at the code host, without canceling it", async () => {
    const never = host(() => "no-commit");
    const { store, canceled } = reporting(never.fake, { giveUpMs: 0 });
    store.onChange = undefined;
    const job = store.add(request);
    store.start(job.id, "local");
    store.end(job.id, "passed", 0);
    reporter?.sweep();
    await until(() => store.reported(job.id) === GAVE_UP);
    expect(canceled).toEqual([]);
  });

  it("stops trying a post that keeps failing, saying so, until the job changes again", async () => {
    const { posted, fake } = host(() => ({ failed: "GitHub answers 403: no\u001b[31m" }));
    const { store, said } = reporting(fake, { tries: 3 });
    const job = store.add(request);
    await until(() => said.length === 1);
    expect(posted).toHaveLength(3);
    expect(said[0]).toBe(`job \`${job.id}\`: its status couldn't be posted (3 tries): GitHub answers 403: no?[31m`);
  });

  it("says once that it can't report a repository whose code host it doesn't know", async () => {
    const { posted, fake } = host();
    const { store, said } = reporting(fake);
    store.add({ ...request, repo: "https://example.com/web.git" });
    store.add({ ...request, repo: "https://example.com/web.git" });
    await until(() => said.length > 0);
    await Bun.sleep(20);
    expect(posted).toEqual([]);
    expect(said).toEqual(["can't report jobs of `https://example.com/web.git`: Towerline doesn't know its code host"]);
  });

  it("leaves a job that only waited, and is said to come, to the agent its queue was copied from", async () => {
    const { posted, fake } = host();
    const { store, reporter } = reporting(fake);
    store.runBegan({
      ...{ id: "r", project: "web", commit: sha, planned: ["check"], left: ["check"], allowed: [], results: {} },
      how: { args: ["--set", "all"], root: "/web" },
    });
    const job = store.add({ ...request, run: "r" });
    store.left(job.id);
    const coming = "pending: waiting to be queued again, as its run was cut short";
    await until(() => store.reported(job.id) === coming);
    const before = [...posted];
    // As an agent does that starts on a copy.
    reporter.leave();
    expect(store.reported(job.id)).toBe(GAVE_UP);
    store.runEnded("r");
    reporter.sweep();
    await Bun.sleep(20);
    expect(posted).toEqual(before);
  });

  it("says of a job that only waited what it did, and why it never ran once its run isn't finished", () => {
    const store = new Store(":memory:");
    const job = store.add(request);
    const waited = statusOf(job, true, ["mac"]).description;
    store.left(job.id);
    const cut = store.get(job.id) as Job;
    expect(statusOf(cut, true, ["mac"])).toMatchObject({ state: "pending", description: waited });
    expect(statusOf({ ...cut, why: "a newer run has its jobs" })).toMatchObject({
      ...{ state: "error", description: "canceled: a newer run has its jobs" },
    });
    store.close();
  });

  it("knows the code hosts Towerline knows, and says what it can't do in the agent's log, by default", async () => {
    const s = new Store(":memory:");
    store = s;
    reporter = new Reporter({ store: s, cancel: () => {} });
    const r = reporter;
    made.push({ store: s, reporter: r });
    s.onChange = (job) => r.changed(job);
    const said: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => said.push(args.join(" "));
    try {
      s.add({ ...request, repo: "/Users/me/src/web" });
      await until(() => said.length === 1);
    } finally {
      console.error = error;
    }
    expect(said).toEqual([
      "towerline agent: can't report jobs of `/Users/me/src/web`: Towerline doesn't know its code host",
    ]);
  });

  it("never posts over a later run of the same job on the same commit", async () => {
    let release!: () => void;
    const held = new Promise<Posted>((resolve) => {
      release = () => resolve({ failed: "no" });
    });
    let first = true;
    const { posted, fake } = host(() => {
      if (!first) return "posted";
      first = false;
      return held;
    });
    const { store } = reporting(fake);
    const older = store.add(request);
    const newer = store.add(request);
    store.add({ ...request, name: "e2e" });
    await until(() => store.reported(newer.id) !== undefined);
    release();
    await until(() => store.reported(older.id) === SUPERSEDED);
    // At the next start, the older is passed over too.
    store.start(older.id, "local");
    reporter?.sweep();
    await Bun.sleep(20);
    expect(posted.filter((p) => p.includes("towerline/check")).length).toBe(2);
    expect(store.superseded(newer.id)).toBe(false);
  });

  it("posts the later run's status again when the earlier one's post landed after it", async () => {
    let release!: () => void;
    const held = new Promise<Posted>((resolve) => {
      release = () => resolve("posted");
    });
    let first = true;
    const { posted, fake } = host(() => {
      if (!first) return "posted";
      first = false;
      return held;
    });
    const { store } = reporting(fake);
    const older = store.add(request);
    const newer = store.add(request);
    await until(() => store.reported(newer.id) !== undefined);
    release();
    await until(() => store.reported(older.id) === SUPERSEDED && posted.length === 3);
    // The last post on the commit is the later run's.
    expect(posted.at(-1)).toBe("4e3f386 towerline/check pending: waiting for a slot on local → posted");
    expect(store.reported(newer.id)).toBe("pending: waiting for a slot on local");
  });

  it("posts a change that came during its last post's tries, and says what failed it", async () => {
    let calls = 0;
    const { posted, fake } = host(() => (++calls <= 2 ? { failed: "no" } : "posted"));
    const { store, said } = reporting(fake, { tries: 2 });
    const job = store.add(request);
    store.start(job.id, "local");
    await until(() => store.reported(job.id) === "pending: running on local");
    expect(said[0]).toContain("couldn't be posted (2 tries)");
    expect(posted.at(-1)).toContain("pending: running on local → posted");
    // A store that fails mid-post: said, never thrown.
    const broken = reporting(host().fake);
    const failing = broken.store.add(request);
    broken.store.reported = () => {
      throw new Error("disk");
    };
    await until(() => broken.said.length > 0);
    expect(broken.said[0]).toBe(`job \`${failing.id}\`: its status wasn't posted: Error: disk`);
  });

  it("posts, when it starts, what changed while no agent was there to post it", async () => {
    const { posted, fake } = host();
    const { store, reporter } = reporting(fake);
    store.onChange = undefined;
    const job = store.add(request);
    store.start(job.id, "local");
    store.setReported(job.id, "pending: waiting for a slot");
    const other = store.add({ ...request, name: "e2e" });
    store.setReported(other.id, "pending: waiting for a slot on local");
    reporter.sweep();
    await until(() => posted.length === 1);
    expect(posted[0]).toContain("towerline/check pending: running on local");
  });

  it("posts eight at once at most, each as its job is by then, and none that waited once it closed", async () => {
    let [out, most] = [0, 0];
    const going: (() => void)[] = [];
    const letGo = () => {
      for (const go of going.splice(0)) go();
    };
    const { posted, fake } = host(async () => {
      most = Math.max(most, ++out);
      await new Promise<void>((go) => going.push(go));
      out--;
      return "posted" as const;
    });
    const { store, reporter } = reporting(fake);
    const jobs = Array.from({ length: 20 }, (_, i) => store.add({ ...request, name: `job${i}` }));
    await until(() => going.length === 8);
    const last = (jobs.at(-1) as Job).id;
    store.end(last, "canceled");
    await until(() => {
      letGo();
      return jobs.every(({ id }) => store.reported(id) !== undefined) && going.length === 0;
    });
    expect([most, posted.length]).toEqual([8, 20]);
    // Its last state alone: it changed while it waited.
    expect(posted.filter((one) => one.includes("job19"))).toEqual([expect.stringContaining("error: canceled")]);
    for (let i = 0; i < 10; i++) store.add({ ...request, name: `more${i}` });
    await until(() => going.length === 8);
    await reporter.close(0);
    letGo();
    await Bun.sleep(10);
    expect([posted.length, going.length]).toEqual([28, 0]);
  });

  it("stops posting once closed, leaving the rest to the next start", async () => {
    const { posted, fake } = host(() => "no-commit");
    const { store, reporter } = reporting(fake, { retryMs: 3600_000 });
    const job = store.add(request);
    await until(() => posted.length === 1);
    await reporter.close(10);
    expect(store.reported(job.id)).toBeUndefined();
    store.start(job.id, "local");
    await Bun.sleep(10);
    expect(posted).toHaveLength(1);
  });

  it("doesn't keep a post that comes back after it closed", async () => {
    let release!: () => void;
    const slow = new Promise<Posted>((resolve) => {
      release = () => resolve("posted");
    });
    const { fake } = host(() => slow);
    const { store, reporter } = reporting(fake);
    const job = store.add(request);
    await reporter.close(0);
    release();
    await Bun.sleep(10);
    expect(store.reported(job.id)).toBeUndefined();
  });
});
