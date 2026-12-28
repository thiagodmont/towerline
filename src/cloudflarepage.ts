import type { RouterView } from "./beats.ts";
import type { AccountView, CloudflareView, Doing, WorkView } from "./cloudflare/onpage.ts";
import { KEPT, PRICES, TOKEN_DAYS } from "./cloudflare/setup.ts";
import { ago } from "./history.ts";
import { type Clock, capital, type Html, html, listed, type Part, quoted, ROUTER, route, targetName } from "./html.ts";
import { CLOUD_NAMES, GITHUB } from "./routing.ts";
import { TOKEN_SOON_MS } from "./views.ts";

/*
 * The standby on Cloudflare on the dashboard (docs/plan/cloudflare.md › On the dashboard): the page that sets one up, and on the
 * Router page its keys, what is being done there, and what is asked before it is removed. What is said of a key is its end.
 */

/** Where one is set up. */
export const SET_UP = "cloudflare";

const TOKENS = "https://github.com/settings/personal-access-tokens";
const KEYS_GUIDE = "https://towerline.dev/docs/targets/keys";

/** A key's field: a text whose letters are hidden, as a browser would offer to keep a password's (`docs/plan/router-page.md`). */
const field = (id: string, described: string, isFirst: boolean): Html =>
  html`<input id="${id}" name="key" class="name secret" type="text" placeholder="Paste it here" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="${described}"${isFirst ? html` data-first` : ""}>`;

const endsIn = (ends: string | null): Part =>
  ends === null
    ? ""
    : html`<span class="ends"><span class="sr">ends in </span><span aria-hidden="true">•••• </span>${ends}</span> `;

const works = (words: string): Html => html`<b><span aria-hidden="true">✓ </span>${words}</b>`;

/** A form that has a button and nothing to fill in: what the button asks is its name. */
const ask = (name: string, words: string, how = "act", more: Part = ""): Html =>
  html`<form data-cloudflare><button class="${how}" name="${name}"${more}>${words}</button><span class="said" id="ask-${name}" role="status"></span></form>`;

/** Its title as it goes on, once it went well, and when it didn't. */
const WORDS: Readonly<Record<Doing, readonly [string, string, string]>> = {
  "set-up": ["Setting it up…", "It is ready", "It isn't set up yet"],
  update: ["Bringing it up to date…", "It is up to date", "It isn't up to date yet"],
  replace: ["Putting the $ key there…", "The $ key is there", "The $ key may not be there"],
  "remove-key": ["Deleting the $ key there…", "The $ key is deleted there", "The $ key is there still"],
  remove: ["Removing it…", "It is removed", "It isn't removed yet"],
};

const keyOf = (cloud: string): string => (cloud === GITHUB ? "GitHub token" : `${targetName(cloud)} key`);

/** What is being done there, or was last, until it is closed: its lines are the command's. */
export function workPanel(work: WorkView, isSetUp: boolean): Html {
  const { what, cloud, since, lines, ended } = work;
  const [goes, well, not] = WORDS[what].map((words) =>
    words.replace("$ key", cloud === null ? "key" : keyOf(cloud)),
  ) as [string, string, string];
  const said = html`<ul class="lines">${lines.map((line) => html`<li>${quoted(line)}</li>`)}</ul>`;
  const isDeleting = lines.some((line) => line.startsWith("Deleting"));
  const force =
    what === "remove" && !isDeleting && ended?.ok !== true
      ? html`<button class="b" name="remove" value="force">Delete it anyway</button> `
      : "";
  const [title, buttons] =
    ended === null
      ? [goes, html`${force}<button class="b" name="stop" data-soon>Stop</button>`]
      : [
          ended.ok ? well : not,
          html`${force}<button class="b${ended.ok ? " solid" : ""}" name="seen"${isSetUp && ended.ok ? html` data-go="/router"` : ""}>${
            isSetUp ? (ended.ok ? "To the Router page" : "Back to the keys") : "Close"
          }</button>`,
        ];
  return html`<form class="panel work" data-cloudflare data-since="${since}" aria-labelledby="work-title"><h2 id="work-title" data-first tabindex="-1">${title}</h2>
${said}${ended?.why == null ? "" : html`<p class="why bad">${quoted(capital(ended.why))}</p>`}${
  force === "" ? "" : html`<p class="quiet">Deleted anyway, what it did last and didn't give back yet is lost.</p>`
}
<p class="do">${buttons}</p><p class="said" id="work-said" role="status"></p></form>`;
}

/** The first station: which account it goes to, or what is to be done in a terminal first. */
function accountStep(account: AccountView | null, attributes: Html): Html {
  const again = (words = "Check again", how = "b") => ask("look", words, how);
  const terminal = (why: string, commands: readonly string[]) =>
    html`<p>${why} In a terminal:</p><pre>${commands.join("\n")}</pre>${again()}`;
  const its = (): Part => {
    if (account === null || account.is === "asking")
      return html`<p data-soon>Asking <code>wrangler</code>, Cloudflare's own command line…</p>`;
    if (account.is === "found")
      return html`<p>${works("Signed in.")} It goes to the account ${account.name}.</p>${again("Check again", "act")}`;
    if (account.is === "wrong") return html`<p class="bad">${quoted(`${capital(account.why)}.`)}</p>${again()}`;
    if (account.is === "several")
      return html`<p>Which of your accounts is it to be in?</p><form data-cloudflare class="accounts">${account.accounts.map(
        ({ id, name }) => html`<button class="b" name="look" value="${id}">${name}</button>`,
      )}<span class="said" id="ask-look" role="status"></span></form>`;
    if (account.needs === "login") return terminal("Sign in with Cloudflare's own command line.", ["wrangler login"]);
    return terminal(
      account.needs === "update"
        ? "Cloudflare's own command line is too old here."
        : `Towerline works there through Cloudflare's own command line, which isn't on this machine yet.`,
      [`npm install --global wrangler${account.needs === "update" ? "@latest" : ""}`, "wrangler login"],
    );
  };
  return html`<section data-part="account"${attributes}><h2>Sign in to Cloudflare</h2>${its()}</section>`;
}

