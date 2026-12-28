import { until } from "../until.ts";

/*
 * A page of a real browser, as a person uses it: Bun's own `WebView`, which drives the Chrome that is installed, so
 * nothing has to be added for it. WebKit, which a Mac has without Chrome, takes no key but in a field.
 */

/** How a person uses the page: with a pointer, or with the keyboard alone. */
export type Hand = "pointer" | "keyboard";

/** A Chrome of its own, with a profile that is gone after it: never the one that its user has open. */
const BACKEND = { type: "chrome", url: false } as const;

/** Starts the browser, or says that the tests didn't run: that is no pass. */
export async function startBrowser(): Promise<void> {
  let view: Bun.WebView | undefined;
  try {
    view = new Bun.WebView({ backend: BACKEND });
    await view.navigate("about:blank");
  } catch (error) {
    throw new Error(
      `the dashboard's tests didn't run: they need Chrome or Chromium (\`BUN_CHROME_PATH\` says where it is): ${(error as Error).message}`,
    );
  } finally {
    view?.close();
  }
}

/** Has a page say what its scripts throw and nobody catches: the browser tells of what they log alone. */
const TELL = `
  addEventListener("error", (event) => console.error(event.message));
  addEventListener("unhandledrejection", (event) => console.error(String(event.reason)));
  // What the page's policy kept from it: a style in an attribute would be gone with no other word.
  addEventListener("securitypolicyviolation", (e) => console.error("not allowed: " + e.violatedDirective + " " + e.blockedURI + " " + e.sample));
`;

const quote = (text: string) => JSON.stringify(text);

export class Page {
  readonly #view: Bun.WebView;
  readonly #hand: Hand;
  /** What its scripts said went wrong, and what they threw. */
  readonly errors: string[] = [];

  constructor(hand: Hand = "pointer") {
    this.#hand = hand;
    this.#view = new Bun.WebView({
      width: 1200,
      height: 900,
      backend: BACKEND,
      console: (type: string, ...words: unknown[]) => {
        if (type === "error") this.errors.push(words.map(String).join(" "));
      },
    });
  }

  /** Opens it at an address: once, as a tab is. */
  async goto(url: string): Promise<void> {
    // The browser takes commands from the first page on.
    await this.#view.navigate("about:blank");
    await this.#view.cdp("Page.addScriptToEvaluateOnNewDocument", { source: TELL });
    await this.#view.navigate(url);
  }
  reload(): Promise<void> {
    return this.#view.reload();
  }
  close(): void {
    this.#view.close();
  }
  js<T>(expression: string): Promise<T> {
    return this.#view.evaluate<T>(expression);
  }

  /** Its address, without the host. */
  address(): Promise<string> {
    return this.js("location.href.slice(location.origin.length)");
  }
  /** Everything the browser keeps for it. */
  kept(): Promise<Record<string, string>> {
    return this.js("({ ...localStorage, ...sessionStorage })");
  }
  /** The words of the first element that `selector` finds, as they are read; "" when there is none. */
  async text(selector: string): Promise<string> {
    return this.js(`(document.querySelector(${quote(selector)})?.innerText ?? "").replace(/\\s+/g, " ").trim()`);
  }
  value(selector: string): Promise<string> {
    return this.js(`document.querySelector(${quote(selector)}).value`);
  }
  shown(selector: string): Promise<boolean> {
    return this.js(`document.querySelector(${quote(selector)})?.checkVisibility() === true`);
  }
  /** The name of the field that has the focus, else its id or its tag. */
  focus(): Promise<string> {
    return this.js("(({ name, id, tagName }) => name || id || tagName)(document.activeElement)");
  }

  /** Waits until the words are there to read. */
  async sees(words: string, selector = "#view"): Promise<void> {
    let last = "";
    await until(async () => {
      last = await this.text(selector);
      return last.includes(words);
    }, `"${words}" in ${selector}`).catch(async (error: Error) => {
      throw new Error(`${error.message}, which says "${last.slice(0, 500)}"`);
    });
  }

  /** Comes back to the tab, which asks the agent again then: a test needn't wait for the next time it does by itself. */
  async look(): Promise<void> {
    await this.js(`void document.dispatchEvent(new Event("visibilitychange"))`);
  }

  /** Goes to a page by its link in the header. */
  async follow(route: string): Promise<void> {
    await this.use(`header nav a[href='#${route}']`);
    await until(`the page ${route}`, async () => (await this.address()) === `/#${route}`);
  }

  /** Presses a button or follows a link. */
  async use(selector: string): Promise<void> {
    if (this.#hand === "pointer") return this.#click(selector);
    await this.#reach(selector);
    await this.press("Enter");
  }

  /** Ticks a box, or chooses one of several. */
  async choose(selector: string): Promise<void> {
    if (this.#hand === "pointer") return this.#click(selector);
    await until(`${selector} to be there`, () => this.shown(selector));
    // The keyboard reaches the one chosen of a group, and goes to the others with the arrows.
    const radio = `document.querySelector(${quote(selector)}).type === "radio"`;
    if (await this.js<boolean>(radio)) {
      const name = await this.js<string>(`document.querySelector(${quote(selector)}).name`);
      await this.#reach(`input[name='${name}']:checked`);
      const chosen = () => this.js<boolean>(`document.querySelector(${quote(selector)}).checked`);
      for (let i = 0; i < 10 && !(await chosen()); i++) await this.press("ArrowDown");
      if (!(await chosen())) throw new Error(`the arrows never choose ${selector}`);
      return;
    }
    await this.#reach(selector);
    await this.press("Space");
  }

  /** Types in a field, over what it has. */
  async fill(selector: string, text: string): Promise<void> {
    if (this.#hand === "pointer") await this.#click(selector);
    else await this.#reach(selector);
    // As a person who selects all of it: with the keys of the system it runs on.
    await this.js(`document.activeElement.select()`);
    await this.#view.type(text);
  }

  press(key: string): Promise<void> {
    return this.#view.press(key);
  }

  /** Scrolls to an element, and clicks it once nothing covers it. */
  async #click(selector: string): Promise<void> {
    await this.#view.scrollTo(selector);
    await this.#view.click(selector);
  }

  /** Goes to an element with Tab alone, from where the focus is: all around the page, once at most. */
  async #reach(selector: string): Promise<void> {
    await until(`${selector} to be there`, () => this.shown(selector));
    const there = () => this.js<boolean>(`document.activeElement?.matches(${quote(selector)}) === true`);
    for (let i = 0; i < 120; i++) {
      if (await there()) return;
      await this.press("Tab");
    }
    throw new Error(`Tab never reaches ${selector}`);
  }
}
