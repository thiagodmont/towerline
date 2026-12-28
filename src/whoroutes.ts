import { type RouterView, type StandbyView, WATCHES_NONE, whyNotLent } from "./beats.ts";
import type { CloudflareView } from "./cloudflare/onpage.ts";
import { PRICES } from "./cloudflare/setup.ts";
import { SET_UP } from "./cloudflarepage.ts";
import {
  capital,
  type Html,
  html,
  listed,
  type Part,
  plural,
  quoted,
  ROUTER,
  route,
  THIS,
  targetName,
} from "./html.ts";
import type { MachinesView, MachineView } from "./machines.ts";
import { CLOUD_NAMES, GITHUB } from "./routing.ts";
import type { ChangeView } from "./standbychanges.ts";
import {
  CHOOSE,
  canChoose,
  changeOverPanel,
  choosePanel,
  otherPlace,
  type PlaceCard,
  REMOVE_THERE,
  standbyHost,
} from "./standbyplaces.ts";
import { ANYWAY_MS, SILENT_MS } from "./starter.ts";
import { type LsView, placeOf } from "./views.ts";

/*
 * Who routes, on the dashboard's Router page (docs/plan/router-page.md › Choosing who routes): this machine or its standby, as
 * its user chooses there, and what each choice does before it is made.
 */

const TRUST = "https://towerline.dev/docs/guides/standby#let-the-standby-route-and-keep-working-here";

/** What is asked before the router is another (`?do=`): to have the standby route for good, or this machine again. */
export const TO_THERE = "route-there";
export const TO_HERE = "route-here";

const GUIDE = html`<a href="https://towerline.dev/docs/guides/standby" target="_blank" rel="noreferrer">How a standby works</a>`;

/**
 * Whether its user has the standby route for good, with this machine as one of those that it gives jobs to. Not on a machine that has
 * joined another's queue since: that one routes there, whatever this one's own standby still does for it.
 */
export const routesThere = (its: RouterView | undefined, { machines }: MachinesView): boolean =>
  its?.standby != null &&
  its.standby.lent !== null &&
  its.standby.works &&
  machines.every((m) => m.here || !m.role.router);

/** What the standby is called: as nothing says what it is on, `YOURS`, whose first letter is large where a sentence starts. */
const YOURS = "your standby";
const starts = (on: string) => (on === YOURS ? capital(on) : on);
type Where = Pick<StandbyView, "address" | "machine">;
const calledThere = (standby: Where) => placeOf(standby) ?? YOURS;
/** Whether that is a cloud, in an account of its user's. */
const isCloud = (standby: Where) => standby.machine === null && placeOf(standby) !== null;

/**
 * The clouds that the standby can run jobs on: those whose key it was sent, and GitHub's machines when it may start any there.
 * Nothing when that isn't known, as when a Towerline before 0.33.0 sent it.
 */
export function cloudsThere(its: RouterView, cloudflare: CloudflareView | undefined): readonly string[] | undefined {
  const starts = cloudflare?.made?.starts !== false;
  return its.keys?.map(({ cloud }) => cloud).filter((cloud) => cloud !== GITHUB || starts);
}

export interface WhoAsked {
  router?: RouterView;
  /** Whether this page may change it, and what it asks for sure (`TO_THERE`, `TO_HERE`). */
  pauses?: boolean;
  change?: string | undefined;
  cloudflare?: CloudflareView;
  /** What is being changed of which standby there is, or was last; none on a page that can't change it. */
  changing?: ChangeView | null;
  /** The clouds that are on, when that is known. */
  clouds?: readonly string[];
}

/**
 * Whether the standby is removed or changed over from this page, and rests for that (`onceIdle`): having it go on ends that. One that
 * a command does isn't known here, and going on is the way out of one that was cut short.
 */
export const isResting = ({ changing, cloudflare }: Pick<WhoAsked, "changing" | "cloudflare">): boolean =>
  (changing?.ended === null && changing.what !== "add") ||
  (cloudflare?.work?.ended === null && cloudflare.work.what === "remove");

