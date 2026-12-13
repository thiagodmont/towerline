import pkg from "../package.json" with { type: "json" };

/** The version this build is, from package.json. */
export const VERSION: string = pkg.version;
