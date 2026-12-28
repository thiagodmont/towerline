import type { RouterView, StandbyPlace } from "./beats.ts";
import type { CloudflareView } from "./cloudflare/onpage.ts";
import { SET_UP } from "./cloudflarepage.ts";
import { DEFAULT_PORT } from "./config.ts";
import { capital, type Html, html, type Part, quoted, ROUTER, route, systemName } from "./html.ts";
import { type MachinesView, type MachineView, whyNotHost } from "./machines.ts";
import type { ChangeView } from "./standbychanges.ts";
import { VERSION } from "./version.ts";

/*
 * Where a router's standby can be, on the dashboard's Router page (docs/plan/router-page.md › The standby on a machine): on Cloudflare
 * or on another of its machines. What is asked before one is set up on a machine, changed over to or removed, and how that goes.
 * What sets one up on Cloudflare has a page of its own (`cloudflarepage.ts`).
 */

/** What is asked (`?do=`): which machine is to host it, to change over to the one that isn't in use, or to have a machine host it no more. */
export const CHOOSE = "standby-there";
export const CHANGE_OVER = "change-over";
export const REMOVE_THERE = "remove-there";

const CLOUDFLARE = "Cloudflare";
export const placeName = ({ machine }: Pick<StandbyPlace, "machine">): string => machine ?? CLOUDFLARE;
const inUse = (places: readonly StandbyPlace[]) => places.find((its) => its.inUse);
const aside = (places: readonly StandbyPlace[]) => places.find((its) => !its.inUse);

/** The machines that could host it, whatever keeps each from it now. */
const othersOf = ({ machines }: MachinesView) => machines.filter((m) => !m.here && !m.role.router);
/** One that could now, as an example, or else one that could later. */
const example = (view: MachinesView) => othersOf(view).find((m) => whyNotHost(m) === undefined) ?? othersOf(view)[0];

/** A way to what is asked, or none where there is nothing to choose; and what it is. */
export interface PlaceCard {
  name: string;
  /** Its question, when it can be asked. */
  to?: string;
  what: string;
}

/** Whether something is on Cloudflare that no standby is on: setting one up there, or deleting it, was cut short. */
export const isCutThere = ({ places }: RouterView, cloudflare: Pick<CloudflareView, "made"> | undefined): boolean =>
  cloudflare !== undefined && cloudflare.made !== null && places.every(({ machine }) => machine !== null);

/**
 * What could stand by in place of the one in use: the other that is set up, or else what one can be set up on: on Cloudflare where
 * this page can do that. Nothing with nothing to choose.
 */
export function otherPlace(
  view: MachinesView,
  router: RouterView,
  cloudflare: Pick<CloudflareView, "made"> | undefined,
): PlaceCard | undefined {
  const { places, standby } = router;
  const now = inUse(places);
  if (standby === null || now === undefined) return undefined;
  const here = view.machines.find((m) => m.here)?.name ?? "This machine";
  const other = aside(places);
  if (other !== undefined) {
    const name = placeName(other);
    if (!other.isThere) return { name, what: `It is to host a standby too, and isn't there yet${whyText(other)}` };
    // Changing over takes the pushes from the one that has them: that is asked for first, on its own.
    return standby.lent !== null
      ? {
          name,
          what: `It is set up too. It can take the place of ${placeName(now)} once the pushes are ${here}'s again.`,
        }
      : {
          name,
          to: CHANGE_OVER,
          what: `It is set up too, and takes over nothing. It can take the place of ${placeName(now)}.`,
        };
  }
  if (now.machine !== null)
    return cloudflare === undefined
      ? undefined
      : {
          ...{ name: CLOUDFLARE, to: SET_UP },
          what: isCutThere(router, cloudflare)
            ? `Setting one up there was cut short, or deleting it: go on with it, to have it stand by in place of ${now.machine}.`
            : `It never sleeps. It can stand by in place of ${now.machine}, and route.`,
        };
  const one = example(view);
  if (one === undefined) return undefined;
  return {
    ...{ name: "Another machine", to: CHOOSE },
    what: `One of yours that is always on, such as ${one.name}, can stand by in place of ${CLOUDFLARE}, and route.`,
  };
}

const whyText = ({ why }: StandbyPlace) => (why === null ? "." : `: ${why}.`);

/** Whether one of its machines can be asked at all. */
export const canChoose = (view: MachinesView): boolean => example(view) !== undefined;

