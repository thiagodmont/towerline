import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { InstallCommand } from "@/components/install-command";
import { JobRider } from "@/components/job-rider";
import { repoUrl } from "@/lib/shared";
import { towerlineVersion } from "@/lib/towerline";

export const metadata: Metadata = { alternates: { canonical: "/" } };

/* The page is one route. Three project lines enter from the left and merge into the black queue line, which runs down
   the page; every section is a station on it, and at the end it branches into the four places a job can run. */

const PROJECTS = [
  { name: "storefront", jobs: ["lint", "test", "e2e"], color: "var(--color-line-web)", y: 40 },
  { name: "mobile-app", jobs: ["unit", "ios"], color: "var(--color-line-api)", y: 180 },
  { name: "billing", jobs: ["test", "fuzz"], color: "var(--color-line-agent)", y: 320 },
];

const TARGETS: {
  id: string;
  name: string;
  what: string;
  color: string;
  text: string;
  href: string;
  link?: string;
  planned?: boolean;
  /** The example job on this branch (as in LS_EXAMPLE), and how far along it it's drawn. */
  job?: { name: string; at: string };
}[] = [
  {
    id: "local",
    name: "Local",
    what: "This machine",
    color: "var(--color-local)",
    text: "Fast feedback with your own tools, and no bill. Jobs from every project and agent take turns for its slots.",
    href: "/docs/guides/slots-and-locks",
    job: { name: "storefront › ci/lint", at: "16%" },
  },
  {
    id: "github",
    name: "GitHub",
    what: "GitHub's machines",
    color: "var(--color-github)",
    text: "Linux and macOS runners, for the jobs that need them. Your agent starts them through a small dispatcher workflow, on your Actions minutes.",
    href: "/docs/targets/github",
    job: { name: "mobile-app › ci/ios", at: "17%" },
  },
  {
    id: "instabox",
    name: "Instabox",
    what: "A Linux box per job",
    color: "var(--color-instabox)",
    text: "A new box for each job on your own Instabox plan, not GitHub's minutes. Deleted when it ends, given none of your credentials.",
    href: "/docs/targets/instabox",
  },
  {
    id: "boat",
    name: "Boat",
    what: "A Linux box per job",
    color: "var(--color-boat)",
    text: "A new box for each job on your own Boat plan, not GitHub's minutes, with none of your stored secrets.",
    href: "/docs/targets/boat",
    job: { name: "storefront › ci/e2e", at: "18%" },
  },
  {
    id: "next",
    name: "More to come",
    what: "Next providers",
    color: "var(--ink)",
    text: "Each provider sits behind one interface in the core, so more are on the way. Tell us which one you'd use.",
    href: `${repoUrl}/issues/new?template=feature_request.yml`,
    link: "Ask for one",
    planned: true,
  },
];

export default function HomePage() {
  const version = towerlineVersion();
  return (
    <main className="relative overflow-x-clip">
      <Hero version={version} />
      <div className="relative">
        <JobRider stations={["why", "how", "see", "add"]} />
        <Station id="why" title="Out of minutes, then out of cores.">
          <WhySection />
        </Station>
        <Station id="how" title="Wait for a slot. Run. Report.">
          <HowSection />
        </Station>
        <Station id="see" title="What runs and waits, at a glance.">
          <SeeSection />
        </Station>
        <Station id="add" title="Push first. Check after.">
          <AddSection />
        </Station>
      </div>
      <Branches />
      <EndOfLine />
    </main>
  );
}

/* ---------------------------------------------------------------- the line ---- */

/** A stretch of the queue line, the full height of its section. */
function LineSegment({ from = "0", to = "0" }: { from?: string; to?: string }) {
  return (
    <div
      aria-hidden="true"
      className="absolute left-[var(--line-x)] w-[var(--line-w)] -translate-x-1/2 bg-ink"
      style={{ top: from, bottom: to }}
    />
  );
}

/** A station disc on the line. */
function Disc({ className = "", size = "md" }: { className?: string; size?: "md" | "lg" }) {
  const dims =
    size === "lg"
      ? "size-9 border-[6px] md:size-14 md:border-[8px]"
      : "size-7 border-[5px] md:size-10 md:border-[7px] xl:size-12";
  return (
    <span
      aria-hidden="true"
      className={`absolute left-[var(--line-x)] z-[5] -translate-x-1/2 rounded-full border-ink bg-paper ${dims} ${className}`}
    />
  );
}

