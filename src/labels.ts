/*
 * Labels (docs/plan/labels.md): what only some of the user's machines have (Chrome, a sign-in, a database), by a word that
 * their user gives those machines, and a job asks for.
 */

/** The most labels a machine has, and a job asks for. */
export const MOST_LABELS = 16;

const A_LABEL = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** What a machine says of itself, and a job of the system it needs (`runs-on`): no one's to give. */
const KNOWN: readonly string[] = ["macos", "linux", "windows", "ubuntu", "x64", "arm64"];

/** Labels as they are kept: sorted, each once. */
export const labelList = (labels: readonly string[]): string[] => [...new Set(labels)].sort();

/** What is wrong with a list of labels, or nothing. */
export function labelsProblem(value: unknown): string | undefined {
  if (!Array.isArray(value) || !value.every((label) => typeof label === "string")) {
    return "`labels` is a list of labels (`chrome`)";
  }
  const bad = value.find((label) => !A_LABEL.test(label));
  if (bad !== undefined) {
    return `a label is 1 to 32 lowercase letters, digits, \`.\`, \`_\` and \`-\`, a letter or a digit first: not \`${bad}\``;
  }
  const known = value.find((label) => KNOWN.includes(label));
  if (known !== undefined) {
    return `\`${known}\` isn't a label: Towerline knows each machine's system and processor, and a job says those with \`runs-on\``;
  }
  if (new Set(value).size > MOST_LABELS) return `${MOST_LABELS} labels at most`;
  return undefined;
}

/** Labels in a sentence: `chrome, cloudflare`, or `no label`. */
export const labelsText = (labels: readonly string[]): string => labels.join(", ") || "no label";
