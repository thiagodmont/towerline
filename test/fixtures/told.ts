import type { Answer, Beat, Starter } from "../../src/starter.ts";
import { starterApi } from "../../src/starterapi.ts";

/** What a starter answers a router, one after the other: the last again and again. */
export class Told {
  readonly beats: Beat[] = [];
  answers: (Partial<Answer> | Error | ((beat: Beat) => Partial<Answer>))[] = [{}];
  parcels: Record<string, string> = {};
  /** What a parcel waits for before it is given. */
  holds: PromiseWithResolvers<void> | undefined;
  /** What is asked for, but the beats. */
  readonly asked: string[] = [];
  readonly server: ReturnType<typeof Bun.serve>;

  constructor(hash: string) {
    const starter = {
      hear: async (beat: Beat) => {
        this.beats.push(beat);
        const next = this.answers.length > 1 ? this.answers.shift() : this.answers[0];
        const answer = typeof next === "function" ? next(beat) : next;
        if (answer instanceof Error) throw answer;
        return { schema: 1, yours: true, round: 0, ...answer } as Answer;
      },
      parcel: async (id: string) => {
        await this.holds?.promise;
        return this.parcels[id];
      },
      log: async (id: string, job: string) => {
        const log = this.parcels[`${id}/${job}`];
        if (log === "broken") throw new Error("no log");
        return log;
      },
    } as unknown as Starter;
    const api = starterApi(starter, hash);
    this.server = Bun.serve({
      ...{ hostname: "127.0.0.1", port: 0, error: () => new Response("no\n", { status: 500 }) },
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        if (pathname !== "/beat") this.asked.push(pathname);
        return api(request);
      },
    });
  }

  get address(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }
}
