// The dashboard's page: it asks the agent for each view as HTML (made and escaped there, src/pages.ts) and puts it
// in place, again every few seconds; a run's log it follows on its own. The key comes once in the address, after
// `#` (or a ticket for it, good once: what `towerline dashboard` opens), and is kept by the browser for this address
// only: it goes in a header, never in an address. It only reads, but for the settings, which it sends when one is saved,
// the machines: it adds one, sends the number typed for one that asks by name, edits, pauses and removes them; their router's
// standby, which it pauses, and sets up, changes and removes, on Cloudflare or on one of them; the clouds' API keys, which it saves, tries and
// removes; and a job that didn't pass, which it asks to run again. The code that adds a machine is only in this page's memory:
// never kept, nor in an address. A key is only in its field, until it is saved: no answer has one.
"use strict";

const KEY = "towerline-key";
const REFRESH_MS = 3000;
/** Each route's page. */
const PAGES = {
  "/": "runs",
  "/queue": "queue",
  "/performance": "performance",
  "/signals": "signals",
  "/router": "router",
  // What the page was called until 0.33.0: an address that is kept leads there still.
  "/machines": "router",
  "/settings": "settings",
};
const LOG_MS = 1000;
/** The most of a log that one answer has (`LOG_CHUNK`). */
const LOG_PART = 256 * 1024;
/**
 * How often the Router page asks while it waits for a machine, or for Cloudflare: the wait by name stays open only while it
 * asks.
 */
const JOIN_MS = 1000;

const view = document.getElementById("view");
const main = document.querySelector("main");
const updated = document.getElementById("updated");
const lost = document.getElementById("lost");
const lostText = document.getElementById("lost-text");
const tip = document.getElementById("tip");
const logPart = document.getElementById("log-part");
const logNote = document.getElementById("log-note");
const log = document.getElementById("log");

let shown = "";
let refresh;
let following;

function ask(path) {
  return fetch(path, { headers: { authorization: `Bearer ${localStorage.getItem(KEY) ?? ""}` }, cache: "no-store" });
}

/** The route after `#`: its path and its query. */
function where() {
  const [path, query = ""] = (location.hash.slice(1) || "/").split("?");
  return { path, query };
}

/** What an element is, whatever its page says around it now: a link's address, a filter's name, a push, a signal's job. */
function sameAs(el) {
  return JSON.stringify([
    el.tagName,
    el.name ?? null,
    el.getAttribute("href"),
    el.dataset.push ??
      el.dataset.machines ??
      el.dataset.on ??
      el.dataset.resume ??
      el.form?.dataset.of ??
      el.form?.dataset.on ??
      null,
    el.parentElement?.dataset.key ?? null,
  ]);
}

/** What has the focus in the view, as a way to find it again once the view is replaced. */
function focused() {
  const at = document.activeElement;
  if (at === null || !view.contains(at)) return () => undefined;
  const key = sameAs(at);
  const same = () => [...view.querySelectorAll(at.tagName)].filter((el) => sameAs(el) === key);
  const nth = same().indexOf(at);
  return () => same()[nth];
}

/** The pushes the reader opened or closed, of the runs `chosenFor` asks for: other runs start as the agent says. */
const chosen = new Map();
let chosenFor = "";

function fold(button, open) {
  button.setAttribute("aria-expanded", String(open));
  document.getElementById(button.getAttribute("aria-controls")).hidden = !open;
}

/** Whether the view is being replaced, now. */
let replacing = false;

/** What a setting's field says now, beside what its page gave it: a form with one that differs is being changed. */
function differs(field) {
  if (field.type === "checkbox" || field.type === "radio") return field.checked !== field.defaultChecked;
  if (field.tagName === "SELECT") return [...field.options].some((one) => one.selected !== one.defaultSelected);
  return field.tagName === "INPUT" && field.value.trim() !== field.defaultValue;
}
const changing = (form) => [...form.elements].some(differs);

/** A setting's Save is there to press once something differs. It keeps the focus when nothing does: never `disabled`. */
function savable(form) {
  form.elements.save.setAttribute("aria-disabled", String(!changing(form)));
}

/** Around the panel of one being changed, its list goes on saying how each is; not once there is one more, or one less. */
function keepRows(part, after) {
  const [rows, news] = [part, after].map((list) => [...list.querySelectorAll("tbody > tr")]);
  const panel = (list) => list.findIndex((row) => row.matches(".ask"));
  if (rows.length !== news.length || panel(rows) !== panel(news)) return;
  for (const [i, row] of rows.entries()) if (i !== panel(rows)) row.replaceWith(news[i]);
}

/**
 * Puts the settings' parts in place, each alone: one being changed, or typed in, stays as it is for a later refresh.
 * Says whether all of them were; nothing when the page isn't the settings, there or here.
 */
function putSettings(body) {
  const next = document.createElement("template");
  // HTML the agent made, as below.
  next.innerHTML = body;
  const parts = [...view.querySelectorAll("[data-part]")];
  if (parts.length === 0 || next.content.querySelector("[data-part]") === null) return undefined;
  // A part that came or went (a machine joined: what it may run is asked no more): the page is put whole.
  const names = (list) => [...list].map((part) => part.dataset.part).join(" ");
  if (names(parts) !== names(next.content.querySelectorAll("[data-part]"))) return undefined;
  const again = focused();
  let all = true;
  for (const part of parts) {
    // A box clicked keeps the focus, but nothing is being typed there: left alone, it would go on showing an old choice.
    const at = document.activeElement;
    const typing = part.contains(at) && /^(INPUT|SELECT)$/.test(at.tagName) && !["checkbox", "radio"].includes(at.type);
    const after = next.content.querySelector(`[data-part="${part.dataset.part}"]`);
    // The same form still, for the same machine: one that asks after another is another's.
    const same =
      after?.tagName === part.tagName && after.dataset.n === part.dataset.n && after.dataset.from === part.dataset.from;
    // The clouds, the machines, the standby or who routes, while something is asked of one: its button says so, and isn't pressed again.
    const asking = part.dataset.saving === "1" && ["clouds", "list", "standby", "who"].includes(part.dataset.part);
    if (!(same && (asking || (part.matches("form") && (changing(part) || typing))))) {
      part.replaceWith(after ?? part);
      continue;
    }
    all = false;
    if (!asking) keepRows(part, after);
  }
  again()?.focus({ preventScroll: true });
  showCode();
  showTried();
  return all;
}

