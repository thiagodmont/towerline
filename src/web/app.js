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
const note = document.getElementById("status");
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

/** What has the focus in the view, as a way to find it again once the view is replaced. */
function focused() {
  const at = document.activeElement;
  if (at === null || !view.contains(at)) return () => undefined;
  if (at.name) return () => view.querySelector(`[name="${CSS.escape(at.name)}"]`);
  const same = (root) => [...root.querySelectorAll(at.tagName)].filter((el) => el.outerHTML === at.outerHTML);
  const nth = same(view).indexOf(at);
  return () => same(view)[nth];
}

/** What is open in the view (a signal's runs), by what it says and its place among those that say the same. */
function opened() {
  const told = new Map();
  return [...view.querySelectorAll("details")].map((el) => {
    const text = el.textContent;
    const nth = told.get(text) ?? 0;
    told.set(text, nth + 1);
    return { el, key: `${nth} ${text}` };
  });
}

/**
 * Puts a page in the view. A refresh keeps what the reader has there: what is open, the focus, and the filters being
 * typed in, whose form stays while the rest is replaced. Text being selected waits for the next refresh.
 */
function put(body, refreshing) {
  const form = view.querySelector("form[data-route]");
  const live = document.getElementById("live");
  if (refreshing && view.contains(getSelection()?.anchorNode ?? null) && !getSelection().isCollapsed) return false;
  const open = new Set(
    opened()
      .filter(({ el }) => el.open)
      .map(({ key }) => key),
  );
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
  for (const { el, key } of opened()) if (open.has(key)) el.open = true;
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
  for (const link of document.querySelectorAll("nav a")) {
    const here = run === null && link.dataset.page === page;
    link.classList.toggle("here", here);
    // Said to a screen reader too.
    if (here) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  // A newer route may be asked meanwhile: then this answer is old, and that one shows.
  const asked = location.hash;
  try {
    const res = await ask(api);
    const body = await res.text();
    if (location.hash !== asked) return;
    if (res.status === 401) {
      note.textContent = "";
      view.textContent = body;
      return;
    }
    note.textContent = "";
    if (body !== shown && put(body, !force)) shown = body;
  } catch {
    if (location.hash !== asked) return;
    note.textContent = "the agent doesn't answer: is it running?";
  }
  follow(run === null ? null : run[1]);
  refresh = setTimeout(show, REFRESH_MS);
}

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
      logNote.textContent = state.note;
      const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
      log.append(state.decoder.decode(new Uint8Array(await res.arrayBuffer()), { stream: true }));
      if (atEnd) log.scrollTop = log.scrollHeight;
      state.next = Number(res.headers.get("x-log-next") ?? state.next ?? 0);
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
    view.textContent = body;
    return false;
  }
  localStorage.setItem(KEY, body);
  return true;
}

window.addEventListener("hashchange", () => show(true));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") show();
});
arrive().then(
  (ok) => {
    if (ok) show(true);
  },
  () => {
    note.textContent = "the agent doesn't answer: is it running?";
  },
);
