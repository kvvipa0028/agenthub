import { build } from "esbuild";

const esmRequireBanner = `import { createRequire as __agenthubCreateRequire } from "node:module";
const require = __agenthubCreateRequire(import.meta.url);`;

const commonOptions = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  banner: { js: esmRequireBanner },
  external: ["node:sqlite"],
};

await Promise.all([
  build({
    ...commonOptions,
    entryPoints: ["apps/server/src/main.ts"],
    outfile: "dist/server.mjs",
  }),
  build({
    ...commonOptions,
    entryPoints: ["apps/server/src/admin-cli.ts"],
    outfile: "dist/admin-cli.mjs",
  }),
  build({
    ...commonOptions,
    entryPoints: ["apps/cli/src/main.ts"],
    outfile: "dist/cli.mjs",
    banner: {
      js: `#!/usr/bin/env node\n${esmRequireBanner}`,
    },
  }),
]);

console.log("Built dist/server.mjs, dist/admin-cli.mjs, dist/cli.mjs");
