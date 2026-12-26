import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Where a program that comes with this towerline (`self`) is: beside its binary (an archive's), or in its Homebrew keg's
 * `libexec` (the formula's); from the source, where its folder there builds it (`<source>/.build`). Nothing when it isn't
 * there.
 */
export function shippedPath(
  self: readonly string[],
  name: string,
  source: string,
  exists: (path: string) => boolean = existsSync,
  real: (path: string) => string = realpathSync,
): string | undefined {
  const program = self[0] as string;
  const main = self.length > 1 ? self.at(-1) : undefined;
  let places: string[];
  if (main === undefined) {
    let bin: string;
    try {
      // The keg's own folder, not the link's (`opt`, `bin`) that led to it.
      bin = dirname(real(program));
    } catch {
      return undefined;
    }
    places = [join(bin, name), join(bin, "..", "libexec", name)];
  } else places = [join(dirname(main), "..", source, ".build", name)];
  return places.find((place) => exists(place));
}
