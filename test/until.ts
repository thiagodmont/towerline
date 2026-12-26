/** How long until a test gives up: what it waits for never comes. Far over what the slowest machine takes: no measure. */
const GIVE_UP_MS = 30_000;

type Ask<T> = () => T | Promise<T>;
type Said<T> = NonNullable<Exclude<T, false>>;

/**
 * Waits until `ask` answers with something (neither `false`, `undefined`, `null` nor nothing), and gives that back. It is
 * how a test waits for what it needs, an event or a state: never for a time by which it should be there, which a busy
 * machine makes wrong. When it never comes, the error says `what`, or `ask` itself.
 */
export async function until<T>(ask: Ask<T>, what?: string): Promise<Said<T>>;
export async function until<T>(what: string, ask: Ask<T>): Promise<Said<T>>;
export async function until<T>(first: string | Ask<T>, second?: string | Ask<T>): Promise<Said<T>> {
  const [ask, what] = (typeof first === "string" ? [second, first] : [first, second ?? String(first)]) as [
    Ask<T>,
    string,
  ];
  // Not by `Date`: a test may move that clock.
  for (const end = performance.now() + GIVE_UP_MS; ; await Bun.sleep(5)) {
    const said = await ask();
    if (said) return said as Said<T>;
    if (performance.now() > end) throw new Error(`never: ${what}`);
  }
}
