/**
 * Lays the app out for Vercel without compiling it. Vercel runs this as its
 * build command and deploys .vercel/output as it finds it
 * (https://vercel.com/docs/build-output-api). See docs/vercel.md.
 *
 * Usage: bun run vercel:output
 */
import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { bunVersion } from "../vercel.json";

const repo = new URL("../", import.meta.url);
const output = new URL(".vercel/output/", repo);
const server = new URL("functions/index.func/", output);

/** What the server imports, serves or reads from disk. */
const SERVER_FILES = ["server.ts", "src", "public", "package.json", "bun.lock"];

for (const old of ["static", "functions"]) {
  await rm(new URL(old, output), { recursive: true, force: true });
}
await mkdir(server, { recursive: true });

await Promise.all([
  ...SERVER_FILES.map((path) =>
    cp(new URL(path, repo), new URL(path, server), { recursive: true })
  ),
  // Vercel loads this file, and it loads the server.
  Bun.write(new URL("index.mjs", server), 'import "./server.ts";\n'),
  Bun.write(
    new URL(".vc-config.json", server),
    JSON.stringify({
      runtime: `bun${bunVersion}`,
      handler: "index.mjs",
      launcherType: "Nodejs",
      architecture: "x86_64",
      maxDuration: 300,
      supportsResponseStreaming: true,
      supportsCancellation: true,
    }),
  ),
  Bun.write(
    new URL("config.json", output),
    JSON.stringify({
      version: 3,
      routes: [{
        src: "/(.*)",
        dest: "/",
        transforms: [{ type: "request.path", op: "set", args: "/$1" }],
      }],
    }),
  ),
]);

// Only what the server needs at run time goes into the function.
const install = Bun.spawn([
  process.execPath,
  "install",
  "--production",
  "--frozen-lockfile",
  "--linker=hoisted",
], { cwd: fileURLToPath(server), stdout: "inherit", stderr: "inherit" });
if (await install.exited !== 0) throw new Error("bun install failed");
await rm(new URL("bun.lock", server));
console.log("Wrote .vercel/output");