/** Who has the queue, to be chosen where it can be; and what becomes of it while that one is away. */
export function whoPart(view: MachinesView, ls: Pick<LsView, "running" | "queued">, asked: WhoAsked): Html {
  const { router: its, pauses = false, cloudflare, changing } = asked;
  const router = view.machines.find((m) => m.role.router);
  const here = view.machines.find((m) => m.here);
  const name = here?.name ?? THIS;
  const does = "has the queue, and says where each job goes";
  const standby = its?.standby ?? null;
  const isThere = routesThere(its, view);
  const turn = isThere ? "" : takesOver(standby, pauses && !isResting(asked), name);
  if (router !== undefined && !router.here) {
    // One that had a standby before it joined another machine's queue has it still, for its own.
    return html`<div data-part="who"><p><b>${router.name}</b> ${does}. This machine runs jobs for it, and what you start here.</p>${
      router.connected
        ? ""
        : html`<p>It isn't connected now: what you push here goes to the queue of this machine meanwhile.</p>`
    }${turn}</div>`;
  }
  const runs = here?.slots === 0 ? "It has no slots, so it runs none itself." : "It runs jobs too.";
  if (its !== undefined && standby !== null) {
    const on = calledThere(standby);
    const awake = standby.machine === null ? "It never sleeps" : "It is another of your machines";
    if (!pauses)
      return html`<div data-part="who">${
        isThere
          ? html`<p><b>${starts(on)}</b> ${does}. ${name} is one of the machines that it sends jobs to.</p>`
          : html`<p><b>${name}</b> ${does}. ${runs}</p>`
      }${turn}</div>`;
    const wants = asked.change === TO_THERE ? !isThere : asked.change === TO_HERE ? isThere : false;
    const said = standby.lent !== null && !isThere ? " Its new pushes are handed over for now." : "";
    // While one is being changed, nothing else is asked of which there is.
    const isBusy = cloudflare?.work?.ended === null || changing?.ended === null;
    const other = changing === undefined || isBusy ? undefined : otherPlace(view, its, cloudflare);
    const over =
      other?.to === undefined || asked.change !== other.to
        ? ""
        : other.to === CHOOSE
          ? choosePanel(view)
          : changeOverPanel(view, its);
    const [first, second] = [isThere ? 1 : 0, isThere ? 0 : 1];
    const cards = routers(over !== "" ? 2 : wants ? second : first, first, [
      {
        ...{ name, to: TO_HERE },
        what: isThere
          ? `It would have the queue again, and ${on} would take over only while it is away.`
          : `It has the queue, and says where each job goes. ${runs}${said}`,
      },
      {
        ...{ name: starts(on), to: TO_THERE },
        what: isThere
          ? `${awake}, and has the queue. ${name} is one of the machines that it sends jobs to.`
          : `${awake}. ${name} is then one of the machines that it sends jobs to.`,
      },
      ...(other === undefined ? [] : [other]),
    ]);
    const panel = !wants
      ? over
      : isThere
        ? herePanel(name, on)
        : // Those that are handed over for now are there already.
          therePanel(standby, view.machines, its, ls, asked, standby.lent === null ? whyNotLent(its) : undefined);
    const without = isThere ? html`<p class="quiet">${withoutIt(on, name)}</p>` : "";
    return html`<div data-part="who">${cards}${panel}${turn}${without}</div>`;
  }
  const who = html`<p><b>${name}</b> ${does}. ${runs}</p>`;
  // One is being made, or deleted: how that goes is below.
  if (cloudflare?.work?.ended === null || changing?.ended === null)
    return html`<div data-part="who">${who}<p class="quiet">Nothing takes over while it is away now.</p></div>`;
  const nothing = "Nothing takes over while it is away: jobs wait for it.";
  const host = standbyHost(its);
  if (changing !== undefined && host !== undefined) {
    const why = its?.places.find(({ machine }) => machine === host)?.why ?? null;
    const left =
      cloudflare === undefined || cloudflare.made === null
        ? ""
        : html`<p class="quiet">Something is on Cloudflare still: setting one up there, or deleting it, was cut short.</p><p class="do"><a class="b" href="${route(ROUTER, { do: SET_UP })}">Go on with Cloudflare</a> <a class="b" href="${route(ROUTER, { do: "remove" })}">Remove Cloudflare…</a></p>`;
    return html`<div data-part="who">${who}<p class="quiet">${nothing} ${host} is to host a standby, and isn't there yet${why === null ? "" : html`: ${quoted(why)}`}. It goes on trying. ${GUIDE}</p><p class="do"><a class="b" href="${route(ROUTER, { do: REMOVE_THERE })}">Remove…</a></p>${left}</div>`;
  }
  if (changing !== undefined && asked.change === CHOOSE && canChoose(view))
    return html`<div data-part="who">${who}<p class="quiet">${nothing} ${GUIDE}</p>${choosePanel(view)}</div>`;
  if (cloudflare === undefined)
    return html`<div data-part="who">${who}<p class="quiet">${nothing} In a terminal, <code>towerline router add cloudflare</code> sets up a standby in your Cloudflare account that does. ${GUIDE}</p></div>`;
  const isCut = cloudflare.made !== null;
  const to = html`<a class="b solid" href="${route(ROUTER, { do: SET_UP })}">${isCut ? "Go on" : "Set up Cloudflare…"}</a>`;
  const others =
    changing !== undefined && canChoose(view)
      ? html` <a class="b" href="${route(ROUTER, { do: CHOOSE })}">Use another machine…</a>`
      : "";
  return html`<div data-part="who">${who}<p class="quiet">${nothing} ${
    isCut
      ? "Setting one up in your Cloudflare account was cut short, and something of it is there."
      : `${others === "" ? "A standby in your Cloudflare account does." : "A standby does, in your Cloudflare account or on another machine of yours that is always on."} Once it is set up it can be the router too, with ${name} as one of its machines.`
  } ${GUIDE}</p><p class="do">${to}${
    isCut ? html` <a class="b" href="${route(ROUTER, { do: "remove" })}">Remove…</a>` : ""
  }${others}</p></div>`;
}

