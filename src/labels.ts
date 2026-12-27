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

/** One of the user's machines, as a job's labels are looked for on it: its system, and those it has. */
export interface HasLabels {
  system: string;
  labels: string[];
}

/** Those of a job's labels that a machine doesn't have: it runs the job with none missing, all of them on that one. */
export function lacking(labels: readonly string[] | undefined, has: readonly string[]): string[] {
  return (labels ?? []).filter((label) => !has.includes(label));
}

/** Labels as a message names them: "the label `chrome`", "the labels `chrome`, `gpu`". */
export function labelsNamed(labels: readonly string[]): string {
  return `the label${labels.length === 1 ? "" : "s"} ${labels.map((label) => `\`${label}\``).join(", ")}`;
}

/**
 * Why none of the user's machines runs a job, given what each has of those that could run it but for its labels: those
 * that none of them has, or that no one of them has them all.
 */
export function noneHas(labels: readonly string[], machines: readonly (readonly string[])[]): string {
  const nowhere = labels.filter((label) => !machines.some((has) => has.includes(label)));
  const missing = nowhere.length > 0 ? nowhere : labels;
  const what = `${labelsNamed(missing)}${nowhere.length > 0 ? "" : " together"}`;
  return `no machine of yours that can run it has ${what} (\`towerline machines label\` gives ${missing.length === 1 ? "it" : "them"})`;
}

/** Labels in a sentence: `chrome, cloudflare`, or `no label`. */
export const labelsText = (labels: readonly string[]): string => labels.join(", ") || "no label";
