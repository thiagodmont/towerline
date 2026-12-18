import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { InstallCommand } from "@/components/install-command";
import { repoUrl } from "@/lib/shared";

export const metadata: Metadata = {
  title: "Why Towerline exists",
  description:
    "GitHub Actions minutes ran out, so the checks moved to a pre-push hook, and then several projects jammed one laptop. Why Towerline lets each CI job run where it fits, from one queue.",
  alternates: { canonical: "/why" },
};

const PRINCIPLES: { title: string; body: ReactNode }[] = [
  {
    title: "Your choice of machine",
    body: "Each job runs where it fits best: this machine, GitHub's runners or a Linux box. No provider owns your CI.",
  },
  {
    title: "One queue",
    body: "Every project and every coding agent takes turns, instead of starting at once and failing each other.",
  },
  {
    title: "Always in view",
    body: "What runs, what waits and why, in a terminal, the menu bar or the browser, with how long it usually takes.",
  },
  {
    title: "Nothing built in",
    body: "A project's jobs come from its own configuration. Each provider sits behind one interface, so more can be added.",
  },
];

export default function WhyPage() {
  return (
    <main className="relative">
      <div
        aria-hidden="true"
        className="absolute inset-y-0 left-[var(--line-x)] hidden w-[var(--line-w)] -translate-x-1/2 bg-ink xl:block"
      />
      <article className="px-5 pt-10 pb-24 sm:px-8 md:pt-16 xl:pl-[calc(var(--line-x)+5.5rem)]">
        <h1 className="font-display max-w-[14ch] text-[3rem] leading-[0.92] text-balance md:text-[4.5rem] xl:text-[5.5rem]">
          Why Towerline exists
        </h1>
        <p className="mt-8 max-w-[60ch] text-xl leading-relaxed">
          Towerline started with private repositories, GitHub Actions minutes that ran out before the month did, and a
          laptop that had to take over.
        </p>

        <Part title="First, the minutes ran out">
          <p>
            Actions minutes for private repositories are billed. We cut them every way we could: only the jobs a change
            touches, caches that survive a dependency bump, no run after a merge. The budget still ran out, and CI
            failed on every pull request.
          </p>
          <p>
            So the checks moved to a pre-push hook, on the laptop: the fastest feedback there is, and free. It worked,
            for one project at a time.
          </p>
        </Part>

        <Part title="Then the laptop ran out">
          <p>
            Every project got the same hook, and the coding agents working beside it pushed too. Nothing coordinated
            them. On a 12-core laptop:
          </p>
          <ol className="list-decimal space-y-3 pl-6 marker:font-bold">
            <li>A pre-push hook that takes 13 minutes on a quiet machine starts its browser tests.</li>
            <li>Another project's test suite starts on every core. The load passes 20.</li>
            <li>The slowest steps take six times as long, the browser tests time out, and the push fails.</li>
          </ol>
          <p>
            Nothing was wrong with the code, and checking the load first doesn't help: the other run can start a second
            later. What was missing is a queue.
          </p>
        </Part>

        <Part title="Choose where each job runs">
          <p>
            All on GitHub cost too much; all on the laptop jammed it. What works is choosing per job: the quick checks
            on the machine you have, the heavy ones on a Linux box from Instabox or Boat, the macOS build on GitHub's
            runners. Each job lists where it may run; list a second place, and it takes the job when the first is full.
          </p>
          <p>
            Towerline is one queue for all of them, and that buys two things. <strong>Cost:</strong> each job goes to
            the place you picked for it, so Actions minutes go only to the jobs you send to GitHub.{" "}
            <strong>Visibility:</strong> the command line, the menu bar and a local dashboard show every job, wherever
            it runs: what runs, what waits and for what, and the history says what cost you time.
          </p>
          <p>
            It is not a hosted CI service: a small agent on your machine owns the queue, and its results post on your
            pull requests. It's open source under the MIT license.
          </p>
        </Part>

        <Part title="What we hold to">
          <dl className="mt-2 grid gap-x-10 gap-y-8 md:grid-cols-2">
            {PRINCIPLES.map((p) => (
              <div key={p.title} className="border-t-[3px] border-ink pt-4">
                <dt className="text-xl font-extrabold">{p.title}</dt>
                <dd className="mt-2 text-lg leading-relaxed">{p.body}</dd>
              </div>
            ))}
          </dl>
        </Part>

        <Part title="Put it in your project">
          <p>
            Start small: put <code className="bg-wash px-1.5 font-mono text-[0.88em]">towerline run --</code> in front
            of your heaviest command, and it takes turns. Then describe the project's jobs in{" "}
            <code className="bg-wash px-1.5 font-mono text-[0.88em]">.towerline/towerline.yml</code> and queue them from
            your pre-push hook.
          </p>
          <InstallCommand className="mt-8" />
          <div className="mt-6 flex flex-wrap gap-x-8 gap-y-2 text-lg font-semibold">
            <Link href="/docs/quickstart" className="prose-link">
              Quickstart
            </Link>
            <Link href="/docs/add-to-your-project" className="prose-link">
              Add it to your project
            </Link>
            <a href={`${repoUrl}/blob/main/docs/PLAN.md`} className="prose-link">
              Read the design
            </a>
          </div>
        </Part>
      </article>
    </main>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="relative mt-20 md:mt-24">
      <span
        aria-hidden="true"
        className="absolute top-[0.55em] hidden size-14 -translate-x-1/2 -translate-y-1/2 rounded-full border-[8px] border-ink bg-paper xl:block"
        style={{ left: "calc(-5.5rem)" }}
      />
      <h2 className="font-display max-w-[20ch] text-[2rem] leading-[1] text-balance md:text-[2.75rem]">{title}</h2>
      <div className="mt-6 max-w-[64ch] space-y-5 text-lg leading-relaxed">{children}</div>
    </section>
  );
}
