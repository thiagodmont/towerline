// The dashboard's page: it asks the agent for each view as HTML (made and escaped there, src/pages.ts) and puts it
// in place, again every few seconds; a run's log it follows on its own. The key comes once in the address, after
// `#` (or a ticket for it, good once: what `towerline dashboard` opens), and is kept by the browser for this address
// only: it goes in a header, never in an address.
"use strict";

const KEY = "towerline-key";
const REFRESH_MS = 3000;
/** Each route's page. */
const PAGES = { "/": "runs", "/queue": "queue", "/performance": "performance", "/signals": "signals" };
const LOG_MS = 1000;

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
    el.dataset.push ?? null,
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

/**
 * Puts a page in the view. A refresh keeps what the reader has there: what is open, the focus, and the filters being
 * typed in, whose form stays while the rest is replaced. Text being selected waits for the next refresh.
 */
function put(body, refreshing) {
  const form = view.querySelector("form[data-route]");
  const live = document.getElementById("live");
  if (refreshing && view.contains(getSelection()?.anchorNode ?? null) && !getSelection().isCollapsed) return false;
  const open = new Set([...view.querySelectorAll("details[open]")].map((el) => el.dataset.key));
  const again = focused();
  if (refreshing && live !== null && form?.contains(document.activeElement)) {
    const next = document.createElement("template");
    // HTML the agent made, as below.
    next.innerHTML = body;
    live.replaceWith(next.content.getElementById("live") ?? live);
  } else {
    // HTML the agent made, every value in it escaped there; and the page's policy runs no script but this one.
    view.innerHTML = body;
  }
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
  const run = /^\/runs\/([^/]+)$/.exec(path);
  const page = PAGES[path] ?? "runs";
  const api = run === null ? `/api/${page}?${query}` : `/api/runs/${run[1]}`;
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
  try {
    const res = await ask(api);
    const body = await res.text();
    if (location.hash !== asked) return;
    answered();
    if (res.status === 401) {
      main.classList.remove("run");
      follow(null);
      say(body);
      return;
    }
    if (body !== shown && put(body, !force)) shown = body;
    // A run's page has its log beside its details.
    main.classList.toggle("run", run !== null);
    const title = view.querySelector("h1");
    document.title = `${title?.dataset.title ?? title?.textContent ?? "Dashboard"} · Towerline`;
    if (force) arrived(asked);
  } catch {
    if (location.hash !== asked) return;
    unanswered();
  }
  follow(run === null ? null : run[1]);
  refresh = setTimeout(show, REFRESH_MS);
}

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
history.scrollRestoration = "manual";

/** A route's page is in place, asked for by a link, a filter or the browser's back and forward. */
function arrived(hash) {
  const path = (h) => h?.split("?")[0];
  // The same page with another filter stays where it is, and keeps its focus.
  if (from !== undefined && path(from) !== path(hash)) {
    scrollTo(0, linked ? 0 : (scrolls.get(hash) ?? 0));
    view.querySelector("h1")?.focus({ preventScroll: true });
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

/** A filter form goes to its route with the values chosen, as each is: there is no button to press. */
function filter(form) {
  const query = new URLSearchParams();
  for (const [name, value] of new FormData(form)) if (value !== "") query.set(name, String(value));
  const q = query.toString();
  location.hash = `${form.dataset.route}${q === "" ? "" : `?${q}`}`;
}

view.addEventListener("change", (event) => {
  const form = event.target.closest("form[data-route]");
  if (form !== null) filter(form);
});
view.addEventListener("submit", (event) => {
  event.preventDefault();
  filter(event.target);
});
view.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.target.tagName !== "INPUT") return;
  event.preventDefault();
  filter(event.target.form);
});

/** Follows a run's log: its end first, then what it adds, until the run ended and all of it is shown. */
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
      const res = await ask(`/api/runs/${id}/log${state.next === null ? "" : `?from=${state.next}`}`);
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
      log.append(state.decoder.decode(new Uint8Array(await res.arrayBuffer()), { stream: true }));
      if (atEnd) log.scrollTop = log.scrollHeight;
      state.next = Number(res.headers.get("x-log-next") ?? state.next ?? 0);
      logNote.textContent = log.textContent === "" ? "Nothing in it so far." : state.note;
      if (res.headers.get("x-log-done") === "1") {
        // What the decoder kept of a character the log ended in the middle of.
        log.append(state.decoder.decode());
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
  const key = /^#key=([0-9a-f]+)$/.exec(location.hash);
  const ticket = /^#ticket=([0-9a-f]+)$/.exec(location.hash);
  if (key === null && ticket === null) return true;
  history.replaceState(null, "", "/#/");
  if (key !== null) {
    localStorage.setItem(KEY, key[1]);
    return true;
  }
  const res = await fetch("/api/key", { headers: { authorization: `Ticket ${ticket[1]}` }, cache: "no-store" });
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