/**
 * Puts a page in the view. A refresh keeps what the reader has there: what is open, the focus, and the filters being
 * typed in, whose form stays while the rest is replaced. Text being selected waits for the next refresh.
 */
function put(body, refreshing) {
  const form = view.querySelector("form[data-route]");
  const live = document.getElementById("live");
  if (refreshing && view.contains(getSelection()?.anchorNode ?? null) && !getSelection().isCollapsed) return false;
  const settings = refreshing ? putSettings(body) : undefined;
  if (settings !== undefined) return settings;
  const open = new Set([...view.querySelectorAll("details[open]")].map((el) => el.dataset.key));
  const again = focused();
  if (refreshing && live !== null && form?.contains(document.activeElement)) {
    const next = document.createElement("template");
    // HTML the agent made, as below.
    next.innerHTML = body;
    live.replaceWith(next.content.getElementById("live") ?? live);
  } else {
    // HTML the agent made, every value in it escaped there; and the page's policy runs no script but this one.
    replacing = true;
    view.innerHTML = body;
    replacing = false;
  }
  showCode();
  showTried();
  showRefused();
  for (const el of view.querySelectorAll("details")) if (open.has(el.dataset.key)) el.open = true;
  for (const el of view.querySelectorAll("button[data-push]")) {
    const choice = chosen.get(el.dataset.push);
    if (choice !== undefined) fold(el, choice);
  }
  again()?.focus({ preventScroll: true });
  return true;
}

/** Shows the route's view: a new route's (`force`), or the same one again. */
async function show(force = false) {
  clearTimeout(refresh);
  // A tab not seen asks nothing: it asks again once it is.
  if (document.visibilityState === "hidden") return;
  const { path, query } = where();
  // A run of this agent's, or one pushed from here that its router has: each has its page and its log at one address.
  const run = /^\/(?:runs|pushed)\/[^/]+$/.exec(path);
  const page = PAGES[path] ?? "runs";
  const api = run === null ? `/api/${page}?${query}` : `/api${path}`;
  for (const link of document.querySelectorAll("header nav a")) {
    // A run is one of the runs.
    const here = link.dataset.page === (run === null ? page : "runs");
    if (here) link.setAttribute("aria-current", run === null ? "page" : "true");
    else link.removeAttribute("aria-current");
  }
  if (run === null && page === "runs" && chosenFor !== query) {
    chosen.clear();
    chosenFor = query;
  }
  // A newer route may be asked meanwhile: then this answer is old, and that one shows.
  const asked = location.hash;
  const before = saves;
  try {
    const res = await ask(api);
    const body = await res.text();
    if (location.hash !== asked) return;
    // A setting was saved meanwhile: this is how they were, and the save asks again.
    if (saves !== before) return;
    answered();
    if (res.status === 401) {
      main.classList.remove("run");
      follow(null);
      say(body);
      return;
    }
    // Put in part, as something is being typed: what is there is neither this answer nor the one before.
    if (body !== shown) shown = put(body, !force) ? body : "";
    // The page that is there may say by itself what was refused on it since: then that is over with the page.
    else showTried();
    if (body === shown) placed = asked;
    // A run's page has its log beside its details.
    main.classList.toggle("run", run !== null);
    const title = view.querySelector("h1");
    document.title = `${title?.dataset.title ?? title?.textContent ?? "Dashboard"} · Towerline`;
    if (force) arrived(asked);
  } catch {
    if (location.hash !== asked) return;
    unanswered();
  }
  follow(run === null ? null : api);
  // What it waits for, or watches being done, is asked for more often.
  const isSoon = page === "router" && (/(^|&)join=/.test(query) || view.querySelector("[data-soon]") !== null);
  refresh = setTimeout(show, isSoon ? JOIN_MS : REFRESH_MS);
}

/** Asks for what was dropped while something was changed: a refresh, or the page that the reader went to meanwhile. */
const showDropped = () => show(location.hash !== placed);

/** Words alone in the view: there is no page to show. */
function say(text) {
  const p = document.createElement("p");
  p.className = "empty";
  p.textContent = text;
  view.replaceChildren(p);
  shown = "";
}

const clock = () => new Date().toLocaleTimeString("en-GB");
let last = "";

/** The agent answered: the header says when. */
function answered() {
  last = clock();
  updated.textContent = `Updated ${last}`;
  lost.hidden = true;
}

/** It didn't: what the page shows is old, and it says since when. Said once, not at every try. */
function unanswered() {
  if (!lost.hidden) return;
  updated.textContent = "";
  lostText.textContent =
    last === ""
      ? "The agent doesn't answer."
      : `The agent stopped answering at ${clock()}. This page shows what it said at ${last}.`;
  lost.hidden = false;
}

/** Where each route was scrolled to: going back finds it there again, a link starts at its page's top. */
const scrolls = new Map();
let linked = false;
let from;
/** The route whose page is in place, whichever way it came there. */
let placed;
history.scrollRestoration = "manual";

/** A route's page is in place, asked for by a link, a filter or the browser's back and forward. */
function arrived(hash) {
  // Where a standby is set up is a page of its own.
  const path = (h) => (/[?&]do=cloudflare(&|$)/.test(h ?? "") ? "cloudflare" : h?.split("?")[0]);
  // The same page with another filter stays where it is, and keeps its focus.
  if (from !== undefined && path(from) !== path(hash)) {
    scrollTo(0, linked ? 0 : (scrolls.get(hash) ?? 0));
    view.querySelector("h1")?.focus({ preventScroll: true });
  }
  // What had the focus is gone, with what was done there: it goes to what is there instead, or to the link that led there.
  else if (from !== hash && document.activeElement === document.body) {
    const to = (route) => [...view.querySelectorAll("a[href]")].find((a) => a.getAttribute("href") === route);
    const next =
      view.querySelector("[data-first]") ??
      to(from) ??
      to(from?.replace(/&do=.*/, "")) ??
      // Its machine was removed.
      (from?.startsWith("#/router?machine=") ? view.querySelector("button[data-machines='add']") : null) ??
      // The pushes were handed over, the standby was paused, or the router is another: what undoes it.
      (from?.startsWith("#/router?do=")
        ? (view.querySelector("button[data-machines='take-back'], button[data-machines='resume-standby']") ??
          view.querySelector(".routers a"))
        : null);
    next?.focus({ preventScroll: true });
  }
  from = hash;
  linked = false;
}