/** Which machine is to host it: a button for each that can, and why not beside each other one. */
export function choosePanel(view: MachinesView): Html {
  const here = view.machines.find((m) => m.here)?.name ?? "this machine";
  const row = (m: MachineView, i: number) => {
    const why = whyNotHost(m);
    const its = m.system === null ? "" : `${systemName(m.system)} ${m.arch}`;
    return html`<li><b>${m.name}</b> <span class="sub">${its}</span> ${
      why === undefined
        ? html`<form data-standby data-on="${m.name}"><button class="b" name="add" data-go="/router">Set it up on ${m.name}</button><span class="said" id="add-said-${i}" role="status"></span></form>`
        : m.connected && m.version === VERSION
          ? html`<span class="quiet">It may run only some projects, and a standby hears them all. <a href="${route(ROUTER, { machine: m.name })}">Change what ${m.name} may run</a></span>`
          : html`<span class="quiet">${quoted(`${why}.`)}</span>`
    }</li>`;
  };
  return html`<div class="panel changes" aria-labelledby="choose-title"><h2 id="choose-title" data-first tabindex="-1">Which machine is to stand by?</h2>
<p>A second agent there takes your new pushes while ${here} is away, and gives everything back. Choose one that is always on: while it sleeps too, nothing takes over.</p>
<ul class="hosts">${othersOf(view).map(row)}</ul>
<p class="quiet">It uses the sign-ins that machine has, to GitHub and to your clouds: no key goes there, and there is nothing to set up on it. It listens on its networks at port ${DEFAULT_PORT}, for ${here} and those that ask it for jobs.</p>
<p class="quiet">${here} believes how its jobs ended and what they gave: whoever may use that machine can change that. <a href="https://towerline.dev/docs/guides/standby#on-a-machine-of-yours" target="_blank" rel="noreferrer">What they can do</a></p>
<p class="do"><a class="b" href="${route(ROUTER)}">Cancel</a></p></div>`;
}

/** What comes of changing over to the one that isn't in use; nothing with none that can be. */
export function changeOverPanel(view: MachinesView, { places, standby }: RouterView): Html | "" {
  const [now, other] = [inUse(places), aside(places)];
  if (now === undefined || other?.isThere !== true || standby === null) return "";
  const here = view.machines.find((m) => m.here)?.name ?? "this machine";
  const [from, to] = [placeName(now), placeName(other)];
  const whyNot = standby.paused
    ? "It is paused: have it take over again first, with the box below."
    : standby.lent !== null
      ? `Your new pushes are handed over to ${from}: take them back first.`
      : undefined;
  return html`<form class="panel changes" data-standby data-on="${other.machine ?? ""}" aria-labelledby="over-title"><h2 id="over-title" data-first tabindex="-1">Change over to ${to}?</h2>
<dl><dt>${from}</dt><dd>Ends the jobs that it runs, if any, and gives back what it did. It stays set up, and takes over nothing.</dd><dt>${to}</dt><dd>Takes over from then on while ${here} is away.</dd><dt>Keys</dt><dd>Nothing is asked for again, there and back.</dd></dl>
<p class="do"><button class="b solid" name="use" data-go="/router">Change over</button> <a class="b" href="${route(ROUTER)}">Cancel</a></p>
<p class="said${whyNot === undefined ? "" : " refused"}" id="over-said"${whyNot === undefined ? "" : html` data-own`} role="status">${whyNot ?? ""}</p></form>`;
}

/** What comes of having that machine host it no more. */
export const removePanel = (name: string): Html =>
  html`<form class="panel" data-standby data-on="${name}" aria-labelledby="remove-title"><h2 id="remove-title" data-first tabindex="-1">Remove the standby on ${name}?</h2>
<p>What it did is brought here first, once its jobs ended. Then ${name} deletes all that it had there. It stays one of your machines.</p>
<p class="do"><button class="b red" name="remove" data-go="/router">Remove it</button> <a class="b" href="${route(ROUTER)}">Keep it</a></p><p class="said" id="remove-said" role="status"></p></form>`;

