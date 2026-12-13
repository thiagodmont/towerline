import { homedir, userInfo } from "node:os";
import { selfCommand } from "./client.ts";

/** What a command needs from the machine it runs on: real by default, made up in tests. */
export interface System {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  home: string;
  uid: number;
  /** How to start this program again (`selfCommand`). */
  self: readonly string[];
  /** Runs a program to its end and says how it went. */
  exec(command: readonly string[]): Promise<{ code: number; out: string; err: string }>;
  /** Resolves when this process is asked to stop (SIGINT, SIGTERM). */
  stopped(): Promise<void>;
}

export function realSystem(): System {
  return {
    env: process.env,
    platform: process.platform,
    home: homedir(),
    uid: userInfo().uid,
    self: selfCommand(),
    async exec(command) {
      const proc = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, out, err };
    },
    stopped: () =>
      new Promise((resolve) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      }),
  };
}