document.addEventListener("click", (event) => {
  if (event.target.closest("a[href^='#']") !== null) linked = true;
});
view.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-push]");
  if (button === null) return;
  const open = button.getAttribute("aria-expanded") !== "true";
  chosen.set(button.dataset.push, open);
  fold(button, open);
});

/** Whether the tip shown is the focus's, and what has the focus when its tip was closed: it stays closed there. */
let tipOfFocus = false;
let closedFor = null;

/** What a job of the queue is, beside it: under the pointer, or with the focus. */
function tell(el, x, y) {
  tip.hidden = el === null;
  if (el === null) return;
  tip.textContent = el.dataset.tip;
  tip.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - tip.offsetWidth - 8))}px`;
  tip.style.top = `${Math.max(8, y - tip.offsetHeight - 12)}px`;
}
document.addEventListener("pointermove", (event) => {
  tipOfFocus = false;
  tell(event.target.closest?.("[data-tip]") ?? null, event.clientX, event.clientY);
});
document.addEventListener("focusin", (event) => {
  // A refresh gives the focus back to what had it: that isn't a new one.
  if (closedFor === sameAs(event.target)) return;
  closedFor = null;
  const el = event.target.closest("[data-tip]");
  if (el === null || !el.matches(":focus-visible")) {
    if (tipOfFocus) tip.hidden = true;
    return;
  }
  tipOfFocus = true;
  const box = el.getBoundingClientRect();
  tell(el, box.left, box.top);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || tip.hidden) return;
  tip.hidden = true;
  closedFor = sameAs(document.activeElement);
});

/** How many times a save started or ended: a page asked for before one is old. */
let saves = 0;

/** The change a setting's form asks for, of what differs in it: the variable a key is in by default isn't kept. */
function changeIn(form) {
  const change = {};
  for (const field of form.elements) {
    if (!differs(field)) continue;
    const value = field.value.trim();
    if (field.name === "slots") change.slots = Number(value);
    else if (field.name === "listen" || field.name === "router") change[field.name] = value === "" ? null : value;
    else {
      change.keys ??= {};
      change.keys[field.name.slice("keys.".length)] = value === "" || value === field.dataset.usual ? null : value;
    }
  }
  return change;
}

/** Words with what they quote in backticks as code. */
function quoted(text) {
  return text.split("`").map((piece, i) => {
    if (i % 2 === 0) return piece;
    const code = document.createElement("code");
    code.textContent = piece;
    return code;
  });
}

/** Says how a save went, under its form. A refused one is marked, with what was asked left there to be changed. */
function saySaved(form, text, refused = false) {
  const said = document.getElementById(`${form.dataset.setting}-said`);
  said.replaceChildren(...quoted(text));
  said.classList.toggle("refused", refused);
  for (const field of form.elements) {
    if (refused && field.type !== "checkbox" && differs(field)) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }
}

