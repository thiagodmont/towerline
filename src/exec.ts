/** Runs a program and says how it ended: its exit code, and what it wrote to stdout. */
export type Exec = (
  command: readonly string[],
  input?: string,
  signal?: AbortSignal,
) => Promise<{ code: number; out: string }>;

/**
 * Where programs such as `gh` are looked for besides `PATH`: an agent that launchd started has a short one, without
 * Homebrew's folders.
 */
const MORE_PATH = ["/opt/homebrew/bin", "/usr/local/bin"];

/** A `PATH` with those folders too, after its own. */
export function morePath(path: string | undefined): string {
  return [...new Set([...(path ?? "").split(":").filter((p) => p !== ""), ...MORE_PATH])].join(":");
}

/** How long a program may take to answer. */
const EXEC_MS = 15_000;

/** How long a program told to stop has before it is made to. */
const STOP_MS = 2000;

/** How long what a program that ended wrote is read: a child it left may hold its output open. */
const READ_MS = 1000;

/**
 * Runs programs with `path` and the usual folders as `PATH`, never asking anything (no terminal), and stops one that
 * takes longer than `timeoutMs`, or once its `signal` says so, with `more` in its environment (or what that gives as each
 * starts) and `input`, when given, on its stdin (a key, never an argument that `ps` shows). A program that isn't there ends with 127, as a shell says. One
 * that writes over `most` bytes is stopped, and throws: what a box says goes through its provider's program, and is kept
 * in memory.
 */
export function execWith(
  path: string | undefined = process.env.PATH,
  timeoutMs = EXEC_MS,
  more: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>) = {},
  most?: number,
): Exec {
  const PATH = morePath(path);
  return async (command, input, signal) => {
    const program = Bun.which(command[0] as string, { PATH });
    if (program === null) return { code: 127, out: "" };
    const its = typeof more === "function" ? more() : more;
    const proc = Bun.spawn([program, ...command.slice(1)], {
      env: { ...process.env, PATH, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", ...its },
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
      ...(most === undefined ? {} : { maxBuffer: most }),
    });
    let killing: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      proc.kill("SIGTERM");
      killing = setTimeout(() => proc.kill("SIGKILL"), STOP_MS);
    };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    // Its end first: a program stopped for its time may leave a child holding its output open, so what it wrote is
    // read for a moment more at most.
    const code = await proc.exited;
    signal?.removeEventListener("abort", stop);
    clearTimeout(killing);
    const out = await Promise.race([new Response(proc.stdout).text(), Bun.sleep(READ_MS).then(() => "")]);
    if (most !== undefined && Buffer.byteLength(out) >= most) {
      throw new Error(`\`${command[0]}\` said more than ${Math.round(most / 1024 ** 2)} MB: it was stopped`);
    }
    return { code, out };
  };
}
