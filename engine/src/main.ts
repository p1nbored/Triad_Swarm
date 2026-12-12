import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config";
import { runDaemon, ensureDaemon } from "./daemon";
import { runDoctor } from "./doctor";
import { initSwarm, closeSwarm, boardPost, boardRead, swarmManage, updateOverview } from "./swarm_ops";
import { runSwarmMcpStdio } from "./worker_mcp";

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { values: v } = parseArgs({
    args,
    options: {
      workspace: { type: "string" },
      title: { type: "string" },
      "swarm-id": { type: "string" },
      "swarm-dir": { type: "string" },
      agent: { type: "string" },
      text: { type: "string" },
      channel: { type: "string" },
      wake: { type: "boolean" },
      "since-seq": { type: "string" },
      "unread-only": { type: "boolean" },
      limit: { type: "string" },
      "payload-file": { type: "string" },
      "no-probe": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  function required(key: keyof typeof v) {
    const value = v[key];
    if (typeof value !== "string" || !value) throw new Error("Missing --" + key);
    return value;
  }
  function number(key: "since-seq" | "limit") {
    if (v[key] === undefined) return;
    const n = Number(v[key]);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid --" + key);
    return n;
  }
  function payload() {
    const p = JSON.parse(readFileSync(required("payload-file"), "utf8"));
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("Expected a JSON object");
    return p;
  }
  const cfg = loadConfig();
  if (command === "doctor") {
    const report = await runDoctor(cfg, !v["no-probe"]);
    if (!report.ok) process.exitCode = 1;
    if (v.json) return report;
    console.log(report.checks.map((c) => `[${c.ok ? "ok" : "FAIL"}] ${c.id} ${c.detail}`).join("\n"));
    return;
  }
  if (command === "init")
    return initSwarm({ workspace: required("workspace"), title: v.title, swarmId: v["swarm-id"] });
  const swarmDir = resolve(required("swarm-dir"));
  const ensure = () => ensureDaemon(cfg, swarmDir);
  switch (command) {
    case "daemon":
      return runDaemon(cfg, swarmDir);
    case "ensure-daemon":
      return ensure();
    case "mcp-worker":
      await runSwarmMcpStdio({
        swarmDir,
        agent: required("agent"),
        onWakeNeeded: async () => {
          await ensure();
        },
      });
      return;
    case "close":
      return closeSwarm({ swarmDir });
    case "post": {
      const res = boardPost({ swarmDir, agent: required("agent"), text: required("text"), channel: v.channel });
      if (v.wake && res.woke_members.length) await ensure();
      return res;
    }
    case "read":
      return boardRead({
        swarmDir,
        agent: required("agent"),
        channel: v.channel,
        sinceSeq: number("since-seq"),
        limit: number("limit"),
        unreadOnly: v["unread-only"],
      });
    case "manage": {
      const p = payload();
      const result = swarmManage({ ...p, cfg, swarmDir, caller: required("agent") });
      if (p.action === "model" || p.action === "add") await ensure();
      return result;
    }
    case "overview":
      return updateOverview({ ...payload(), swarmDir });
    default:
      throw new Error("Unknown swarm-engine command: " + command);
  }
}
main()
  .then((out) => {
    if (out !== undefined) console.log(JSON.stringify(out));
  })
  .catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 1;
  });
