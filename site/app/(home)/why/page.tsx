import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { InstallCommand } from "@/components/install-command";
import { repoUrl } from "@/lib/shared";

export const metadata: Metadata = {
  title: "Why Towerline exists",
  description:
    "Local CI is fast and free until several projects or coding agents run it at once, and cloud CI minutes run out. Why Towerline puts every job in one queue.",
  alternates: { canonical: "/why" },
};

const PRINCIPLES: { title: string; body: ReactNode }[] = [
  {
    title: "Local first",
    body: "The machine you already have runs a job when it has room. The cloud is for overflow, for when minutes run out, and for what this machine can't do.",
  },
  {
    title: "One queue",
    body: "Every project and every agent on a machine takes turns in the same queue, instead of starting at once and slowing each other down until they fail.",
  },
  {
    title: "Nothing built in",
    body: "A project's jobs come from its own configuration. No project, language, test runner or provider is part of the core: each target and code host sits behind one interface, so another can be added.",
  },
  {
    title: "Show what's happening",
    body: "What runs, what waits and why is always one command or one glance at the menu bar away, with how long it usually takes.",
  },
  {
    title: "Push first, check after",
    body: "You keep working while your checks run. They report on the pull request, where a reviewer looks for them anyway.",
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
          Towerline started with one laptop, several projects, and a pre-push hook that kept failing for no reason that
          had anything to do with the code being pushed.
        </p>

        <Part title="Local CI is fast and free, until it isn't">
          <p>
            Running a project's checks on your own machine before a push is the fastest feedback you can get, and it
            costs nothing. So you do it for every project, and so do the coding agents working beside you, each in its
            own worktree.
          </p>
          <p>Nothing coordinates them. On a 12-core laptop, this is what it looked like:</p>
          <ol className="list-decimal space-y-3 pl-6 marker:font-bold">
            <li>
              A pre-push hook takes about 13 minutes on a quiet machine: browser tests, API fuzzing, a database in a
              container.
            </li>
            <li>Another project's test suite starts on every core.</li>
            <li>The load goes past 20. The slowest steps take six times as long, and the browser tests time out.</li>
            <li>The push fails. Nothing was wrong with the code.</li>
          </ol>
          <p>
            Checking the load before starting doesn't help: the other run can start a second later. What's missing is a
            queue: a heavy run waits its turn instead of colliding.
          </p>
        </Part>

        <Part title="Cloud CI runs out">
          <p>
            Moving everything to a hosted CI service trades the collisions for a bill and a wait. Minutes cost money,
            free tiers run out, and when they do, CI stops.
          </p>
          <p>
            So the queue also needs somewhere else to send a job: GitHub's machines, or a fresh Linux box on Instabox or
            Boat, when this machine is busy or when a job asks for it. You choose which providers a job may use and in
            what order, so when GitHub's minutes run out, its jobs can go to Instabox or Boat instead.
          </p>
        </Part>

        <Part title="What Towerline does">
          <p>
            Towerline is one queue for every project's CI jobs on a machine. A job is a command, or a job of a workflow
            written in GitHub Actions' syntax. It waits for a slot, then runs on the first of its targets with room:
            this machine first, then the cloud providers you turned on. Its result posts on the commit and its pull
            request. The command line, the menu bar and a local dashboard show what runs and waits, and its history says
            what cost you time.
          </p>
          <p>
            It is not a hosted CI service. It runs on your machine, as a small agent, and sends jobs only to the
            providers you configure. It's open source under the MIT license.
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
            of your heaviest command, and it takes turns. When that works, describe the project's jobs in{" "}
            <code className="bg-wash px-1.5 font-mono text-[0.88em]">.towerline/towerline.yml</code>, queue them from
            your pre-push hook, and let them report on your pull requests.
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