/** Saves a setting: the agent answers with the page as it is then, or with why it changed nothing. */
async function save(form) {
  if (!changing(form) || form.dataset.saving === "1") return;
  form.dataset.saving = "1";
  saves++;
  const { hash } = location;
  // What is asked for: a field may be changed again before the answer comes, and that isn't saved.
  const sent = [...form.elements]
    .filter((field) => field.tagName === "INPUT")
    .map((field) => ({ field, value: field.value.trim(), checked: field.checked }));
  let after = "";
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { authorization: `Bearer ${localStorage.getItem(KEY) ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify(changeIn(form)),
      cache: "no-store",
    });
    after = await res.text();
    if (location.hash !== hash) return;
    if (!res.ok) {
      saySaved(form, `Not saved: ${after}.`, true);
      return;
    }
    // What was sent is what there is now: a form with nothing else changed takes the answer's.
    for (const { field, value, checked } of sent) {
      if (field.type === "checkbox") field.defaultChecked = checked;
      else field.defaultValue = value;
    }
    putSettings(after);
    savable(form);
    const slots = Number(sent.find(({ field }) => field.name === "slots")?.value);
    const restart = view.querySelector("[data-part='restart'] .note") !== null;
    saySaved(
      form,
      form.dataset.setting === "slots"
        ? `Saved. The agent has ${slots} slot${slots === 1 ? "" : "s"} now.`
        : `Saved.${restart ? " The agent takes it once restarted: `towerline agent restart`." : ""}`,
    );
    // The parts still being changed, and what this one says, come with the next refresh.
    shown = "";
  } catch {
    if (location.hash === hash) saySaved(form, "The agent didn't answer: it may not be saved.", true);
  } finally {
    saves++;
    delete form.dataset.saving;
    showDropped();
  }
}

/** What the slots asked for would make of this machine, when that isn't what it is: said before it is saved. */
function roleChange(form) {
  const { slots } = form.elements;
  if (slots === undefined || !/^[0-9]+$/.test(slots.value.trim())) return "";
  const [before, after] = [Number(slots.defaultValue) > 0, Number(slots.value) > 0];
  if (before === after) return "";
  return after
    ? "Once saved, this machine runs jobs itself again."
    : "Once saved, this machine runs no jobs itself: they go to their other targets, and one with no other is refused. What runs here goes on to its end.";
}

/** A setting's form as it is being changed: what its last save said is over. */
function edited(form) {
  saySaved(form, roleChange(form));
  savable(form);
}
view.addEventListener("input", (event) => {
  const form = event.target.closest("form[data-setting]");
  if (form !== null) edited(form);
  const cloud = event.target.closest("form[data-cloud]");
  if (cloud !== null) editedCloud(cloud);
  const there = event.target.closest("form[data-cloudflare]");
  if (there !== null) typedThere(there);
  const machine = event.target.closest("form[data-machines='edit']");
  if (machine !== null) {
    const said = document.getElementById("machine-said");
    said.replaceChildren();
    said.classList.remove("refused");
    savable(machine);
  }
});
view.addEventListener("click", (event) => {
  const step = event.target.closest("button[data-step]");
  if (step === null) return;
  const { slots } = step.form.elements;
  const from = /^[0-9]+$/.test(slots.value.trim()) ? Number(slots.value) : Number(slots.defaultValue);
  slots.value = String(Math.max(0, from + Number(step.dataset.step)));
  edited(step.form);
});

/** A filter form goes to its route with the values chosen, as each is: there is no button to press. */
function filter(form) {
  const query = new URLSearchParams();
  for (const [name, value] of new FormData(form)) if (value !== "") query.set(name, String(value));
  const q = query.toString();
  location.hash = `${form.dataset.route}${q === "" ? "" : `?${q}`}`;
}

view.addEventListener("change", (event) => {
  // A field taken away with its page, while it has the focus, says it changed: that asks for nothing.
  if (replacing) return;
  if (event.target.matches("[data-machines='standby']")) pauseStandby(event.target);
  const form = event.target.closest("form[data-route]");
  if (form !== null) filter(form);
  const choice = event.target.closest(".pick")?.closest("form");
  if (choice == null) return;
  // One ticked is one of only these.
  if (event.target.name === "only") choice.elements.may.value = "only";
  if (choice.dataset.machines === "adding") limitAdding(choice);
});
view.addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.matches("form[data-setting]")) save(event.target);
  else if (event.target.matches("form[data-machines='adding']")) limitAdding(event.target);
  else if (event.target.matches("form[data-machines='edit']")) changeMachine(event.target, event.submitter);
  else if (event.target.matches("form[data-machines='number']")) typedNumber(event.target, event.submitter);
  else if (event.target.matches("form[data-machines='lend']")) lend(event.submitter, { lent: true }, "lend-said");
  else if (event.target.matches("form[data-machines='pause-standby']"))
    lend(event.submitter, { paused: true }, "lend-said");
  else if (event.target.matches("form[data-machines='route']")) {
    const there = event.target.dataset.to === "there";
    lend(event.submitter, there ? { lent: true, works: true } : { lent: false }, "route-said");
  } else if (event.target.matches("form[data-cloud]")) changeCloud(event.target, event.submitter);
  else if (event.target.matches(THERE)) changeThere(event.target, event.submitter);
  else filter(event.target);
});
view.addEventListener("keydown", (event) => {
  // In a setting, Enter saves it, as a form's does.
  if (event.key !== "Enter" || event.target.tagName !== "INPUT" || event.target.closest("form[data-route]") === null)
    return;
  event.preventDefault();
  filter(event.target.form);
});

/** The code of the machine being added: only the page that asked has it, for as long as it is open. */
let joinCode;

/** Puts the code in its place on the Router page, when this page has it, and says what the last change left to say. */
function showCode() {
  const said = toSay === undefined ? null : document.getElementById(toSay.at);
  if (said !== null) {
    said.replaceChildren(...quoted(toSay.text));
    toSay = undefined;
  }
  const el = document.getElementById("join-code");
  if (el === null) return;
  const mine = joinCode?.id === el.dataset.id;
  el.querySelector("pre").textContent = mine
    ? `towerline join ${joinCode.code}`
    : "Only the page that added it shows its code: close this, and add the machine again.";
  el.querySelector("[data-copy]").hidden = !mine;
  // Adding it had this machine listen, as the terminal says too.
  const listening = document.getElementById("join-listening");
  if (listening === null || !mine || joinCode.listening === undefined) return;
  listening.textContent = `This machine now listens at ${joinCode.listening.split(",").join(" and ")}, found by itself. Settings turns it off.`;
  listening.hidden = false;
}

/**
 * Asks the agent to change its machines, a cloud or its key: what it answered, or why it changed nothing, said in `said`
 * (with `more` to say of that), or `silent`, when it didn't answer. Aborted by `signal`, the agent hears that nobody waits.
 */
async function change(path, body, said, { more = "", silent = "The agent didn't answer: try again.", signal } = {}) {
  saves++;
  try {
    const res = await fetch(`/api/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${localStorage.getItem(KEY) ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal,
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text);
    said?.replaceChildren(...quoted(`${text.charAt(0).toUpperCase()}${text.slice(1)}.${more}`));
    said?.classList.add("refused");
  } catch {
    said?.replaceChildren(silent);
    said?.classList.add("refused");
  } finally {
    saves++;
  }
  return undefined;
}

/** Adds a machine: its code is kept here, and the page waits for it. */
async function addMachine() {
  const added = await change("machines/add", {}, document.getElementById("machines-said"));
  if (added === undefined) return;
  joinCode = { id: added.id, code: added.code, listening: added.listening };
  location.hash = `/router?join=${added.id}`;
}

/** What a machine may run, as it is chosen in this form: null for every project, else the repositories ticked. */
function chosenIn(form) {
  if (form.elements.may.value === "all") return null;
  return [...form.querySelectorAll("[name='only']:checked")].map((box) => box.value);
}

/** What the last change left to say once the list is there again, and in which element: the jobs that wait for nothing now. */
let toSay;
function sayWaiting(at, waiting) {
  const text = waiting
    .map((job) => `${job.project} › ${job.name} waits, and can run nowhere now: \`towerline cancel ${job.id}\`. `)
    .join("");
  toSay = { at, text };
}

/**
 * Keeps what the machine being added may run, as it is chosen: it may join at any moment. One change at a time, the
 * latest last. What couldn't be kept isn't shown as if it were.
 */
async function limitAdding(form) {
  if (form.dataset.saving === "1") {
    form.dataset.again = "1";
    return;
  }
  form.dataset.saving = "1";
  const said = document.getElementById("may-said");
  const fields = [...form.elements].filter((field) => field.tagName === "INPUT");
  try {
    do {
      delete form.dataset.again;
      said.replaceChildren();
      said.classList.remove("refused");
      const only = chosenIn(form);
      const sent = fields.map((field) => field.checked);
      if ((await change(`machines/joins/${form.dataset.id}/limit`, { only }, said)) === undefined) {
        // As the page gave it, or was last kept.
        if (form.dataset.again === undefined) for (const field of fields) field.checked = field.defaultChecked;
        continue;
      }
      for (const [i, field] of fields.entries()) field.defaultChecked = sent[i];
      if (only?.length === 0) said.replaceChildren("With none ticked, it runs nothing.");
    } while (form.dataset.again !== undefined);
  } finally {
    delete form.dataset.saving;
    show();
  }
}