function Station({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="relative scroll-mt-8">
      <LineSegment />
      <Disc className="top-[4.6rem] -translate-y-1/2 md:top-[5.4rem]" />
      <div className="pr-5 pb-20 pl-[calc(var(--line-x)+2.25rem)] pt-16 sm:pr-8 md:pt-[4.5rem] md:pb-28 md:pl-[calc(var(--line-x)+4rem)] xl:pl-[calc(var(--line-x)+5.5rem)]">
        <h2
          id={`${id}-title`}
          className="font-display max-w-[18ch] text-[2.25rem] leading-[0.98] text-balance md:text-[3.25rem] xl:text-[4rem]"
        >
          {title}
        </h2>
        <div className="mt-8 md:mt-10">{children}</div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- hero ---- */

function Hero({ version }: { version: string }) {
  return (
    <section aria-labelledby="hero-title" className="relative">
      {/* Below the interchange, the queue line runs on into the stations. */}
      <LineSegment from="var(--merge-y)" />
      <ProjectLines />
      <MobileProjectLines />
      <div className="relative z-[6] pr-5 pb-20 pl-[calc(var(--line-x)+2.25rem)] pt-[9.25rem] sm:pr-8 md:pt-14 md:pb-24 md:pl-[calc(var(--line-x)+4rem)] xl:pl-[calc(var(--line-x)+5.5rem)] xl:pt-16">
        <h1
          id="hero-title"
          className="font-display max-w-[13ch] text-[3.1rem] leading-[0.9] text-balance sm:text-[4.25rem] md:text-[5.25rem] xl:text-[6rem]"
        >
          Every project, one queue, any machine.
        </h1>
        <p className="mt-7 max-w-[60ch] text-lg leading-relaxed md:text-xl">
          All your projects share one queue, and each CI job runs where it fits: this machine, GitHub's runners, or a
          Linux box on Instabox or Boat. You see every project's jobs, wherever they run, in one place.
        </p>
        <InstallCommand className="mt-9" />
        <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-2">
          <Link href="/docs/quickstart" className="prose-link text-lg font-semibold">
            Read the quickstart
          </Link>
          <span className="font-mono text-sm text-quiet tabular">v{version} · macOS and Linux · MIT</span>
        </div>
      </div>
    </section>
  );
}

/** Below md, the same merge, small: three short lines into the rail's first station, each named beside it. */
function MobileProjectLines() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute top-4 left-0 h-[104px] w-full md:hidden">
      <svg width="48" height="104" viewBox="0 0 48 104" className="absolute top-0 left-0 overflow-visible">
        <title>Projects merging into the queue</title>
        <path d="M-2 10 H6 L36 52" stroke={PROJECTS[0].color} strokeWidth="7" fill="none" />
        <path d="M-2 52 H36" stroke={PROJECTS[1].color} strokeWidth="7" fill="none" />
        <path d="M-2 94 H6 L36 52" stroke={PROJECTS[2].color} strokeWidth="7" fill="none" />
        <circle cx="36" cy="52" r="13" fill="var(--paper)" stroke="var(--ink)" strokeWidth="6" />
      </svg>
      <ul className="absolute top-[3px] left-[calc(var(--line-x)+2.25rem)] space-y-7 text-sm font-extrabold">
        {PROJECTS.map((p) => (
          <li key={p.name} className="flex items-center gap-2 leading-none whitespace-nowrap">
            <span className="inline-block h-[6px] w-4" style={{ background: p.color }} />
            {p.name}
            <span className="font-mono text-xs leading-none font-normal text-quiet">{p.jobs.join(" · ")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Three example projects' lines entering from the page's left edge and merging at the interchange, where the queue
 * line starts. Horizontal runs are plain bars (they stretch with the page); the merge is a fixed drawing at the line.
 */
function ProjectLines() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute top-[var(--merge-top)] left-0 hidden h-[360px] w-[var(--line-x)] md:block"
    >
      <div className="absolute top-0 right-0 h-[360px] w-[160px] origin-top-right scale-[var(--merge-scale)]">
        <svg viewBox="0 0 160 360" width="160" height="360" className="absolute inset-0 overflow-visible">
          <title>Projects merging into the queue</title>
          <path d="M-2 40 H20 L160 180" stroke={PROJECTS[0].color} strokeWidth="16" fill="none" />
          <path d="M-2 180 H160" stroke={PROJECTS[1].color} strokeWidth="16" fill="none" />
          <path d="M-2 320 H20 L160 180" stroke={PROJECTS[2].color} strokeWidth="16" fill="none" />
          <circle cx="160" cy="180" r="30" fill="var(--paper)" stroke="var(--ink)" strokeWidth="9" />
        </svg>
      </div>
      {/* The straight runs from the page's edge to the drawing. */}
      {PROJECTS.map((p) => (
        <div
          key={p.name}
          className="absolute left-0 h-4 origin-left"
          style={{
            top: `calc(${p.y}px * var(--merge-scale) - 8px * var(--merge-scale))`,
            right: "calc(160px * var(--merge-scale) - 2px)",
            height: "calc(16px * var(--merge-scale))",
            background: p.color,
          }}
        >
          <span className="absolute bottom-[calc(100%+0.4rem)] left-3 text-xs leading-none font-extrabold whitespace-nowrap text-ink xl:left-5 xl:text-base">
            {p.name}
          </span>
          <span className="absolute top-[calc(100%+0.5rem)] left-5 hidden font-mono text-xs leading-none whitespace-nowrap text-quiet xl:block">
            {p.jobs.join(" · ")}
          </span>
          {/* One marker per job, spread over the ride; at rest side by side (reduced motion). */}
          {p.jobs.map((job, i) => (
            <span
              key={job}
              className="rider absolute top-1/2 h-[calc(100%-4px)] w-5 -translate-y-1/2 rounded-full bg-ink"
              style={{ animationDelay: `${i * -2.2}s`, ["--rest" as string]: `${12 + i * 30}%` }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- stations ---- */

function Prose({ children }: { children: ReactNode }) {
  return <div className="max-w-[62ch] space-y-5 text-lg leading-relaxed">{children}</div>;
}

function WhySection() {
  return (
    <Prose>
      <p>
        GitHub Actions minutes for private repositories ran out, so the checks moved to a pre-push hook on the laptop:
        fast and free, for one project at a time. Then several projects and coding agents pushed at once. Their test
        suites shared every core, the browser tests timed out, and pushes failed with nothing wrong in the code.
      </p>
      <p>
        All on GitHub cost too much; all on the laptop jammed it. What works is choosing per job, without being tied to
        one provider: the quick checks here, the heavy ones on a Linux box, the macOS build on GitHub's runners.
        Towerline puts them in one queue and shows each one, wherever it runs.
      </p>
      <p>
        <Link href="/why" className="prose-link font-semibold">
          Why Towerline exists
        </Link>
      </p>
    </Prose>
  );
}

function HowSection() {
  const steps: { title: string; body: ReactNode; code?: string }[] = [
    {
      title: "Queue it",
      body: (
        <>
          Put <Code>towerline run --</Code> in front of a heavy command, or list a project's jobs in{" "}
          <Code>.towerline/towerline.yml</Code>: commands, or the jobs of its GitHub Actions workflows.
        </>
      ),
      code: "towerline run -- pnpm test",
    },
    {
      title: "Wait for a slot",
      body: "Every project's jobs wait in one queue. Each runs on the target you chose for it, or the next on its list when that one is full.",
    },
    {
      title: "Report",
      body: (
        <>
          It exits with the command's code. With <Code>--report</Code>, its status posts on the commit and its pull
          request as <Code>towerline/&lt;name&gt;</Code>.
        </>
      ),
    },
  ];
  return (
    <ol className="grid max-w-5xl gap-10 lg:grid-cols-3 lg:gap-8">
      {steps.map((step, i) => (
        <li key={step.title} className="border-t-[3px] border-ink pt-4">
          <div className="flex items-baseline gap-3">
            <span className="font-mono text-sm font-bold tabular">{i + 1}</span>
            <h3 className="text-xl font-extrabold">{step.title}</h3>
          </div>
          <p className="mt-3 text-lg leading-relaxed">{step.body}</p>
          {step.code ? <Terminal className="mt-4">{step.code}</Terminal> : null}
        </li>
      ))}
    </ol>
  );
}

const LS_EXAMPLE = `local: 2 of 2 slots in use
  running  storefront › ci/lint  jmxm8fcg7613925b0  for 25 s, about 10 s left  fix/login #12
  running  billing › ci/test     jmxm8fcot0cce706e  for 1 min 5 s, about 40 s left  main
  waiting  mobile-app › ci/unit  jmxm8fd1a2b3c4d5e  for 20 s, starts in about 10 s, 1st in line  feat/tabs #31
github
  running  mobile-app › ci/ios  jmxm8fd3b7c1e2f4a  for 3 min 2 s, about 4 min left  feat/tabs #31
boat
  running  storefront › ci/e2e  jmxm8fd9k7h6g5f4e  for 2 min 40 s, about 5 min left  fix/login #12`;

function SeeSection() {
  return (
    <div className="max-w-5xl">
      <Prose>
        <p>
          <Code>towerline ls</Code> in a terminal, an icon in the macOS menu bar, and a dashboard in the browser served
          by the agent on your machine. Each shows every job by where it runs, here, on GitHub or on a box: what runs,
          what waits and for what, and how long it should take.
        </p>
      </Prose>
      <figure className="mt-10 min-w-0">
        <Terminal prompt="towerline ls">{LS_EXAMPLE}</Terminal>
        <figcaption className="mt-3 text-sm text-quiet">
          Example output of towerline ls: three projects' jobs, in three places
        </figcaption>
      </figure>
      <div className="mt-12 grid gap-8 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] lg:items-start lg:gap-12">
        <figure className="min-w-0">
          <MenuBarExample />
          <figcaption className="mt-3 text-sm text-quiet">The menu bar, for the same queue</figcaption>
        </figure>
        <div className="max-w-[52ch] space-y-5 text-lg leading-relaxed">
          <p>
            The icon counts what runs and waits. Its menu lists each job with how long it has been running or waiting,
            when it should start or end, and what it waits for; it opens a job's log, and cancels it.
          </p>
          <p>
            <Code>towerline dashboard</Code> opens the same queue in the browser, with each run's log and timeline, each
            job's history and the signals: the waits, flaky runs and reruns that cost you time.
          </p>
          <p>
            <Link href="/docs/guides/menu-bar-and-dashboard" className="prose-link font-semibold">
              The menu bar and the dashboard
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}

/** The menu bar's menu, drawn from what it shows for the ls example (menubar/test/describe.txt). */
function MenuBarExample() {
  return (
    <div className="border-[3px] border-ink bg-paper text-[0.95rem]">
      <div className="flex items-center justify-between border-b-[3px] border-ink bg-ink px-4 py-2 text-paper">
        <span className="font-mono text-sm">Towerline: 4 running, 1 waiting</span>
        <span className="font-mono text-sm tabular">4·1</span>
      </div>
      <div className="space-y-3 px-4 py-4">
        <div className="font-mono text-sm text-quiet">local: 2 of 2 slots in use</div>
        <MenuJob
          name="storefront › ci/lint"
          state="running for 25 s on local, about 10 s left · fix/login #12"
          color="var(--color-local)"
        />
        <MenuJob
          name="billing › ci/test"
          state="running for 1 min 5 s on local, about 40 s left · main"
          color="var(--color-local)"
        />
        <MenuJob
          name="mobile-app › ci/unit"
          state="waiting for 20 s, starts in about 10 s, 1st in line · feat/tabs #31"
        />
        <div className="border-t border-rule pt-3 font-mono text-sm text-quiet">github</div>
        <MenuJob
          name="mobile-app › ci/ios"
          state="running for 3 min 2 s on github, about 4 min left · feat/tabs #31"
          color="var(--color-github)"
        />
        <div className="border-t border-rule pt-3 font-mono text-sm text-quiet">boat</div>
        <MenuJob
          name="storefront › ci/e2e"
          state="running for 2 min 40 s on boat, about 5 min left · fix/login #12"
          color="var(--color-boat)"
        />
        <div className="border-t border-rule pt-3 font-semibold">Open dashboard</div>
      </div>
    </div>
  );
}

function MenuJob({ name, state, color }: { name: string; state: string; color?: string }) {
  return (
    <div className="flex min-w-0 gap-3">
      <span
        aria-hidden="true"
        className="mt-1.5 size-3 shrink-0 rounded-full border-2 border-ink"
        style={{ background: color ?? "var(--paper)" }}
      />
      <div className="min-w-0">
        <div className="font-bold">{name}</div>
        <div className="text-quiet">{state}</div>
      </div>
    </div>
  );
}

const ROUTE_EXAMPLE = `jobs:
  ci/lint:  { targets: [local] }           # seconds, on the machine you have
  ci/e2e:   { targets: [boat, instabox] }  # a Linux box, not your Actions minutes
  ci/ios:   { targets: [github] }          # needs macOS: GitHub's runners`;

const YML_EXAMPLE = `jobs:
  checks/test: { run: pnpm i --frozen-lockfile && pnpm test }
  ci/e2e: { weight: 2, locks: ["web:db"] }
sets:
  pre-push: [checks/test, ci/e2e]`;

const HOOK_EXAMPLE = `towerline run --detach --report --replace \\
  --set pre-push --commit "$local_sha" \\
  --branch "\${remote_ref#refs/heads/}" --repo "$2"`;

function AddSection() {
  return (
    <div className="max-w-5xl">
      <Prose>
        <p>
          A pre-push hook that waits for its checks holds the push for as long as they take. Queue them instead: the
          push goes at once, each check runs in a checkout of the commit when it has a slot, and its status lands on the
          pull request beside CI's.
        </p>
      </Prose>
      <ol className="mt-10 space-y-10">
        <AddStep n={1} title="Say what to run" file=".towerline/towerline.yml" code={YML_EXAMPLE}>
          A command of your own, or a job of your GitHub Actions workflows (<Code>ci/e2e</Code> is the job{" "}
          <Code>e2e</Code> of <Code>.towerline/workflows/ci.yml</Code>; <Code>towerline import</Code> copies a workflow
          there).
        </AddStep>
        <AddStep n={2} title="Queue the set from your pre-push hook" file=".githooks/pre-push" code={HOOK_EXAMPLE}>
          For each branch pushed, the hook queues the set for the commit, and the push goes on.
        </AddStep>
        <AddStep n={3} title="Push">
          <Code>git push</Code> returns at once. <Code>towerline/checks/test</Code> and <Code>towerline/ci/e2e</Code>{" "}
          appear on the pull request when they end. A newer push of the branch replaces the checks still waiting.
        </AddStep>
      </ol>
      <p className="mt-10 text-lg">
        <Link href="/docs/add-to-your-project" className="prose-link font-semibold">
          Add it to your project, step by step
        </Link>
      </p>
    </div>
  );
}

function AddStep({
  n,
  title,
  file,
  code,
  children,
}: {
  n: number;
  title: string;
  file?: string;
  code?: string;
  children: ReactNode;
}) {
  return (
    <li className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,0.75fr)_minmax(0,1.25fr)] lg:gap-10">
      <div className="min-w-0">
        <div className="flex items-baseline gap-3 border-t-[3px] border-ink pt-4">
          <span className="font-mono text-sm font-bold tabular">{n}</span>
          <h3 className="text-xl font-extrabold">{title}</h3>
        </div>
        <p className="mt-3 text-lg leading-relaxed">{children}</p>
      </div>
      {code ? <Terminal title={file}>{code}</Terminal> : null}
    </li>
  );
}

/* ---------------------------------------------------------------- branches ---- */

function Branches() {
  return (
    <section id="where" aria-labelledby="where-title" className="relative">
      {/* The queue line runs down to the last branch and stops there. */}
      <LineSegment to="var(--last-branch)" />
      <Disc className="top-[4.6rem] -translate-y-1/2 md:top-[5.4rem]" />
      <div className="pr-5 pt-16 pl-[calc(var(--line-x)+2.25rem)] sm:pr-8 md:pt-[4.5rem] md:pl-[calc(var(--line-x)+4rem)] xl:pl-[calc(var(--line-x)+5.5rem)]">
        <h2
          id="where-title"
          className="font-display max-w-[18ch] text-[2.25rem] leading-[0.98] text-balance md:text-[3.25rem] xl:text-[4rem]"
        >
          Each job where it fits.
        </h2>
        <p className="mt-8 max-w-[62ch] text-lg leading-relaxed">
          A job's <Code>targets</Code> say where it runs. One project can keep its quick checks here, send its browser
          tests to a Linux box and its macOS build to GitHub. List a second target, and it takes the job when the first
          is full. GitHub is on by default; each machine turns on the other providers it can use.
        </p>
        <Terminal title=".towerline/towerline.yml" className="mt-8 max-w-3xl">
          {ROUTE_EXAMPLE}
        </Terminal>
      </div>
      <ul className="mt-12 pb-16 md:mt-16">
        {TARGETS.map((t, i) => (
          <li
            key={t.id}
            className="relative pt-10 md:pt-12"
            style={i === TARGETS.length - 1 ? { ["--is-last" as string]: 1 } : undefined}
          >
            <div className="pr-5 pl-[calc(var(--line-x)+2.25rem)] sm:pr-8 md:pl-[calc(var(--line-x)+4rem)] xl:pl-[calc(var(--line-x)+5.5rem)]">
              <div className="grid max-w-5xl gap-2 md:grid-cols-[14rem_minmax(0,1fr)_auto] md:items-baseline md:gap-8">
                <h3 className="text-2xl font-extrabold">
                  {t.name}
                  <span className="block text-base font-medium text-quiet">{t.what}</span>
                </h3>
                <p className="max-w-[56ch] text-lg leading-relaxed">{t.text}</p>
                {t.planned ? (
                  <a href={t.href} className="prose-link font-semibold whitespace-nowrap">
                    {t.link}
                  </a>
                ) : (
                  <Link href={t.href} className="prose-link font-semibold whitespace-nowrap">
                    {t.name} docs
                  </Link>
                )}
              </div>
            </div>
            {/* The branch: leaves the queue line to the right and runs to a terminal station at the page's edge. */}
            <div aria-hidden="true" className="relative mt-5 h-6">
              <div
                className="absolute top-1/2 right-10 h-[10px] -translate-y-1/2 md:h-[14px] xl:h-4"
                style={{
                  left: "var(--line-x)",
                  // Planned: solid out of the end station, then dashed.
                  background: t.planned
                    ? "linear-gradient(90deg, var(--ink) 0 2.5rem, transparent 2.5rem), repeating-linear-gradient(90deg, var(--ink) 0 1.5rem, transparent 1.5rem 2.5rem)"
                    : t.color,
                }}
              />
              <span className="absolute top-1/2 right-10 size-6 translate-x-1/2 -translate-y-1/2 rounded-full border-[5px] border-ink bg-paper md:size-8 md:border-[6px]" />
              {t.job ? (
                <span
                  className="absolute top-1/2 -translate-y-1/2"
                  style={{ left: `calc(var(--line-x) + ${t.job.at})` }}
                >
                  <span className="block h-5 w-12 rounded-full border-[3px] border-paper bg-ink md:h-7 md:w-16" />
                  <span className="absolute top-[calc(100%+0.5rem)] left-0 font-mono text-sm font-bold whitespace-nowrap text-ink">
                    {t.job.name} <span className="font-sans font-medium text-quiet">running here</span>
                  </span>
                </span>
              ) : null}
              {i === TARGETS.length - 1 ? (
                <span className="absolute top-1/2 left-[var(--line-x)] z-[1] size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-[5px] border-ink bg-paper md:size-10 md:border-[7px] xl:size-12" />
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function EndOfLine() {
  return (
    <section aria-labelledby="end-title" className="border-t-[3px] border-ink bg-local">
      <div className="px-5 py-20 sm:px-8 md:py-28 xl:pl-[calc(var(--line-x)+5.5rem)]">
        <h2 id="end-title" className="font-display max-w-[16ch] text-[2.5rem] leading-[0.95] md:text-[4rem]">
          Try it on your next push.
        </h2>
        <InstallCommand className="mt-9" onYellow />
        <div className="mt-7 flex flex-wrap gap-x-8 gap-y-3 text-lg font-semibold">
          <Link href="/docs/quickstart" className="prose-link">
            Quickstart
          </Link>
          <Link href="/docs" className="prose-link">
            Read the docs
          </Link>
          <a href={repoUrl} className="prose-link">
            Star it on GitHub
          </a>
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- bits ---- */

function Code({ children }: { children: ReactNode }) {
  return <code className="bg-wash px-1.5 py-0.5 font-mono text-[0.88em] [overflow-wrap:anywhere]">{children}</code>;
}

function Terminal({
  children,
  title,
  prompt,
  className = "",
}: {
  children: string;
  title?: string;
  prompt?: string;
  className?: string;
}) {
  return (
    <div className={`min-w-0 bg-ink text-paper ${className}`}>
      {title ? (
        <div className="border-b border-[#333] px-4 py-2 font-mono text-xs tracking-wide text-[#bdbdbd]">{title}</div>
      ) : null}
      <pre className="overflow-x-auto px-4 py-4 font-mono text-[0.85rem] leading-relaxed md:text-[0.9rem]">
        {prompt ? (
          <>
            <span className="text-local">$ </span>
            {prompt}
            {"\n"}
          </>
        ) : null}
        {children}
      </pre>
    </div>
  );
}
