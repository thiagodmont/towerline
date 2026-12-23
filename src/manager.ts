import type { ServiceName } from "./api.ts";

/** What a program said as it ended. */
export interface Said {
  code: number;
  out: string;
  err: string;
}

/**
 * The system's manager of services, which starts the agent with the session and again after a crash: launchd on macOS,
 * systemd on Linux. What it has of the agent is one file.
 */
export interface Manager {
  readonly name: ServiceName;
  /** The program that answers for it, as a message names it. */
  readonly tool: string;
  /** The service's file. */
  readonly path: string;
  /** The file of the agent that logs to `log`, started with `env`. */
  text(program: readonly string[], log: string, env: Readonly<Record<string, string>>): string;
  /** Whether a file is the service of the agent that logs to `log`. */
  serves(text: string, log: string): boolean;
  /** Whether the system slows down the agent of a file, and so the jobs it starts: one from before a Towerline that asks it not to. */
  slowed(text: string): boolean;
  /** Why it can't have a service here, or nothing. */
  missing(): Promise<string | undefined>;
  /** Loads the service from its file, and starts it. */
  load(): Promise<Said>;
  /** Stops the service, and forgets it. It may not be loaded. */
  unload(): Promise<Said>;
  loaded(): Promise<boolean>;
  /** Starts the service it has loaded: nothing when it runs. */
  start(): Promise<Said>;
  /** When the service's agent runs, in words, once all is done for it to run as much as it can. */
  runs(): Promise<string>;
}

export function said(out: Said): string {
  return (out.err || out.out).trim() || `exit code ${out.code}`;
}