/** The labels typed in this form, with a space between them, or a comma as the list shows them. */
const typedLabels = (form) => form.elements.labels.value.split(/[\s,]+/).filter((label) => label !== "");

/** Sends the number typed for the machine that asks to join by name, or refuses it. */
async function typedNumber(form, submitter) {
  if (form.dataset.saving === "1") return;
  form.dataset.saving = "1";
  const said = form.querySelector(".said");
  said.replaceChildren();
  said.classList.remove("refused");
  try {
    const number = submitter?.name === "refuse" ? null : form.elements.number.value;
    const answer = await change(`machines/joins/${form.dataset.id}`, { n: Number(form.dataset.n), number }, said);
    if (answer === undefined) return;
    if (answer.right === false) {
      said.replaceChildren(
        ...quoted(
          "That isn't its number. Look again at the new machine. If you typed what it shows, another machine is in between: refuse it.",
        ),
      );
      said.classList.add("refused");
      form.elements.number.select();
      return;
    }
    await show(true);
  } finally {
    delete form.dataset.saving;
    // Or a wait by name would end unseen.
    showDropped();
  }
}

/** What a machine's form says of what differs in it; null for all of its slots, and for every project. */
function machineIn(form) {
  const { name, most, labels } = form.elements;
  const its = { name: form.dataset.name };
  if (differs(name)) its.to = name.value.trim();
  if (differs(most)) its.most = most.value.trim() === "" ? null : Number(most.value);
  if (differs(labels)) its.labels = typedLabels(form);
  const may = [...form.elements].filter((field) => field.name === "may" || field.name === "only");
  if (may.some(differs)) its.only = chosenIn(form);
  return its;
}

/** Sends what a machine's form asks: to save what was changed there, all of it or nothing, to pause it, or to remove it. */
async function changeMachine(form, submitter) {
  const button = submitter ?? form.elements.save;
  if (form.dataset.saving === "1" || (button.name === "save" && !changing(form))) return;
  form.dataset.saving = "1";
  const { hash } = location;
  const { name } = form.dataset;
  const said = document.getElementById("machine-said");
  said.replaceChildren();
  said.classList.remove("refused");
  button.setAttribute("aria-disabled", "true");
  // Read before they are held: a field that is held says nothing.
  const [what, asked] =
    button.name === "save"
      ? ["edit", machineIn(form)]
      : button.name === "remove"
        ? ["remove", { name }]
        : ["pause", { name, paused: true, end: button.name === "end" }];
  tried = undefined;
  hold(form, true);
  let left = false;
  try {
    const done = await change(`machines/${what}`, asked, said);
    if (done === undefined) {
      // What was typed keeps its panel as it is; a question has nothing that does.
      if (what !== "edit") keepTried(said, hash);
      return;
    }
    if (what === "pause") {
      const waits = done.waiting.map((job) => `${job.project} › ${job.name}`).join(", ");
      toSay = { at: "machines-said", text: waits === "" ? "" : `Waits until ${name} is resumed: ${waits}.` };
    } else sayWaiting("machines-said", done.waiting ?? []);
    left = location.hash === hash;
    // Called otherwise now, the link that led here is another.
    if (left && asked.to !== undefined) from = `#/router?machine=${asked.to}`;
    if (left) location.hash = "/router";
  } finally {
    delete form.dataset.saving;
    hold(form, false);
    if (button.name === "save") savable(form);
    else button.setAttribute("aria-disabled", "false");
    // A page that this one goes to is asked for as it does.
    if (!left) showDropped();
  }
}

/** Has a machine that rests be given jobs again, by its row's button. */
async function resume(button) {
  const part = button.closest("[data-part]");
  if (part.dataset.saving === "1" || button.getAttribute("aria-disabled") === "true") return;
  part.dataset.saving = "1";
  const { resume: name } = button.dataset;
  const said = document.getElementById("machines-said");
  said.replaceChildren();
  said.classList.remove("refused");
  button.setAttribute("aria-disabled", "true");
  await change("machines/pause", { name, paused: false }, said);
  delete part.dataset.saving;
  button.setAttribute("aria-disabled", "false");
  await showDropped();
  // The button is gone, and what pauses it again is in its place.
  if (document.activeElement === document.body)
    [...view.querySelectorAll(".machines a.act")]
      .find((link) => link.getAttribute("aria-label") === `Pause ${name}`)
      ?.focus({ preventScroll: true });
}

/** Has this machine's standby take over, or pauses it, as its box was ticked: the page says then how it is. */
async function pauseStandby(box) {
  box.setAttribute("aria-disabled", "true");
  const said = document.getElementById("standby-said");
  said.replaceChildren();
  said.classList.remove("refused");
  if ((await change("machines/standby", { paused: !box.checked }, said)) === undefined) box.checked = !box.checked;
  box.setAttribute("aria-disabled", "false");
  await showDropped();
}

/**
 * Hands the new pushes over to this machine's standby, for good when this one is to go on running jobs (`works`), or takes them
 * back; or pauses that one, or resumes it: the page says then how it is. `at`: where it is said why it couldn't.
 */
async function lend(button, asked, at) {
  const part = button.closest("[data-part]");
  if (part.dataset.saving === "1") return;
  part.dataset.saving = "1";
  const { hash } = location;
  const said = document.getElementById(at);
  tried = undefined;
  said.replaceChildren();
  said.classList.remove("refused");
  button.setAttribute("aria-disabled", "true");
  const done = await change("machines/standby", asked, said);
  delete part.dataset.saving;
  button.setAttribute("aria-disabled", "false");
  if (done === undefined) keepTried(said, hash);
  // What was asked is done, but for a question that waited for the standby to be resumed.
  else if (asked.paused !== false && location.hash === hash && hash.startsWith("#/router?do=")) {
    location.hash = "/router";
    return;
  }
  await showDropped();
  // The button is gone, and what does it again is in its place.
  if (document.activeElement === document.body)
    view
      .querySelector(`a[href='#/router?do=${asked.paused === false ? "pause-standby" : "hand-over"}']`)
      ?.focus({ preventScroll: true });
}

