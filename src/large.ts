import type { Git } from "./checkout.ts";
import { type GitHubApi, githubRepo } from "./githubtoken.ts";

/*
 * The large files of a job's commit, which its box gets from the repository's host and not from this machine
 * (docs/plan/boxes.md › Instabox's boxes): a repository with films or pictures took minutes to send, or never arrived.
 */

/**
 * An address of a commit's files as an archive at its repository's host, good for minutes and needing no login, or nothing when
 * there is none: another host, a login that may not read it, a host that doesn't answer.
 */
export type Archives = (repo: string, commit: string) => Promise<string | undefined>;

/** From how many bytes a file is large: without those, almost any repository's history is a few MB. */
export const LARGE = 100 * 1024;

/** From how many bytes of them, all together, they come from the host: less is sent sooner than it is asked for. */
export const WORTH = 20 * 1024 ** 2;

/** The most of them that are left out of a bundle: each is named in git's command, which has an end. */
const MOST_FILES = 10_000;

/** The large files of a job's commit, in the folder of its box: each one's id and path, a line for each. */
export const LARGE_LIST = "large";

/** Where the archive is, in that folder, as curl's settings: in none of its commands, and deleted once it is used. */
export const ARCHIVE_LINK = "archive";

/** Attributes with which an archive has a file otherwise than its commit does, or not at all, and when they do. */
const CHANGES: Readonly<Record<string, (value: string) => boolean>> = {
  "export-ignore": isSet,
  "export-subst": isSet,
  ident: isSet,
  "working-tree-encoding": isSet,
  eol: (value) => value === "crlf",
};

/** Whether a path can be a line that git reads on the box, as it is: with others, the repository is sent whole. */
function isPlain(path: string): boolean {
  return /^[ -~]+$/.test(path) && !path.startsWith('"');
}

function isSet(value: string): boolean {
  return value !== "unspecified" && value !== "unset";
}

/**
 * The list of a commit's large files, or nothing when they are better sent: few, or not in an archive as they are in the
 * commit. `dir`: a repository that has the commit.
 */
export async function largeFiles(git: Git, dir: string, commit: string): Promise<string | undefined> {
  // `-z`: paths as they are, not quoted, and a space at the end of the last one isn't trimmed.
  const tree = await git(["ls-tree", "-r", "-l", "-z", "--full-tree", commit], dir);
  if (tree.code !== 0) return undefined;
  const large: { id: string; path: string }[] = [];
  let bytes = 0;
  for (const entry of tree.out.split("\0")) {
    // `<mode> blob <id> <size>\t<path>`: a submodule has no size.
    const [, id, size, path] = /^\d+ blob ([0-9a-f]+) +(\d+)\t(.+)$/s.exec(entry) ?? [];
    if (id === undefined || path === undefined || Number(size) < LARGE) continue;
    large.push({ id, path });
    bytes += Number(size);
  }
  if (bytes < WORTH || large.length > MOST_FILES || large.some(({ path }) => !isPlain(path))) return undefined;
  const asked = [...new Set(large.flatMap(({ path }) => [path, ...foldersOf(path)]))];
  // An older git doesn't know `--source`: it says so, and the repository is sent whole.
  for (let at = 0; at < asked.length; at += 1000) {
    const paths = asked.slice(at, at + 1000);
    const said = await git(["check-attr", `--source=${commit}`, ...Object.keys(CHANGES), "--", ...paths], dir);
    if (said.code !== 0) return undefined;
    for (const line of said.out.split("\n")) {
      const [, name, value] = /^.*: ([\w-]+): (\S+)$/.exec(line) ?? [];
      if (name !== undefined && value !== undefined && CHANGES[name]?.(value)) return undefined;
    }
  }
  return large.map(({ id, path }) => `${id}\t${path}\n`).join("");
}

/**
 * What leaves the files of such a list out of a bundle: git leaves out what one says it has (`^`), which may be a file. All
 * else is in it, older versions of them too.
 */
export const without = (list: string): string[] => [...new Set(list.match(/^[0-9a-f]+/gm))].map((id) => `^${id}`);

/** The folders a path is in, as an attribute may name them (`films/`). */
function foldersOf(path: string): string[] {
  return path
    .split("/")
    .slice(0, -1)
    .map((_, i, parts) => `${parts.slice(0, i + 1).join("/")}/`);
}

/** An archive's address as curl's settings: curl is told where to find it, and its command doesn't say it. */
export const curlSettings = (address: string) => `url = "${address}"\n`;

/**
 * Archives of GitHub's. A private repository's address has a token of GitHub's own, for that archive alone and for five
 * minutes. What the login of this machine may not read has none.
 */
export function githubArchives(api: GitHubApi): Archives {
  return async (repo, commit) => {
    const [owner, name] = githubRepo(repo)?.split("/") ?? [];
    if (owner === undefined || name === undefined || !/^[0-9a-f]{40}$/.test(commit)) return undefined;
    const query = `{repository(owner:"${owner}",name:"${name}"){object(oid:"${commit}"){... on Commit{tarballUrl}}}}`;
    try {
      const answer = await api.request("POST", "graphql", { query });
      if (answer.status !== 200) return undefined;
      const said = JSON.parse(answer.body)?.data?.repository?.object?.tarballUrl;
      // Nothing but GitHub's own address, in letters that mean nothing to curl's settings.
      return typeof said === "string" && /^https:\/\/codeload\.github\.com\/[\w./?=&%-]+$/.test(said)
        ? said
        : undefined;
    } catch {
      return undefined;
    }
  };
}

/** The script that puts them in the job's repository, in that folder. */
export const LARGE_SCRIPT = "large.sh";

/**
 * Fills `job`, the empty repository of a box that was sent a job's bundle without its large files: these come from the
 * archive, and go into the repository under the ids they have by what is in them, so none but the commit's own counts. It is
 * as complete then as from a whole bundle. Nothing is left of the address before any step runs. A script of its own, in the
 * folder `dir` of its box: it stops at the first thing that fails.
 */
export const largeScript = (dir: string) => `#!/bin/bash
set -euo pipefail
cd ${dir}
trap 'rm -rf ${ARCHIVE_LINK} archive.tar.gz whole paths ids refs' EXIT
git -C job bundle unbundle "$PWD/job.bundle" > refs
before=$(date +%s)
curl -fsSL --retry 3 --config ${ARCHIVE_LINK} -o archive.tar.gz ||
  { echo "towerline: couldn't get its large files from its repository's host"; exit 1; }
rm -f ${ARCHIVE_LINK}
mkdir whole
tar -xzf archive.tar.gz --strip-components=1 -C whole
rm -f archive.tar.gz
cut -f 2- ${LARGE_LIST} > paths
(cd whole && git --git-dir=../job/.git -c core.looseCompression=0 hash-object -w --no-filters --stdin-paths) < paths > ids || true
cut -f 1 ${LARGE_LIST} | cmp -s - ids ||
  { echo "towerline: its repository's host has other large files than its commit"; exit 1; }
# Only now: git makes no branch of a commit it hasn't.
awk 'index($2, "refs/") == 1 { print "create", $2, $1 }' refs | git -C job update-ref --stdin
echo "towerline: got its $(($(wc -l < ids))) large files from its repository's host, in $(($(date +%s) - before)) s"
`;
