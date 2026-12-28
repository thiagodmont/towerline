import { celestoSignIn, hashOfKey } from "./celesto.ts";
import type { Exec } from "./exec.ts";
import type { ProviderKey } from "./keys.ts";
import type { SignIns } from "./machinehost.ts";
import { CELESTO, KEY_VARS } from "./routing.ts";

/**
 * What this machine signs in with, read now, for the standby that it hosts (docs/plan/machine-host.md): GitHub's token, as its
 * agent's environment or `gh` has it, and each cloud's key. A key that is saved here and can't be read is left out, and `say`
 * says so: that cloud alone is no use to the standby then.
 */
export async function signInsHere({
  env,
  keyOf,
  exec,
  say,
}: {
  env: Readonly<Record<string, string | undefined>>;
  keyOf: (cloud: string) => ProviderKey;
  exec: Exec;
  say: (line: string) => void;
}): Promise<SignIns> {
  const clouds: Record<string, string> = {};
  for (const [cloud, variable] of Object.entries(KEY_VARS)) {
    try {
      const { value } = keyOf(cloud);
      if (value !== undefined) clouds[variable] = value;
    } catch (error) {
      say(`the standby that this machine hosts has no key of ${cloud}: ${(error as Error).message}`);
    }
  }
  const github = env.GH_TOKEN || env.GITHUB_TOKEN || (await ownOfGh(exec));
  // With no key, its command line's sign-in is used there, as here.
  const celesto = celestoSignIn({ variable: "", value: clouds[KEY_VARS[CELESTO] as string] }, env.HOME)()?.value;
  return { github, clouds, ...(celesto === undefined ? {} : { celesto: hashOfKey(celesto) }) };
}

async function ownOfGh(exec: Exec): Promise<string | undefined> {
  const { code, out } = await exec(["gh", "auth", "token"]);
  return code === 0 && out.trim() !== "" ? out.trim() : undefined;
}