view.addEventListener("click", (event) => {
  if (event.target.closest("[data-machines='add']") !== null) addMachine();
  const back = event.target.closest("[data-machines='take-back']");
  if (back !== null) lend(back, { lent: false }, "lend-said");
  const resumed = event.target.closest("[data-machines='resume-standby']");
  if (resumed !== null) lend(resumed, { paused: false }, "lend-said");
  // The box of the standby, while the agent is asked for what it said the last time.
  if (event.target.matches("[data-machines='standby'][aria-disabled='true']")) event.preventDefault();
  const copy = event.target.closest("[data-copy]");
  if (copy === null || joinCode === undefined) return;
  navigator.clipboard.writeText(`towerline join ${joinCode.code}`).then(
    () => {
      copy.textContent = "Copied";
    },
    () => {
      copy.textContent = "Select it";
    },
  );
});

/**
 * What was said last in a panel with no field that keeps it, at the page's address then: it stays there while the page is
 * refreshed. What came of trying a saved key is of that key alone (`from`), and is over once there is another, or none.
 */
let tried;

/** Keeps what `said` says now, for the page that is put in the place of this one. */
function keepTried(said, hash, from) {
  tried = { at: said.id, hash, from, words: [...said.childNodes], refused: said.classList.contains("refused") };
}

/** Says that again, on the page where it was. */
function showTried() {
  if (tried === undefined) return;
  const said = document.getElementById(tried.at);
  const another = tried.from !== undefined && tried.from !== said?.closest("form").dataset.from;
  // What the page itself says there is so for as long as it says it.
  if (tried.hash !== location.hash || another || said?.dataset.own !== undefined) tried = undefined;
  if (said === null || tried === undefined || said.textContent !== "") return;
  said.replaceChildren(...tried.words);
  said.classList.toggle("refused", tried.refused);
}

/** A cloud's form as it is being changed: what was said of it before is over, and Save is there once something differs. */
function editedCloud(form) {
  const said = document.getElementById("cloud-said");
  tried = undefined;
  said.replaceChildren();
  said.classList.remove("refused");
  for (const field of form.querySelectorAll("[aria-invalid]")) field.removeAttribute("aria-invalid");
  savable(form);
}

/** The keys being tried to be saved, while their page is there: left, no one would hear whether each was, so it isn't. */
const saving = new Set();
window.addEventListener("hashchange", () => {
  for (const trying of saving) trying.abort();
});
/** One more, until it is taken out. */
function tries() {
  const trying = new AbortController();
  saving.add(trying);
  return trying;
}

/** What a cloud's form says of its limit and its size, of what differs in it: null for its plan's. */
function limitsIn({ most, size }) {
  const its = {};
  if (differs(most)) its.most = most.value.trim() === "" ? null : Number(most.value);
  if (size !== undefined && differs(size)) its.size = size.value === "" ? null : size.value;
  return its;
}

/** The field that had the focus as its form was held: one that is disabled loses it. */
let heldField;

/** Keeps a form's fields as they are while the agent is asked: what is changed meanwhile would be lost, unsaid. */
function hold(form, held) {
  if (held) heldField = form.contains(document.activeElement) ? document.activeElement : undefined;
  for (const field of form.elements) {
    // A choice can't be read only.
    if (field.tagName === "SELECT" || field.type === "checkbox" || field.type === "radio") field.disabled = held;
    else if (field.tagName === "INPUT") field.readOnly = held;
  }
  if (!held && document.activeElement === document.body) heldField?.focus({ preventScroll: true });
}

/**
 * Sends what a cloud's form asks: to save what was changed there (a key first, once the cloud takes it), to try the saved
 * key or remove it, or to turn the cloud off.
 */
async function changeCloud(form, submitter) {
  const { key: field } = form.elements;
  const button = submitter ?? form.elements.save;
  if (form.dataset.saving === "1" || (button.name === "save" && !changing(form))) return;
  form.dataset.saving = "1";
  const { hash } = location;
  const { cloud } = form.dataset;
  const said = document.getElementById("cloud-said");
  const words = button.textContent;
  const cancel = form.querySelector(".ask .do a.b");
  let left = false;
  let trying;
  /** Goes to where this ends, unless the reader is elsewhere by now. */
  const go = (to) => {
    left = location.hash === hash;
    if (left) location.hash = to;
  };
  tried = undefined;
  said.replaceChildren();
  said.classList.remove("refused");
  button.setAttribute("aria-disabled", "true");
  hold(form, true);
  try {
    if (button.name === "off" || button.name === "end") {
      const done = await change(`clouds/${cloud}`, { on: false, end: button.name === "end" }, said);
      if (done === undefined) {
        keepTried(said, hash);
        return;
      }
      sayWaiting("clouds-said", done.waiting);
      go("/router");
      return;
    }
    if (button.name === "remove") {
      if ((await change(`keys/${cloud}/remove`, {}, said)) !== undefined) go(`/router?cloud=${cloud}`);
      // It may be used no more all the same, and this form gone with it: why it wasn't deleted is said there still.
      else keepTried(said, hash);
      return;
    }
    if (button.name === "test") {
      button.textContent = "Testing…";
      const answer = await change(`keys/${cloud}/test`, {}, said);
      if (answer !== undefined) {
        const { why } = answer;
        said.replaceChildren(
          ...quoted(
            why === null ? `It works: a job could run there at ${clock()}.` : `It didn't work at ${clock()}: ${why}.`,
          ),
        );
        said.classList.toggle("refused", why !== null);
      }
      keepTried(said, hash, form.dataset.from);
      return;
    }
    // It is saved if it works, unless this page goes: there is nothing here to cancel.
    cancel.hidden = true;
    const key = field?.value.trim() ?? "";
    const limits = limitsIn(form.elements);
    if (key !== "") {
      button.textContent = "Testing…";
      trying = tries();
      const otherwise = {
        signal: trying.signal,
        more: " Nothing was changed.",
        silent: "The agent didn't answer: it may be saved still. Look again in a moment.",
      };
      if ((await change(`keys/${cloud}`, { key }, said, otherwise)) === undefined) {
        if (location.hash === hash) field.setAttribute("aria-invalid", "true");
        else field.value = "";
        return;
      }
      // Nothing of it stays here.
      field.value = "";
    }
    if (Object.keys(limits).length > 0) {
      const more = key === "" ? " Nothing was changed." : " The key was saved, and nothing else.";
      if ((await change(`clouds/${cloud}`, limits, said, { more })) === undefined) {
        // With the key saved, this form is another's by the next refresh.
        if (key !== "") keepTried(said, hash);
        return;
      }
    }
    if (key === "") {
      go("/router");
      return;
    }
    if (location.hash !== hash) return;
    // In place of what was asked, which there is no going back to: the panel, with the key as it is now.
    history.replaceState(null, "", `#/router?cloud=${cloud}`);
    from = undefined;
    await show(true);
    view.querySelector(".its-key")?.focus({ preventScroll: true });
  } finally {
    saving.delete(trying);
    delete form.dataset.saving;
    button.textContent = words;
    if (button.name === "save") savable(form);
    else button.setAttribute("aria-disabled", "false");
    cancel.hidden = false;
    hold(form, false);
    if (!left) showDropped();
  }
}