/** What becomes of the pushes while the one that routes can't. */
const withoutIt = (on: string, name: string) =>
  `While ${on} can't be reached, ${name} takes the new pushes. When it can't run for ${plural(ANYWAY_MS / 60_000, "minute")}, ${name} is the router again by itself.`;

/**
 * Those that can route, this machine first, and what could stand by in place of its standby: the one that does, `now`, or that is
 * asked for, is `picked`. Each other leads to its question, and from there the one that routes back to what is so.
 */
function routers(picks: number, now: number, all: readonly PlaceCard[]): Html {
  return html`<ul class="routers" aria-label="Who can route">${all.map(({ name, to, what }, i) => {
    const picked = i === picks;
    const routes = i === now;
    const called =
      picked || (!routes && to === undefined)
        ? name
        : html`<a href="${route(ROUTER, routes ? {} : { do: to as string })}">${name}</a>`;
    return html`<li${picked ? html` class="picked"` : ""}><h3>${called}${
      routes ? html`<span class="sr">, which routes now</span>` : ""
    }</h3><p>${what}</p></li>`;
  })}</ul>`;
}

/** What each thing becomes, before the router is another: nothing is said of what stays as it is. */
function panel(to: "there" | "here", who: string, rows: [string, Part][], whyNot: string | undefined): Html {
  return html`<form class="panel changes" data-machines="route" data-to="${to}" aria-labelledby="route-title"><h2 id="route-title" data-first tabindex="-1">Make ${who} the router?</h2>
<dl>${rows.map(([name, what]) => html`<dt>${name}</dt><dd>${what}</dd>`)}</dl>
<p class="do"><button class="b solid" name="route">Make ${who} the router</button> <a class="b" href="${route(ROUTER)}">Cancel</a></p>
<p class="said${whyNot === undefined ? "" : " refused"}" id="route-said"${whyNot === undefined ? "" : html` data-own`} role="status">${
    whyNot === undefined ? "" : quoted(`${capital(whyNot)}.`)
  }</p>
<p class="quiet">You can change it back here at any time.</p></form>`;
}

