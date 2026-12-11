import pkg from "../package.json" with { type: "json" };

/** Set by a build that names its version (`build.ts --version`). */
declare const BUILD_VERSION: string | undefined;

export const VERSION: string = typeof BUILD_VERSION === "string" ? BUILD_VERSION : pkg.version;