/** What asks something of the standby: of the one on Cloudflare, or of which one there is. */
const THERE = "form[data-cloudflare], form[data-standby]";

/** A key's form as it is typed in: what was said of it before is over, and Save is there once something is. */
function typedThere(form) {
  const said = form.querySelector(".said");
  said.replaceChildren();
  said.classList.remove("refused");
  form.elements.key.removeAttribute("aria-invalid");
  const save = form.querySelector("[data-types]");
  save.setAttribute("aria-disabled", String(form.elements.key.value.trim() === ""));
}

/**
 * Asks something of the standby on Cloudflare, or of which one there is (`data-standby`, `data-on` a machine, or Cloudflare with
 * none): what, by its button's name; what is stopped or put away is the one that is shown (`data-since`). A key is tried first, for as
 * long as its page is there, and nothing of it stays. What is begun goes on without the page, which says how it goes.
 */
async function changeThere(form, submitter) {
  const button = submitter ?? form.querySelector("button[name]");
  if (form.dataset.saving === "1" || button.getAttribute("aria-disabled") === "true") return;
  form.dataset.saving = "1";
  const { hash } = location;
  const { name, value } = button;
  const said = form.querySelector(".said");
  const field = button.dataset.types === undefined ? undefined : form.elements.key;
  const words = button.textContent;
  const isTrying = field !== undefined || name === "token";
  let left = false;
  tried = undefined;
  said.replaceChildren();
  said.classList.remove("refused");
  // One that is typed and not saved would be left out, unsaid.
  const typed = name === "send" ? [...view.querySelectorAll(".steps [name='key']")] : [];
  const unsaved = typed.find((one) => one.value.trim() !== "");
  if (unsaved !== undefined) {
    delete form.dataset.saving;
    const what = unsaved.labels[0].textContent;
    said.replaceChildren(`The ${what} is typed, and not saved yet: save it first, or empty its field.`);
    said.classList.add("refused");
    unsaved.focus();
    return;
  }
  button.setAttribute("aria-disabled", "true");
  hold(form, true);
  if (isTrying) button.textContent = "Testing…";
  const trying = field === undefined ? undefined : tries();
  try {
    const asked = {
      ...(form.dataset.on === undefined ? {} : { on: form.dataset.on === "" ? null : form.dataset.on }),
      ...(form.dataset.of === undefined ? {} : { cloud: form.dataset.of }),
      ...(form.dataset.since === undefined ? {} : { since: Number(form.dataset.since) }),
      ...(field === undefined ? {} : { key: field.value.trim() }),
      ...(name === "look" && value !== "" ? { account: value } : {}),
      // The one that is shown here: another may have been chosen since, on another page.
      ...(name === "send" ? { account: form.dataset.account } : {}),
      ...(name === "remove" && value === "force" ? { force: true } : {}),
    };
    const otherwise =
      field === undefined
        ? {}
        : { signal: trying.signal, silent: "The agent didn't answer: it may have it still. Look again in a moment." };
    const its = form.dataset.standby === undefined ? "cloudflare" : "standby";
    const done = await change(`${its}/${name}`, asked, said, otherwise);
    if (done === undefined) {
      if (location.hash === hash) field?.setAttribute("aria-invalid", "true");
      else if (field !== undefined) field.value = "";
      // A field that is typed in keeps its form, and what is said there; a button's is another by the next refresh.
      if (field === undefined) keepTried(said, hash);
      return;
    }
    if (field !== undefined) field.value = "";
    left = button.dataset.go !== undefined && location.hash === hash && location.hash !== `#${button.dataset.go}`;
    if (left) location.hash = button.dataset.go;
  } finally {
    saving.delete(trying);
    delete form.dataset.saving;
    button.textContent = words;
    button.setAttribute("aria-disabled", String(field !== undefined && field.value.trim() === ""));
    hold(form, false);
    if (!left) await showDropped();
  }
  // What had the focus is gone, with what was asked: it goes to what is next there.
  if (left || document.activeElement !== document.body) return;
  const next = ["[data-first]", ".steps .step:not([hidden]) input", ".steps [name='send']", "h1"];
  const found = next
    .map((one) => view.querySelector(one))
    .find((one) => one !== null && one.closest("[hidden]") === null);
  found?.focus({ preventScroll: true });
}