/** Its title as it goes on, once it went well, and when it didn't: when it was done but isn't ready, and when it wasn't. */
const titles = (what: ChangeView["what"], on: string): readonly [string, string, string, string] =>
  what === "add"
    ? [`Setting it up on ${on}…`, `It is set up on ${on}`, `It isn't ready on ${on} yet`, `It isn't set up on ${on}`]
    : what === "use"
      ? [
          `Changing over to ${on}…`,
          `${on} stands by now`,
          `${on} stands by now, and isn't ready yet`,
          "Nothing was changed over",
        ]
      : [`Removing it from ${on}…`, `It is removed from ${on}`, "", `It isn't removed from ${on} yet`];

/** What is being changed, or was last, until it is closed: its lines are the command's. */
export function changePanel({ what, on, since, lines, ended }: ChangeView): Html {
  const [goes, well, unready, not] = titles(what, on ?? CLOUDFLARE);
  // As it goes on it can be stopped, and then this is asked.
  const force =
    what === "remove" && ended?.ok === false
      ? html`<button class="b" name="remove" value="force">Remove it anyway</button> `
      : "";
  const title = ended === null ? goes : ended.ok ? well : ended.why === null ? unready : not;
  const why = ended?.why ?? null;
  return html`<form class="panel work" data-standby data-on="${on ?? ""}" data-since="${since}" aria-labelledby="work-title"><h2 id="work-title" data-first tabindex="-1">${title}</h2>
<ul class="lines">${lines.map((line) => html`<li>${quoted(line)}</li>`)}</ul>${
    // A machine's name is as its user wrote it, also at the start.
    why === null ? "" : html`<p class="why bad">${quoted(on !== null && why.startsWith(on) ? why : capital(why))}</p>`
  }${force === "" ? "" : html`<p class="quiet">Removed anyway, what it did last and didn't give back yet is lost.</p>`}
<p class="do">${
    ended === null
      ? html`<button class="b" name="stop" data-soon>Stop</button>`
      : html`${force}<button class="b${ended.ok ? " solid" : ""}" name="seen">Close</button>`
  }</p><p class="said" id="work-said" role="status"></p></form>`;
}

/**
 * What else is set up, beside the one in use, with what can be done of it, or what was left on Cloudflare; and what is wrong with the
 * one in use. `changes`: whether that can be done now. `change`: what is open, which nothing leads to.
 */
export function placeRows(
  router: RouterView,
  changes: boolean,
  cloudflare: Pick<CloudflareView, "made"> | undefined,
  change: string | undefined,
): [string, Part[]][] {
  const { places, standby } = router;
  const [now, other] = [inUse(places), aside(places)];
  const act = (what: string, to: string, name: string) =>
    to === change
      ? ""
      : html` <a class="act" href="${route(ROUTER, { do: to })}" aria-label="${what.replace("…", "")} ${name}">${what}</a>`;
  const its = (place: StandbyPlace): Part => {
    const name = placeName(place);
    const isFree = place.isThere && standby?.lent === null;
    const says = `${place.isThere ? "takes over nothing" : "isn't there yet"}${place.why === null ? "" : `: ${place.why}`}`;
    return html`${name}, which ${quoted(says)}${changes && isFree ? act("Change over…", CHANGE_OVER, `to ${name}`) : ""}${
      changes ? act("Remove…", place.machine === null ? "remove" : REMOVE_THERE, name) : ""
    }`;
  };
  return [
    ["Wrong there", now?.why == null ? [] : [quoted(now.why)]],
    ["Also set up", other === undefined ? [] : [its(other)]],
    [
      "On Cloudflare",
      !isCutThere(router, cloudflare) || now === undefined
        ? []
        : [
            html`something is there still: setting one up, or deleting it, was cut short${changes ? [act("Go on", SET_UP, "with Cloudflare"), act("Remove…", "remove", CLOUDFLARE)] : ""}`,
          ],
    ],
  ];
}

/**
 * What is at the right of its name when it is on a machine, beside handing the pushes over: each but what is open. `logs`: whether
 * this page can show what was said of it.
 */
export const buttonsOf = (change: string | undefined, logs: boolean): Html[] => [
  ...(change === "log" || !logs ? [] : [html`<a class="b" href="${route(ROUTER, { do: "log" })}">Show its log</a>`]),
  ...(change === REMOVE_THERE ? [] : [html`<a class="b" href="${route(ROUTER, { do: REMOVE_THERE })}">Remove…</a>`]),
];

/** The machine that hosts a standby, or is to: none, with none. */
export const standbyHost = (router: RouterView | undefined): string | undefined =>
  router?.places.find(({ machine }) => machine !== null)?.machine ?? undefined;