function therePanel(
  standby: Where,
  machines: readonly MachineView[],
  its: RouterView,
  { running, queued }: Pick<LsView, "running" | "queued">,
  { clouds = [], cloudflare }: WhoAsked,
  whyNot: string | undefined,
): Html {
  const on = calledThere(standby);
  const here = machines.find((m) => m.here);
  const name = here?.name ?? THIS;
  const others = machines.filter((m) => !m.here);
  const [all, not] = [others.filter((m) => m.standby === true), others.filter((m) => m.standby !== true)];
  // The standby is told what is set here of each.
  const [paused, none] = [all.filter((m) => m.paused), all.filter((m) => !m.paused && m.projects?.length === 0)];
  const asks = all.filter((m) => !m.paused && m.projects?.length !== 0);
  const names = (those: readonly { name: string }[]) => listed(those.map((one) => one.name));
  const there = cloudsThere(its, cloudflare);
  // By their usual order, whatever order the settings have.
  const used = there === undefined ? [] : CLOUD_NAMES.filter((cloud) => clouds.includes(cloud));
  const [work, lack] = [
    used.filter((cloud) => there?.includes(cloud)),
    used.filter((cloud) => !there?.includes(cloud)),
  ];
  const called = (those: readonly string[]) => listed(those.map(targetName));
  const left = its.missing.filter(({ why }) => why !== WATCHES_NONE).map(({ project }) => project);
  const isOne = running + queued === 1;
  const stay =
    running === 0
      ? plural(queued, "job waits", "jobs wait")
      : `${plural(running, "job runs", "jobs run")}${queued === 0 ? "" : ` and ${queued} ${queued === 1 ? "waits" : "wait"}`}`;
  const rows: ([string, Part] | undefined)[] = [
    [
      "The queue",
      `New pushes go to ${on} from now on.${running + queued === 0 ? "" : ` ${stay} here: ${isOne ? "it goes on to its" : "they go on to their"} end from here.`}`,
    ],
    [
      name,
      `${
        here?.slots === 0
          ? "Has no slots, so it is given no job."
          : `Becomes one of its machines, with its ${plural(here?.slots ?? 0, "slot")}.`
      } What you start in a terminal, or a pre-push hook starts, runs here as before.`,
    ],
    asks.length === 0 ? undefined : [names(asks), `${asks.length === 1 ? "Gets" : "Get"} jobs from it too.`],
    paused.length === 0 ? undefined : [names(paused), "Paused, so no job goes there either."],
    none.length === 0 ? undefined : [names(none), "May run no project yet, so no job goes there."],
    not.length === 0
      ? undefined
      : [
          names(not),
          html`${not.length === 1 ? "Gets" : "Get"} no job from it until <code>towerline config set standby on</code> is run there.`,
        ],
    used.length === 0
      ? undefined
      : [
          "Your clouds",
          [
            ...(work.length === 0 ? [] : [`${called(work)} ${work.length === 1 ? "gets" : "get"} jobs from it.`]),
            ...(lack.length === 0
              ? []
              : [
                  `${called(lack)} ${lack.length === 1 ? "doesn't" : "don't"}, as it isn't set up for ${lack.length === 1 ? "that" : "those"}: what only runs there waits.`,
                ]),
          ].join(" "),
        ],
    left.length === 0
      ? undefined
      : ["Not heard there", `The pushes of ${listed(left)} wait until ${name} is the router again.`],
    ["What it did", `Comes to the history here about once an hour, when nothing runs there.`],
    ["If it fails", withoutIt(on, name)],
    [
      "Whom you trust",
      html`Whoever may ${standby.machine !== null ? `use ${on}` : `change what runs ${on === YOURS ? "there" : `in your ${on} account`}`} can then have ${name} run the jobs of your branches again, at any time. <a href="${TRUST}" target="_blank" rel="noreferrer">What they can do</a>`,
    ],
    !isCloud(standby)
      ? undefined
      : [
          "Cost",
          html`Its container is there all the time then, and ${on} charges your account for that: <a href="${PRICES}" target="_blank" rel="noreferrer">their prices</a>.`,
        ],
  ];
  return panel(
    "there",
    on,
    rows.filter((row) => row !== undefined),
    whyNot,
  );
}

const herePanel = (name: string, on: string): Html =>
  panel(
    "here",
    name,
    [
      ["The queue", `New pushes are ${name}'s again in under two minutes.`],
      [starts(on), "What runs there goes on to its end. What waits there comes here, with all that it did."],
      [
        `While ${name} is away`,
        `${starts(on)} takes over after ${plural(SILENT_MS / 60_000, "minute")}, and gives everything back.`,
      ],
    ],
    undefined,
  );

/** Whether its standby takes over while this machine is away, to be ticked where it can be changed; nothing without one. */
function takesOver(standby: RouterView["standby"], pauses: boolean, name: string): Html | "" {
  if (standby === null) return "";
  const on = starts(calledThere(standby));
  const { paused } = standby;
  const minutes = plural(SILENT_MS / 60_000, "minute");
  return pauses
    ? html`<label class="turn"><input type="checkbox" data-machines="standby"${paused ? "" : html` checked`}><span>${on} takes over while ${name} is away <span class="quiet">after ${minutes}, and gives everything back</span></span></label>`
    : html`<p>${on} ${paused ? "is paused: it takes over no more" : `takes over while ${name} is away, after ${minutes}, and gives everything back`}.</p>`;
}