/** Turns a cloud on, by its row's button. One that can't run jobs yet opens its panel, which has what it lacks. */
async function turnOn(button) {
  const part = button.closest("[data-part]");
  if (part.dataset.saving === "1" || button.getAttribute("aria-disabled") === "true") return;
  part.dataset.saving = "1";
  const { hash } = location;
  const { on: cloud } = button.dataset;
  const said = document.getElementById("clouds-said");
  const words = button.textContent;
  said.replaceChildren();
  said.classList.remove("refused");
  button.setAttribute("aria-disabled", "true");
  button.textContent = "Turning on…";
  const done = await change(`clouds/${cloud}`, { on: true }, said);
  delete part.dataset.saving;
  button.setAttribute("aria-disabled", "false");
  button.textContent = words;
  // While another cloud is being changed, its panel stays: this one's row says what it lacks.
  const isLeft = location.hash !== hash || (part.matches("form") && part.isConnected && changing(part));
  if (done !== undefined && done.why !== null && !isLeft) {
    location.hash = `/router?cloud=${cloud}`;
    return;
  }
  await showDropped();
  // The button is gone, and what turns it off again is in its place.
  if (document.activeElement === document.body)
    view.querySelector(`a[href="#/router?cloud=${cloud}&do=off"]`)?.focus({ preventScroll: true });
}
view.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-on]");
  if (button !== null) turnOn(button);
  const rests = event.target.closest("button[data-resume]");
  if (rests !== null) resume(rests);
  // No button of the form's own: Enter in one of its fields saves.
  const test = event.target.closest("form[data-cloud] button[name='test']");
  if (test !== null) changeCloud(test.form, test);
});

/** Why a job wasn't run again, by its page: said there until it is asked again. */
const refusedAgain = new Map();

/** Says why this page's job wasn't run again, when it wasn't. */
function showRefused() {
  const said = view.querySelector(".again [role='status']");
  const why = refusedAgain.get(where().path);
  if (said === null || why === undefined) return;
  said.replaceChildren(...quoted(why));
  said.classList.add("refused");
}

/** Has this page's job run again: the agent answers with the page as it is then, or with why it doesn't. */
async function runAgain(button) {
  if (button.getAttribute("aria-disabled") === "true") return;
  const { path } = where();
  const said = view.querySelector(".again [role='status']");
  button.setAttribute("aria-disabled", "true");
  said.classList.remove("refused");
  said.replaceChildren("Starting…");
  refusedAgain.delete(path);
  saves++;
  try {
    const res = await fetch(`/api${path}/again`, {
      method: "POST",
      headers: { authorization: `Bearer ${localStorage.getItem(KEY) ?? ""}` },
      cache: "no-store",
    });
    const text = await res.text();
    if (!res.ok) refusedAgain.set(path, `It doesn't run again: ${text}.`);
    if (where().path !== path) return;
    if (res.ok) {
      put(text, true);
      // The button is gone: what became of it is read from there.
      view.querySelector(".again p[tabindex]")?.focus({ preventScroll: true });
    }
  } catch {
    refusedAgain.set(path, "The agent didn't answer: it may not run again.");
  } finally {
    saves++;
    button.setAttribute("aria-disabled", "false");
    if (where().path === path) showRefused();
    // What was asked for meanwhile was dropped: a refresh, or the page the reader went to.
    show();
  }
}
view.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-again]");
  if (button !== null) runAgain(button);
});

/** Follows a run's log (at its page's address): its end first, then what it adds, until the run ended and all of it is shown. */
function follow(id) {
  if (following?.id === id) return;
  clearTimeout(following?.timer);
  following = undefined;
  log.textContent = "";
  logNote.textContent = "";
  logPart.hidden = id === null;
  if (id === null) return;
  const state = { id, next: null, decoder: new TextDecoder(), timer: undefined, note: "" };
  following = state;
  const step = async () => {
    if (following !== state) return;
    // A tab not seen asks nothing: it looks again later.
    if (document.visibilityState === "hidden") {
      state.timer = setTimeout(step, LOG_MS);
      return;
    }
    try {
      const res = await ask(`${id}/log${state.next === null ? "" : `?from=${state.next}`}`);
      if (following !== state) return;
      if (!res.ok) {
        logNote.textContent = await res.text();
        // No such run, or no log to read: that won't change. Anything else may: ask again, more slowly.
        if (res.status !== 404) state.timer = setTimeout(step, LOG_MS * 5);
        return;
      }
      // Its first answer was its last part: said for as long as the log is shown, an error's message gone.
      if (state.next === null && res.headers.get("x-log-from") !== "0") {
        state.note = "Its last part: towerline logs shows all of it.";
      }
      const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
      const part = new Uint8Array(await res.arrayBuffer());
      log.append(state.decoder.decode(part, { stream: true }));
      if (atEnd) log.scrollTop = log.scrollHeight;
      const before = state.next ?? 0;
      state.next = Number(res.headers.get("x-log-next") ?? before);
      logNote.textContent = log.textContent === "" ? "Nothing in it so far." : state.note;
      if (res.headers.get("x-log-done") === "1") {
        // What the decoder kept of a character the log ended in the middle of.
        log.append(state.decoder.decode());
        return;
      }
      // A whole part, and new: there is more to ask for now. A router's log comes from its start.
      if (part.length >= LOG_PART && state.next > before) {
        state.timer = setTimeout(step, 0);
        return;
      }
    } catch {
      // The agent didn't answer: try again.
    }
    state.timer = setTimeout(step, LOG_MS);
  };
  step();
}

/** The key the address carries, or the one a ticket there gets: kept, and gone from the address. */
async function arrive() {
  const [, key, ticket, at] = /^#(?:key=([0-9a-f]+)|ticket=([0-9a-f]+))(?:&page=([a-z]+))?$/.exec(location.hash) ?? [];
  if (key === undefined && ticket === undefined) return true;
  // At the page that it was opened for, when it says one.
  const page = Object.keys(PAGES).find((path) => PAGES[path] === at) ?? "/";
  history.replaceState(null, "", `/#${page}`);
  if (key !== undefined) {
    localStorage.setItem(KEY, key);
    return true;
  }
  const res = await fetch("/api/key", { headers: { authorization: `Ticket ${ticket}` }, cache: "no-store" });
  const body = await res.text();
  if (!res.ok) {
    say(body);
    return false;
  }
  localStorage.setItem(KEY, body);
  return true;
}

window.addEventListener("hashchange", (event) => {
  scrolls.set(new URL(event.oldURL).hash, scrollY);
  tip.hidden = true;
  show(true);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") show();
});
arrive().then(
  (ok) => {
    if (ok) show(true);
  },
  () => unanswered(),
);
