/** What a release is made of: its targets, the Homebrew formula that installs them, and its notes. */

/** The platforms a release has a binary for, as Bun names them (`bun build --compile --target=bun-<target>`). */
export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;
export type Target = (typeof TARGETS)[number];

const REPO = "thiagodmont/towerline";

/** The archive of one target's binary. */
export function archive(version: string, target: Target): string {
  return `towerline-${version}-${target}.tar.gz`;
}

/** Where a released archive is downloaded from: this repository's Releases. */
export function download(version: string, target: Target): string {
  return `https://github.com/${REPO}/releases/download/v${version}/${archive(version, target)}`;
}

/** `checksums.txt`: each archive's SHA-256, as `shasum -a 256 --check` reads it. */
export function checksums(version: string, sums: Record<Target, string>): string {
  return TARGETS.map((t) => `${sums[t]}  ${archive(version, t)}\n`).join("");
}

/** The Homebrew formula for this version (thiagodmont/homebrew-tap's Formula/towerline.rb). */
export function formula(version: string, sums: Record<Target, string>): string {
  for (const t of TARGETS) {
    if (!/^[0-9a-f]{64}$/.test(sums[t])) throw new Error(`no SHA-256 for ${t}`);
  }
  const at = (t: Target, indent: string) => `${indent}url "${download(version, t)}"\n${indent}sha256 "${sums[t]}"\n`;
  return `# typed: strict
# frozen_string_literal: true

# Made by Towerline's release (scripts/build.ts in ${REPO}). Don't edit: the next release replaces it.
class Towerline < Formula
  desc "One queue for every project's CI jobs"
  homepage "https://github.com/${REPO}"
  version "${version}"
  license "MIT"

  on_macos do
    on_arm do
${at("darwin-arm64", "      ")}    end
    on_intel do
${at("darwin-x64", "      ")}    end
  end

  on_linux do
    on_arm do
${at("linux-arm64", "      ")}    end
    on_intel do
${at("linux-x64", "      ")}    end
  end

  def install
    bin.install "towerline"
    # The menu bar icon's helper (\`towerline menu\`), off the PATH.
    libexec.install "towerline-menubar" if OS.mac?
  end

  def caveats
    <<~EOS
      The agent starts on demand. To keep it running as a launchd service (macOS):
        towerline agent install
      After an upgrade the agent restarts into the new version once nothing runs or waits.
      One from 0.1.0 doesn't: once \`towerline ls\` shows nothing, run \`towerline agent install\`
      again if you installed it with 0.1.0, else \`towerline agent restart\`.
      To see what runs and waits in the menu bar (macOS): towerline menu
    EOS
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/towerline --version").strip
    assert_match "no agent runs", shell_output("TOWERLINE_HOME=#{testpath}/tl #{bin}/towerline ls")
  end
end
`;
}

/** The notes of `version` in CHANGELOG.md: its section, without its heading. Throws when it has none. */
export function notes(changelog: string, version: string): string {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^## ${version.replaceAll(".", "\\.")}(\\s|$)`).test(l));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version} (\`## ${version}\`)`);
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  const body = lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join("\n")
    .trim();
  if (body === "") throw new Error(`CHANGELOG.md's section for ${version} is empty`);
  return `${body}\n\nInstall: \`brew install thiagodmont/tap/towerline\`, or download a binary below (\`checksums.txt\` has their SHA-256s).\n`;
}
