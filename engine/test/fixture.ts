import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { initSwarm, swarmManage } from "../src/swarm_ops";
import { readMembersDoc } from "../src/board_store";

export const bin = resolve(__dirname, "../bin/swarm-engine");
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export function sandbox(t: TestContext, repo = false) {
  const root = mkdtempSync(join(tmpdir(), "swarm-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  if (repo) {
    git(workspace, "init", "-q");
    writeFileSync(join(workspace, "tracked"), "base\n");
    git(workspace, "add", "tracked");
    git(
      workspace,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "initial",
    );
  }
  const { swarm_dir: dir } = initSwarm({ workspace, swarmId: "test" });
  const manage = (input: Omit<Parameters<typeof swarmManage>[0], "swarmDir" | "caller"> & { caller?: string }) =>
    swarmManage({ swarmDir: dir, caller: "coordinator", ...input });
  return { root, workspace, dir, manage, roster: () => readMembersDoc(dir).members };
}
