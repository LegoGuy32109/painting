/**
 * Formats the changed files, checks, commits, and pushes the current branch.
 *
 * Usage: bun run save "feat: describe the change"
 */

const message = Bun.argv.slice(2).join(" ").trim();
if (!message) {
  throw new Error('usage: bun run save "commit message"');
}

async function run(...command: string[]): Promise<void> {
  const child = Bun.spawn(command, { stdout: "inherit", stderr: "inherit" });
  if (await child.exited !== 0) throw new Error(`${command.join(" ")} failed`);
}

const branch = (await Bun.$`git branch --show-current`.text()).trim();
if (!branch) throw new Error("cannot save from a detached HEAD");
if (branch === "master") console.warn("WARNING: saving directly to master");

await run("git", "add", "-A");
const changed = (await Bun.$`git diff --cached --name-only --diff-filter=d`.text())
  .split("\n").filter((path) => /\.(ts|js|css)$/.test(path));
if (changed.length > 0) await run(process.execPath, "fmt", ...changed);
await run(process.execPath, "run", "check");
await run("git", "add", "-A");

const staged = await Bun.$`git diff --cached --quiet`.nothrow();
if (staged.exitCode === 0) throw new Error("nothing to commit");
if (staged.exitCode !== 1) throw new Error("could not inspect staged changes");

await run("git", "commit", "-m", message);
await run("git", "push", "origin", branch);