/** The second: a GitHub token of its own, tried as it is saved. */
function tokenStep(view: CloudflareView, isTyped: boolean, attributes: Html): Html {
  const { given, there, heard, token } = view;
  const title = html`<h2>A GitHub token of its own</h2>`;
  if (token === null || heard === null)
    return html`<section data-part="token"${attributes}>${title}<p class="quiet">It runs only what is pushed to a repository that the token's user may push to.</p></section>`;
  const its = given[GITHUB];
  if (!isTyped && (its !== undefined || there.includes(GITHUB))) {
    const another = html`<a class="act" href="${route(ROUTER, { do: SET_UP, cloud: GITHUB })}">Replace</a>`;
    if (its === undefined)
      return html`<section data-part="token"${attributes}>${title}<p>${works("It has one already.")} ${another}</p></section>`;
    const lacks = heard.missing.filter(({ repo }) => repo !== undefined);
    return html`<section data-part="token"${attributes}>${title}<p>${endsIn(its.ends)}${works(`Works for ${listed(heard.hears.map(({ project }) => project))}.`)} ${another}</p>${lacks.map(
      ({ project, why }) => html`<p><b class="bad">Not for ${project}:</b> ${quoted(why)}.</p>`,
    )}${
      lacks.length === 0
        ? ""
        : html`<p>Give the token more on <a href="${TOKENS}" target="_blank" rel="noreferrer">GitHub's page</a>, then test it again.</p>${ask("token", "Test it again")}`
    }</section>`;
  }
  const { page, only, elsewhere } = token;
  const rights = [
    "Contents (read)",
    "Commit statuses (read and write)",
    ...(view.starts ? ["Actions (read and write)"] : []),
  ];
  return html`<form data-part="token" data-from="token" data-cloudflare${attributes}>${title}
<p><a href="${page}" target="_blank" rel="noreferrer">Make one on GitHub's page</a>, which has all of it filled in but the repositories. Choose <b>Only select repositories</b>: ${listed(only)}.</p>
<p class="quiet" id="token-what">It has ${listed(rights)}, and lives for ${TOKEN_DAYS} days.${
    elsewhere.length === 0
      ? ""
      : ` A token is for one owner's repositories: the pushes of ${listed(elsewhere)} wait for this machine.`
  }</p>
<label for="token-key">GitHub token</label>
<p class="do key">${field("token-key", "token-what token-said", isTyped)}<button class="b solid" name="token" data-types aria-disabled="true"${isTyped ? html` data-go="/router?do=${SET_UP}"` : ""}>Save</button>${
    isTyped ? html` <a class="b" href="${route(ROUTER, { do: SET_UP })}">Cancel</a>` : ""
  }</p><p class="said" id="token-said" role="status"></p></form>`;
}

/** The key of one cloud: its field, or what there is of it. */
function keyStep(cloud: string, view: CloudflareView, isTyped: boolean, attributes: Html): Html {
  const name = targetName(cloud);
  const its = view.given[cloud];
  const part = `key-${cloud}`;
  // Once the account is found, and as it is looked at again: its field may be being typed in.
  if (view.token === null) return html`<section data-part="${part}" hidden></section>`;
  if (!isTyped && its !== undefined)
    return html`<form data-part="${part}" data-cloudflare data-of="${cloud}"${attributes}><p><b>${name} key</b> ${endsIn(its.ends)}${works("Works.")} <button class="act" name="forget">Remove</button></p><p class="said" id="${part}-said" role="status"></p></form>`;
  if (!isTyped && view.there.includes(cloud))
    return html`<section data-part="${part}"${attributes}><p><b>${name} key</b> ${works("It has one already.")} <a class="act" href="${route(ROUTER, { do: SET_UP, cloud })}">Replace</a></p></section>`;
  return html`<form data-part="${part}" data-from="typed" data-cloudflare data-of="${cloud}"${attributes}><label for="${part}">${name} key</label>
<p class="do key">${field(part, `${part}-said`, isTyped)}<button class="b solid" name="cloud-key" data-types aria-disabled="true"${isTyped ? html` data-go="/router?do=${SET_UP}"` : ""}>Save</button>${
    isTyped ? html` <a class="b" href="${route(ROUTER, { do: SET_UP })}">Cancel</a>` : ""
  }</p><p class="said" id="${part}-said" role="status"></p></form>`;
}

/** The last: what is made, what is paid for and who can get at the keys, before the yes. */
function madeStep(view: CloudflareView, host: string | undefined, attributes: Html): Html {
  const { heard, isReady, account } = view;
  const hears = heard?.hears.map(({ project }) => project) ?? [];
  const lacks: string[] = [
    ...(account?.is === "found" ? [] : ["a sign-in"]),
    ...(GITHUB in view.given || view.there.includes(GITHUB) ? [] : ["a GitHub token"]),
    ...(view.starts || view.clouds.some((cloud) => cloud in view.given || view.there.includes(cloud))
      ? []
      : ["the key of one cloud"]),
  ];
  return html`<section data-part="made"${attributes}><h2>What will be made</h2>
<p>In your Cloudflare account, one small program that is always on (a Worker), and one computer that is there only while this machine is away (its container). It needs their Workers Paid plan. Beyond what that includes, Cloudflare charges for the time that the container is there: <a href="${PRICES}" target="_blank" rel="noreferrer">their prices</a>.</p>
${hears.length === 0 ? "" : html`<p>It hears the pushes of ${listed(hears)}.${heard?.missing.length ? ` Not of ${listed(heard.missing.map(({ project }) => project))}: those wait for this machine.` : ""}</p>`}
${host === undefined ? "" : html`<p>${host} is your standby still, until you change over on the Router page.</p>`}
<p class="quiet">${KEPT}.</p>
<form data-cloudflare${account?.is === "found" ? html` data-account="${account.id}"` : ""}><p class="do"><button class="b solid" name="send"${isReady ? "" : html` aria-disabled="true"`}>Set it up</button> <button class="b" name="close" data-go="/router">Cancel</button></p>${
    lacks.length === 0 ? "" : html`<p class="quiet">It needs ${listed(lacks)} first.</p>`
  }<p class="said" id="made-said" role="status"></p></form></section>`;
}

/** The page that sets a standby up: four stations, or what is being done once it was asked for. */
export function setUpPage(view: CloudflareView, router: RouterView, typed?: string): Html {
  const { account, work, given, there, clouds } = view;
  const isDone = (cloud: string) => cloud in given || there.includes(cloud);
  // One that is there already is changed on the Router page. One on a machine is no such one: both may be set up.
  const isThere = router.places.some(({ machine }) => machine === null) && work === null;
  const host = router.standby?.machine ?? undefined;
  const isHidden = work !== null || isThere;
  const step = (isOver: boolean, more = "") =>
    html` class="step${isOver ? " over" : ""}${more}"${isHidden ? html` hidden` : ""}`;
  const isFound = account?.is === "found";
  return html`<div class="bar top"><h1 tabindex="-1">Set up Cloudflare</h1></div>
<p class="quiet lead">${host === undefined ? "It takes over while this machine is away" : `It can take over while this machine is away in place of ${host}`}, in your own Cloudflare account. This page is only on this machine. A key goes straight to where it is needed: the browser keeps nothing of it.</p>
<div data-part="work">${
    work !== null
      ? workPanel(work, true)
      : isThere
        ? html`<p>This machine has a standby there already. <a href="${route(ROUTER)}">To the Router page</a></p>`
        : ""
  }</div>
<div class="steps">
${accountStep(account, step(isFound))}
${tokenStep(view, typed === GITHUB, step(isFound && isDone(GITHUB)))}
<section data-part="keys"${step(isFound && (clouds.length === 0 ? isDone(GITHUB) : clouds.some(isDone)))}><h2>Keys for your clouds</h2>
<p class="quiet">${
    clouds.length === 0
      ? "GitHub's machines are your only cloud, and the token is their key."
      : html`Of its own, so that you can end them alone. Leave one empty, and its jobs wait for this machine. <a href="${KEYS_GUIDE}" target="_blank" rel="noreferrer">Where do I get these keys?</a>`
  }</p></section>
${clouds.map((cloud) => keyStep(cloud, view, typed === cloud, step(false, " more")))}
${madeStep(view, host, step(false))}
</div>`;
}

/** What the Router page asks of the standby on Cloudflare: whose key (`there`), and what of it (`change`). */
export interface AskedThere {
  there?: string | undefined;
  change?: string | undefined;
}

/** What is asked of the one on Cloudflare, under the standby: nothing at most times. */
export function askedThere(view: CloudflareView, { change }: AskedThere, clock: Clock): Html | "" {
  if (change === "log")
    return html`<div class="panel"><h2 data-first tabindex="-1">What was said of it</h2>${
      view.said.length === 0
        ? html`<p>Nothing, since the agent started.</p>`
        : html`<ul class="lines">${view.said.map(({ at, line }) => html`<li><time>${clock(at, true)}</time> ${quoted(line)}</li>`)}</ul>`
    }<p class="do"><a class="b" href="${route(ROUTER)}">Close</a></p></div>`;
  if (change === "remove" && view.made !== null)
    return html`<form class="panel" data-cloudflare aria-labelledby="remove-title"><h2 id="remove-title" data-first tabindex="-1">Remove Cloudflare?</h2>
<p>What it did is brought here first, once its jobs ended. Then its program, its computer and its keys there are deleted. The keys themselves go on working until you end them at GitHub and at each cloud.</p>
<p class="do"><button class="b red" name="remove" data-go="/router">Remove it</button> <a class="b" href="${route(ROUTER)}">Keep it</a></p><p class="said" id="remove-said" role="status"></p></form>`;
  return "";
}

/** What is at the right of its name, beside handing the pushes over: each but what is open. */
export function buttonsThere({ made, work }: CloudflareView, { change }: AskedThere): Html[] {
  // What goes on is shown in the place of what is asked.
  const open = work?.ended === null ? undefined : change;
  return [
    ...(open === "log" ? [] : [html`<a class="b" href="${route(ROUTER, { do: "log" })}">Show its log</a>`]),
    ...(open === "remove" || made === null
      ? []
      : [html`<a class="b" href="${route(ROUTER, { do: "remove" })}">Remove…</a>`]),
  ];
}

/** That what is there isn't what would be sent now, another Towerline's say, and what sends it. */
export function olderThere({ made, work, starts }: CloudflareView, version: string): Html | "" {
  if (made === null || (made.isThis && (made.starts || !starts)) || work?.ended === null) return "";
  const [why, words] = made.isThis
    ? ["GitHub's machines were turned on after this was sent, so it starts no job there.", "Send it again"]
    : [`What is on Cloudflare is from Towerline ${made.version}, and this is ${version}.`, "Bring it up to date"];
  return html`<form data-cloudflare class="older"><p>${why} <button class="b solid" name="update">${words}</button></p><p class="said" id="older-said" role="status"></p></form>`;
}

/**
 * The keys that it has there, a row each, with the panel of the one being replaced or removed. `isFree`: whether nothing else is
 * being changed, so that they can be.
 */
export function keysThere(
  view: CloudflareView,
  router: RouterView,
  { there, change }: AskedThere,
  { now, clock, isFree }: { now: number; clock: Clock; isFree: boolean },
): Html {
  const { keys, standby, hears, missing } = router;
  // One on a machine has that one's own sign-ins, whatever is set up on Cloudflare too.
  if (standby === null || standby.machine !== null || view.made === null)
    return html`<div data-part="there" hidden></div>`;
  if (keys == null)
    return html`<div data-part="there" class="keys"><p class="quiet">Which keys it has isn't known: a Towerline before 0.33.0 sent them. Once it is brought up to date, they are listed here.</p></div>`;
  const on = [GITHUB, ...view.clouds];
  const all = CLOUD_NAMES.filter((cloud) => on.includes(cloud) || keys.some((key) => key.cloud === cloud));
  const asked = all.find((cloud) => cloud === there && isFree && (change !== "replace" || on.includes(cloud)));
  const kept = (cloud: string) => keys.find((key) => key.cloud === cloud);
  const act = (words: string, cloud: string, what: string) =>
    html`<a class="act" href="${route(ROUTER, { there: cloud, do: what })}" aria-label="${words} the ${keyOf(cloud)} there">${words}</a>`;
  const acts = (cloud: string, isThere: boolean): Part =>
    !isFree
      ? ""
      : !isThere
        ? act("Add", cloud, "replace")
        : html`${on.includes(cloud) ? html`${act("Replace", cloud, "replace")} ` : ""}${cloud === GITHUB ? "" : act("Remove", cloud, "remove")}`;
  const how = (cloud: string): Part => {
    const its = kept(cloud);
    if (its === undefined)
      return html`<span class="quiet">None: a job that runs only there waits for this machine</span>`;
    if (cloud === GITHUB) {
      const { tokenEnds, prepared } = standby;
      if (prepared === null) return "Not tried there yet";
      const lacks = missing.filter(({ repo }) => repo !== undefined).map(({ project }) => project);
      const left = tokenEnds === null ? undefined : tokenEnds - now;
      const ends =
        left === undefined
          ? ""
          : left >= TOKEN_SOON_MS
            ? ` Ends in ${ago(left)}.`
            : html` <b class="bad">${left <= 0 ? "It has ended" : `It ends in ${ago(left)}`}:</b> replace it.`;
      return html`${hears.length === 0 ? "" : `Works for ${listed(hears.map(({ project }) => project))}.`}${
        lacks.length === 0 ? "" : html` <b class="bad">Not for ${listed(lacks)}.</b>`
      }${ends}`;
    }
    if (!on.includes(cloud)) return `${targetName(cloud)} is off here: it is deleted the next time that this is sent`;
    return its.at === null ? "It isn't known here when it was sent" : `Sent ${clock(its.at)}`;
  };
  const row = (cloud: string) => {
    const its = kept(cloud);
    return html`<tr><th scope="row">${cloud === GITHUB ? "GitHub token" : targetName(cloud)}</th><td>${
      its === undefined
        ? html`<span class="none">-</span>`
        : its.ends === null
          ? html`<span class="quiet">not known</span>`
          : endsIn(its.ends)
    }</td><td>${how(cloud)}</td><td class="acts">${cloud === asked ? "" : acts(cloud, its !== undefined)}</td></tr>${cloud === asked ? panel(cloud) : ""}`;
  };
  const keep = html`<a class="b" href="${route(ROUTER)}">${change === "remove" ? "Keep it" : "Cancel"}</a>`;
  const panel = (cloud: string) => {
    const name = keyOf(cloud);
    const its = kept(cloud);
    const which = its?.ends == null ? "" : ` that ends in ${its.ends}`;
    return html`<tr class="ask choose"><td colspan="4">${
      change === "remove"
        ? html`<p data-first tabindex="-1"><b>Delete the ${name}${which} on Cloudflare?</b> A push with a job that runs only on ${targetName(cloud)} waits for this machine from then on. The key itself goes on working until you end it at ${targetName(cloud)}.</p><p class="do"><button class="b red" name="remove-key" data-go="/router">Delete it</button> ${keep}</p>`
        : html`<label for="there-key">${name}</label>
<p class="do key">${field("there-key", "there-what there-said", true)}<button class="b solid" name="replace" data-types data-go="/router" aria-disabled="true">Save</button> ${keep}</p>
<p class="quiet" id="there-what">It is tried first. Then it is sent to Cloudflare, ${its === undefined ? "beside the others" : `in the place of the one${which}`}, which takes a minute. This machine keeps nothing of it but its last 4 characters.</p>`
    }<p class="said" id="there-said" role="status"></p></td></tr>`;
  };
  const table = html`<div class="scroll"><table class="rows"><thead><tr><th scope="col">Its keys</th><th scope="col">Ends in</th><th scope="col">How it is</th><th scope="col"><span class="sr">Change it</span></th></tr></thead><tbody>${all.map(row)}</tbody></table></div>`;
  return asked === undefined
    ? html`<div data-part="there" class="keys">${table}</div>`
    : html`<form data-part="there" class="keys" data-cloudflare data-of="${asked}" data-from="${asked} ${change}">${table}</form>`;
}
