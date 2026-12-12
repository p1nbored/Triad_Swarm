"use strict";

// src/main.ts
var import_node_fs9 = require("node:fs");
var import_node_path9 = require("node:path");
var import_node_util2 = require("node:util");

// src/config.ts
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
var ENGINE_VERSION = "1.0.0";
function check(ok, field) {
  if (!ok) throw new Error(`Invalid models.json field: ${field}`);
}
var string = (v) => typeof v === "string" && !!v.trim();
var strings = (v) => Array.isArray(v) && v.every(string);
var positive = (v) => Number.isSafeInteger(v) && Number(v) > 0;
function loadConfig() {
  const root = (0, import_node_path.resolve)(process.env.SWARM_ENGINE_ROOT || (0, import_node_path.resolve)(__dirname, ".."));
  const cfg = JSON.parse(
    (0, import_node_fs.readFileSync)(process.env.SWARM_MODELS_FILE || (0, import_node_path.resolve)(root, "../models.json"), "utf8")
  );
  check(cfg?.version === 2, "version");
  check(cfg.models && typeof cfg.models === "object" && !Array.isArray(cfg.models), "models");
  check(string(cfg.default_model) && Object.hasOwn(cfg.models, cfg.default_model), "default_model");
  for (const [alias, m] of Object.entries(cfg.models)) {
    check(
      string(alias) && m && ["claude", "codex"].includes(m.runtime) && m.provider === m.runtime && [m.slug, m.display_name, m.board_model].every(string) && typeof m.suggested === "boolean" && (m.reasoning_effort === void 0 || string(m.reasoning_effort)),
      `models.${alias}`
    );
  }
  for (const runtime of ["claude", "codex"]) {
    const r = cfg.runtimes?.[runtime];
    check(
      r && string(r.bin) && [r.base_args, r.readonly_args, r.worker_args, r.forbidden_args].every(strings),
      `runtimes.${runtime}`
    );
    const key = runtime.toUpperCase() + "_BIN";
    r.bin = process.env["SWARM_" + key] || process.env["TRIAD_" + key] || r.bin;
    assertAllowedArgs(cfg, runtime, [...r.base_args, ...r.readonly_args, ...r.worker_args]);
    check(positive(cfg.concurrency?.per_runtime?.[runtime]), `concurrency.per_runtime.${runtime}`);
  }
  check(strings(cfg.runtimes.claude.worker_allowed_tools), "worker_allowed_tools");
  check(strings(cfg.runtimes.codex.config_overrides), "config_overrides");
  check(strings(cfg.auth_isolation?.strip_env), "auth_isolation.strip_env");
  check(positive(cfg.concurrency.max_total), "concurrency.max_total");
  for (const key of ["doctor_probe_ms", "worker_turn_ms", "idle_stall_ms", "daemon_idle_exit_ms"])
    check(positive(cfg.timeouts?.[key]), `timeouts.${key}`);
  check(string(cfg.quota?.pattern), "quota.pattern");
  new RegExp(cfg.quota.pattern, "i");
  check(
    Array.isArray(cfg.quota.backoff_ms) && cfg.quota.backoff_ms.length && cfg.quota.backoff_ms.every(positive),
    "quota.backoff_ms"
  );
  check(Number.isSafeInteger(cfg.quota.max_retries) && cfg.quota.max_retries >= 0, "quota.max_retries");
  check(
    strings(cfg.worktree?.symlink_if_present) && cfg.worktree.symlink_if_present.every((n) => /^[\w.-]+$/.test(n) && ![".", "..", ".git", ".swarm"].includes(n)),
    "worktree.symlink_if_present"
  );
  check(
    string(cfg.worktree.commit_author?.name) && string(cfg.worktree.commit_author?.email),
    "worktree.commit_author"
  );
  return { ...cfg, cliBundle: (0, import_node_path.resolve)(root, "dist/swarm-engine.cjs") };
}
function resolveModel(cfg, query, fallbackAlias) {
  const needle = (query?.trim() || fallbackAlias || cfg.default_model).toLowerCase();
  const entries = Object.entries(cfg.models);
  const match = entries.find(([a]) => a.toLowerCase() === needle) ?? entries.find(([, m]) => [m.board_model, m.slug, m.display_name].some((s) => s.toLowerCase() === needle));
  if (!match) throw new Error(`Unknown model "${needle}"`);
  return { alias: match[0], spec: match[1] };
}
function buildCleanEnv(cfg) {
  const env = { ...process.env };
  for (const key of cfg.auth_isolation.strip_env) delete env[key];
  return env;
}
function assertAllowedArgs(cfg, runtime, args) {
  const forbidden = /* @__PURE__ */ new Set([
    ...cfg.runtimes[runtime].forbidden_args,
    runtime === "claude" ? "--bare" : "--dangerously-bypass-approvals-and-sandbox"
  ]);
  for (const arg of args) if (forbidden.has(arg.split("=")[0])) throw new Error(`Forbidden ${runtime} flag: ${arg}`);
}

// src/daemon.ts
var import_node_child_process3 = require("node:child_process");
var import_node_fs7 = require("node:fs");
var import_node_path7 = require("node:path");

// src/board_store.ts
var import_node_fs3 = require("node:fs");
var import_node_path3 = require("node:path");

// src/channels.ts
var MAIN_CHANNEL = "main";
var ALL_CHANNELS = "*";
var NAME_RUNE = /[\p{L}\p{Nd}_-]/u;
var CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
var RESERVED_CHANNELS = /* @__PURE__ */ new Set(["main", "all", "here"]);
var ALL_CHANNELS_BY_ROLE = /* @__PURE__ */ new Set(["coordinator", "narrator", "monitor"]);
var ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/i;
function prevRune(str2, index) {
  if (index <= 0) return "";
  const chars = [...str2.slice(Math.max(0, index - 2), index)];
  return chars[chars.length - 1] ?? "";
}
function namedToken(lowerText, lowerName) {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf("@"); i >= 0; i = lowerText.indexOf("@", i + 1)) {
    if (i > 0 && NAME_RUNE.test(prevRune(lowerText, i))) continue;
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    const cp = lowerText.codePointAt(j);
    if (cp === void 0 || !NAME_RUNE.test(String.fromCodePoint(cp))) return true;
  }
  return false;
}
function isNamedInText(lowerText, lowerMemberName) {
  if (namedToken(lowerText, lowerMemberName)) return true;
  const shard = lowerMemberName.match(/^(.+)-\d+$/);
  return shard ? namedToken(lowerText, shard[1]) : false;
}
function mentionsOfRoster(text, rosterNames) {
  const lower = String(text || "").toLowerCase();
  return {
    mentions: rosterNames.filter((n) => isNamedInText(lower, n.toLowerCase())),
    all: namedToken(lower, "all")
  };
}
function mentionsMember(text, memberName) {
  const lower = String(text || "").toLowerCase();
  return isNamedInText(lower, memberName.toLowerCase()) || namedToken(lower, "all");
}
function extractChannelMentions(text) {
  const lower = String(text || "").toLowerCase();
  const out = [];
  for (let i = lower.indexOf("@#"); i >= 0; i = lower.indexOf("@#", i + 1)) {
    if (i > 0 && NAME_RUNE.test(prevRune(lower, i))) continue;
    let j = i + 2;
    while (j < lower.length) {
      const cp = lower.codePointAt(j);
      if (cp === void 0) break;
      const r = String.fromCodePoint(cp);
      if (!NAME_RUNE.test(r)) break;
      j += r.length;
    }
    const name = lower.slice(i + 2, j);
    if ((name === MAIN_CHANNEL || CHANNEL_NAME_RE.test(name) && !RESERVED_CHANNELS.has(name)) && !out.includes(name)) {
      out.push(name);
    }
  }
  return out;
}
function validateChannelName(name) {
  const clean = name.trim().replace(/^#/, "").toLowerCase();
  if (!CHANNEL_NAME_RE.test(clean) || RESERVED_CHANNELS.has(clean)) {
    throw new Error(
      `Invalid channel name "${name}": must match /^[a-z][a-z0-9-]{0,23}$/ and cannot be main, all, or here.`
    );
  }
  return clean;
}
function channelOfMessage(msg) {
  return typeof msg.channel === "string" && msg.channel ? msg.channel : MAIN_CHANNEL;
}
function controlOfMessage(msg) {
  return msg.control && typeof msg.control === "object" && !Array.isArray(msg.control) ? msg.control : null;
}
function effectiveChannels(role, storedSet, memberName) {
  if (Array.isArray(storedSet)) return storedSet;
  if (role && ALL_CHANNELS_BY_ROLE.has(role)) return [ALL_CHANNELS];
  if ((!role || role === "worker") && ROLE_WORKER_NAME.test(memberName)) return [ALL_CHANNELS];
  return [];
}
function touchesMember(msg, name) {
  const c = controlOfMessage(msg);
  return Boolean(
    c && (c.op === "subscribe" || c.op === "unsubscribe") && Array.isArray(c.members) && c.members.includes(name)
  );
}
function storedSetFromMap(map, name) {
  if (!map || typeof map !== "object") return null;
  const val = map[name];
  return Array.isArray(val) ? val : null;
}
function channelsAtEachMessage(memberName, currentStored, msgs) {
  let set = Array.isArray(currentStored) ? currentStored : null;
  const first = msgs.find((m) => touchesMember(m, memberName));
  if (first) set = storedSetFromMap(controlOfMessage(first)?.prev, memberName);
  return msgs.map((m) => {
    if (touchesMember(m, memberName)) {
      set = storedSetFromMap(controlOfMessage(m)?.next, memberName);
    }
    return set;
  });
}
function buildChannelRegistry(msgs) {
  const byName = /* @__PURE__ */ new Map();
  for (const m of msgs) {
    const c = controlOfMessage(m);
    if (c && typeof c.channel === "string" && c.channel) {
      if (c.op === "create" && !byName.has(c.channel)) {
        byName.set(c.channel, {
          name: c.channel,
          topic: typeof c.topic === "string" ? c.topic : "",
          created_by: m.agent || "system",
          archived: false
        });
      } else if (c.op === "archive") {
        const existing = byName.get(c.channel) ?? {
          name: c.channel,
          topic: "",
          created_by: m.agent || "system",
          archived: false
        };
        existing.archived = true;
        byName.set(c.channel, existing);
      }
      continue;
    }
    const ch = channelOfMessage(m);
    if (ch !== MAIN_CHANNEL && !byName.has(ch)) {
      byName.set(ch, {
        name: ch,
        topic: "",
        created_by: m.agent || "system",
        archived: false
      });
    }
  }
  return Array.from(byName.values());
}
function activeChannelsAtEachMessage(registry, msgs) {
  const regMap = new Map(registry.map((c) => [c.name, c]));
  if (regMap.size === 0) return msgs.map(() => null);
  const createdSeq = /* @__PURE__ */ new Map();
  const archivedSeq = /* @__PURE__ */ new Map();
  for (const m of msgs) {
    const c = controlOfMessage(m);
    if (c?.op === "create") createdSeq.set(c.channel, m.seq);
    if (c?.op === "archive") archivedSeq.set(c.channel, m.seq);
  }
  return msgs.map((m) => (ch) => {
    const info = regMap.get(ch);
    if (!info) return false;
    const cSeq = createdSeq.get(ch);
    if (cSeq !== void 0 && m.seq < cSeq) return false;
    if (info.archived) {
      const aSeq = archivedSeq.get(ch);
      return aSeq !== void 0 && m.seq < aSeq;
    }
    return true;
  });
}
function mentionsMemberInContext(text, memberName, effSet, isActiveChannel) {
  if (mentionsMember(text, memberName)) return true;
  if (!isActiveChannel) return false;
  const seesAll = effSet.includes(ALL_CHANNELS);
  return extractChannelMentions(text).some(
    (ch) => ch !== MAIN_CHANNEL && (seesAll || effSet.includes(ch)) && isActiveChannel(ch)
  );
}
function memberSeesMessage(memberName, effSet, msg, isActiveChannel) {
  const ch = channelOfMessage(msg);
  if (ch === MAIN_CHANNEL || msg.agent === memberName) return true;
  if (effSet.includes(ALL_CHANNELS) || effSet.includes(ch)) return true;
  return mentionsMemberInContext(msg.text, memberName, effSet, isActiveChannel);
}
function countsAsUnread(msg) {
  return !controlOfMessage(msg) && msg.kind !== "control";
}
function computeMemberBoardView(memberName, member, msgs, registry = buildChannelRegistry(msgs)) {
  const sets = channelsAtEachMessage(memberName, member.channels, msgs);
  const active2 = activeChannelsAtEachMessage(registry, msgs);
  const lastRead = member.last_read_seq ?? 0;
  const visible = [];
  const unread = [];
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i];
    const eff = effectiveChannels(member.role, sets[i], memberName);
    if (!memberSeesMessage(memberName, eff, m, active2[i])) continue;
    visible.push(m);
    if (m.seq > lastRead && countsAsUnread(m) && m.agent !== memberName) {
      unread.push(m);
    }
  }
  return { visible, unread, unreadCount: unread.length, registry };
}
function messageWakesMember(memberName, member, msg, registry) {
  if (member.status === "killed") return false;
  if (msg.agent === memberName) return false;
  if (!countsAsUnread(msg) || msg.kind === "system") return false;
  const eff = effectiveChannels(member.role, member.channels, memberName);
  const isActive = (ch) => {
    const found = registry.find((r) => r.name === ch);
    return Boolean(found && !found.archived);
  };
  if (member.wake_mode === "anything") {
    return memberSeesMessage(memberName, eff, msg, isActive);
  }
  return mentionsMemberInContext(msg.text, memberName, eff, isActive);
}

// src/fsx.ts
var import_node_fs2 = require("node:fs");
var import_node_path2 = require("node:path");
var tmpCounter = 0;
function ensureDir(dir) {
  (0, import_node_fs2.mkdirSync)(dir, { recursive: true });
  return dir;
}
function atomicWriteFile(target, data) {
  ensureDir((0, import_node_path2.dirname)(target));
  tmpCounter += 1;
  const tmp = (0, import_node_path2.join)((0, import_node_path2.dirname)(target), `${(0, import_node_path2.basename)(target)}.tmp.${process.pid}.${tmpCounter}`);
  try {
    (0, import_node_fs2.writeFileSync)(tmp, data, "utf8");
    (0, import_node_fs2.renameSync)(tmp, target);
  } catch (err) {
    (0, import_node_fs2.rmSync)(tmp, { force: true });
    throw err;
  }
}
function atomicWriteJson(target, value) {
  atomicWriteFile(target, JSON.stringify(value, null, 2) + "\n");
}
function readJson(file) {
  try {
    return JSON.parse((0, import_node_fs2.readFileSync)(file, "utf8"));
  } catch {
    return null;
  }
}
function readText(file) {
  try {
    return (0, import_node_fs2.readFileSync)(file, "utf8");
  } catch {
    return null;
  }
}
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
function sleep(ms) {
  return new Promise((resolve4) => setTimeout(resolve4, ms));
}
var sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}
function withFileLock(lockDir, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 3e4;
  const staleMs = opts.staleMs ?? 1e4;
  const deadline = Date.now() + timeoutMs;
  const owner = (0, import_node_path2.join)(lockDir, process.pid + "-" + ++tmpCounter);
  ensureDir((0, import_node_path2.dirname)(lockDir));
  for (; ; ) {
    try {
      (0, import_node_fs2.mkdirSync)(lockDir);
      (0, import_node_fs2.writeFileSync)(owner, "");
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const [holder] = (0, import_node_fs2.readdirSync)(lockDir);
        if (holder && !isPidAlive(Number(holder.split("-")[0]))) {
          (0, import_node_fs2.unlinkSync)((0, import_node_path2.join)(lockDir, holder));
          (0, import_node_fs2.rmdirSync)(lockDir);
          continue;
        }
        if (!holder && Date.now() - (0, import_node_fs2.statSync)(lockDir).mtimeMs > staleMs) {
          (0, import_node_fs2.rmdirSync)(lockDir);
          continue;
        }
      } catch (race) {
        if (!["ENOENT", "ENOTEMPTY"].includes(race.code ?? "")) throw race;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockDir}`);
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    (0, import_node_fs2.unlinkSync)(owner);
    (0, import_node_fs2.rmdirSync)(lockDir);
  }
}
function truncate(text, max, marker = "\u2026") {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - marker.length)) + marker;
}
function tail(text, max) {
  if (text.length <= max) return text;
  return "\u2026" + text.slice(text.length - max + 1);
}
function firstLine(text) {
  const line = text.split("\n").find((l) => l.trim());
  return (line ?? "").trim();
}
function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
function killProcessTree(pid, signal = "SIGKILL") {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
    try {
      process.kill(pid, signal);
    } catch (single) {
      if (single.code !== "ESRCH") throw single;
    }
  }
}

// src/board_store.ts
var TAIL_WINDOW = 64 * 1024;
var MENTION_RE = /(?:^|[^\p{L}\p{Nd}_@-])@([A-Za-z0-9][A-Za-z0-9_-]*)/gu;
var REF_RE = /(?:^|[^\w&])#(\d{1,7})\b/g;
function extractMentions(text) {
  return Array.from(new Set(Array.from(text.matchAll(MENTION_RE), (m) => m[1])));
}
function extractRefs(text) {
  return Array.from(new Set(Array.from(text.matchAll(REF_RE), (m) => Number(m[1]))));
}
function parseBoardLine(line) {
  try {
    const m = JSON.parse(line);
    return m && Number.isSafeInteger(m.seq) && m.seq > 0 && typeof m.text === "string" ? m : null;
  } catch {
    return null;
  }
}
var BoardStore = class {
  file;
  lockDir;
  constructor(runDir) {
    ensureDir(runDir);
    this.file = (0, import_node_path3.join)(runDir, "board.jsonl");
    this.lockDir = (0, import_node_path3.join)(runDir, "board.jsonl.lock");
  }
  /** Allocate sequence numbers under the same lock as the append. */
  append(input) {
    return withFileLock(this.lockDir, () => {
      const { lastSeq, endsWithNewline } = this.tailInfo();
      const text = input.text;
      const rosterParsed = input.rosterNames ? mentionsOfRoster(text, input.rosterNames) : null;
      const rawMentions = extractMentions(text).filter((m) => m.toLowerCase() !== "all");
      const allFlag = rosterParsed ? rosterParsed.all : /(?:^|[^\w@/])@all\b/i.test(text);
      const chMentions = extractChannelMentions(text);
      const mergedMentions = Array.from(
        /* @__PURE__ */ new Set([...input.mentions ?? [], ...rosterParsed ? rosterParsed.mentions : [], ...rawMentions])
      );
      const message = {
        seq: lastSeq + 1,
        ts: nowIso(),
        agent: input.agent,
        role: input.role,
        model: input.model,
        text,
        mentions: mergedMentions,
        ...chMentions.length > 0 ? { channel_mentions: chMentions } : {},
        ...allFlag ? { all: true } : {},
        refs: Array.from(/* @__PURE__ */ new Set([...input.refs ?? [], ...extractRefs(text)])),
        channel: input.channel ?? "main",
        kind: input.kind ?? (input.control ? "control" : "post"),
        ...input.control ? { control: input.control } : {}
      };
      (0, import_node_fs3.appendFileSync)(this.file, `${endsWithNewline ? "" : "\n"}${JSON.stringify(message)}
`, "utf8");
      return message;
    });
  }
  tailInfo() {
    if (!(0, import_node_fs3.existsSync)(this.file)) return { lastSeq: 0, endsWithNewline: true };
    const size = (0, import_node_fs3.statSync)(this.file).size;
    if (size === 0) return { lastSeq: 0, endsWithNewline: true };
    const start = Math.max(0, size - TAIL_WINDOW);
    const buf = Buffer.alloc(size - start);
    const fd = (0, import_node_fs3.openSync)(this.file, "r");
    try {
      (0, import_node_fs3.readSync)(fd, buf, 0, buf.length, start);
    } finally {
      (0, import_node_fs3.closeSync)(fd);
    }
    const chunk = buf.toString("utf8");
    const lines = chunk.split("\n");
    for (let i = lines.length - 1; i >= (start > 0 ? 1 : 0); i -= 1) {
      const parsed = parseBoardLine(lines[i]);
      if (parsed && parsed.seq >= 0) return { lastSeq: parsed.seq, endsWithNewline: chunk.endsWith("\n") };
    }
    const all = this.readAll();
    return { lastSeq: all.length ? all[all.length - 1].seq : 0, endsWithNewline: chunk.endsWith("\n") };
  }
  readAll() {
    return this.readFrom(0, 0).messages;
  }
  headSeq() {
    return this.tailInfo().lastSeq;
  }
  /**
   * Reads complete lines from a byte offset. A trailing partial line is left
   * for the next call, so a concurrent append is never half-consumed.
   */
  readFrom(offset = 0, afterSeq = 0) {
    if (!(0, import_node_fs3.existsSync)(this.file)) return { messages: [], nextOffset: 0, lastSeq: afterSeq };
    const size = (0, import_node_fs3.statSync)(this.file).size;
    if (offset > size) offset = 0;
    if (size === offset) return { messages: [], nextOffset: offset, lastSeq: afterSeq };
    const buf = Buffer.alloc(size - offset);
    const fd = (0, import_node_fs3.openSync)(this.file, "r");
    try {
      (0, import_node_fs3.readSync)(fd, buf, 0, buf.length, offset);
    } finally {
      (0, import_node_fs3.closeSync)(fd);
    }
    const lastNewline = buf.lastIndexOf(10);
    if (lastNewline < 0) return { messages: [], nextOffset: offset, lastSeq: afterSeq };
    const messages = [];
    let seq = afterSeq;
    for (const line of buf.subarray(0, lastNewline).toString("utf8").split("\n")) {
      const parsed = parseBoardLine(line);
      if (!parsed) continue;
      seq = Math.max(seq, parsed.seq);
      if (parsed.seq > afterSeq) messages.push(parsed);
    }
    return { messages, nextOffset: offset + lastNewline + 1, lastSeq: seq };
  }
};
var QUOTA_RE = /\b429\b|rate[\s_-]?limit|usage limit|hit your (?:[a-z]+ )?limit|temporarily limiting requests|quota (?:exceeded|exhausted|reached)|too many requests|limit reached|overloaded_error|resource[_ ]exhausted|insufficient_quota|try again (?:in|at)/i;
var UNIT_MS = { s: 1e3, m: 6e4, h: 36e5 };
function parseResumeAt(text, now = /* @__PURE__ */ new Date()) {
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1e3);
  const retryAfter = /retry[- ]after[:=\s]+(\d+)/i.exec(text);
  if (retryAfter) return new Date(now.getTime() + Number(retryAfter[1]) * 1e3);
  const relative = /\bin\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (relative) {
    let total = 0;
    for (const part of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
      total += Number(part[1]) * UNIT_MS[part[2].toLowerCase()];
    }
    if (total > 0) return new Date(now.getTime() + total);
  }
  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] ?? 0);
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "pm" && hour < 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return null;
    const at = new Date(now);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at;
  }
  return null;
}
var QuotaWatchdog = class {
  constructor(opts) {
    this.opts = opts;
    this.pattern = opts.pattern ?? QUOTA_RE;
  }
  pattern;
  gates = /* @__PURE__ */ new Map();
  matches(text) {
    return Boolean(text) && this.pattern.test(text);
  }
  resumeTime(provider) {
    return this.gates.get(provider) ?? 0;
  }
  /** Records a hit. Returns null once the retry budget for this invocation is spent. */
  trip(provider, agent, detail, attempt) {
    if (attempt >= this.opts.maxRetries) return null;
    const backoff = this.opts.backoffMs[Math.min(attempt, this.opts.backoffMs.length - 1)];
    const parsed = parseResumeAt(detail);
    const resumeAt = parsed && parsed.getTime() > Date.now() ? parsed : new Date(Date.now() + backoff);
    this.gates.set(provider, Math.max(this.resumeTime(provider), resumeAt.getTime()));
    const hit = { provider, agent, detail: truncate(detail.trim(), 300), resumeAt, attempt };
    this.opts.onPause?.(hit);
    return hit;
  }
  /** Sleeps until the provider gate reopens. `check` throws to cut the wait short. */
  async waitUntilClear(provider, check2) {
    for (; ; ) {
      check2?.();
      const remaining = this.resumeTime(provider) - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(remaining, 500));
    }
  }
  async pauseFor(hit, check2) {
    await this.waitUntilClear(hit.provider, check2);
    this.opts.onResume?.(hit);
  }
};
function readDoc(dir, name) {
  const doc = readJson((0, import_node_path3.join)(dir, name));
  if (!doc) throw new Error(`Missing or invalid ${name} in ${dir}`);
  return doc;
}
var readMembersDoc = (dir) => readDoc(dir, "members.json");
var readOverviewDoc = (dir) => readDoc(dir, "overview.json");
function mutateMembersDoc(dir, fn) {
  return withFileLock((0, import_node_path3.join)(dir, "members.json.lock"), () => {
    const doc = readMembersDoc(dir);
    const result = fn(doc);
    doc.updated_at = nowIso();
    atomicWriteJson((0, import_node_path3.join)(dir, "members.json"), doc);
    return result;
  });
}
function fitOverview(doc) {
  const size = () => Buffer.byteLength(JSON.stringify(doc, null, 2) + "\n");
  if (size() <= 65536) return doc;
  doc.goal = truncate(doc.goal, 2e3);
  if (doc.summary) doc.summary = truncate(doc.summary, 4e3);
  for (const entries of [doc.screenshots, doc.groups, doc.attention]) {
    while (entries.length && size() > 65536) entries.splice(0, Math.ceil(entries.length / 4));
  }
  return doc;
}
function mutateOverviewDoc(dir, fn) {
  return withFileLock((0, import_node_path3.join)(dir, "overview.json.lock"), () => {
    const doc = readOverviewDoc(dir);
    fn(doc);
    doc.updated_at = nowIso();
    atomicWriteJson((0, import_node_path3.join)(dir, "overview.json"), fitOverview(doc));
    return doc;
  });
}
function raiseAttention(dir, alert) {
  return mutateOverviewDoc(dir, (d) => {
    d.attention = d.attention.filter((a) => a.id !== alert.id);
    d.attention.push({ ...alert, ts: nowIso() });
  });
}
function clearAttention(dir, id) {
  return mutateOverviewDoc(dir, (d) => {
    d.attention = d.attention.filter((a) => a.id !== id);
  });
}
function transcriptFile(dir, member) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid transcript member");
  return (0, import_node_path3.join)(dir, "transcripts", member + ".jsonl");
}
function copyTranscript(dir, source, target) {
  const from = transcriptFile(dir, source);
  withFileLock(from + ".lock", () => {
    if ((0, import_node_fs3.existsSync)(from)) (0, import_node_fs3.copyFileSync)(from, transcriptFile(dir, target));
  });
}
function appendTranscript(dir, member, event2) {
  const file = transcriptFile(dir, member);
  withFileLock(
    file + ".lock",
    () => (0, import_node_fs3.appendFileSync)(
      file,
      JSON.stringify({
        ...event2,
        ts: event2.ts ?? nowIso(),
        title: event2.title && truncate(event2.title, 160),
        text: truncate(event2.text, 8192)
      }) + "\n"
    )
  );
}
function readTranscript(dir, member, opts = {}) {
  const file = transcriptFile(dir, member);
  if (!(0, import_node_fs3.existsSync)(file)) return [];
  const raw = (0, import_node_fs3.readFileSync)(file, "utf8");
  const lines = raw.split("\n").slice(0, -1);
  const index = opts.sinceIndex ?? 0;
  const start = index < 0 ? Math.max(0, lines.length + index) : index;
  return lines.slice(start, opts.limit === void 0 ? void 0 : Math.max(0, start) + opts.limit).map((l) => JSON.parse(l));
}

// src/swarm_ops.ts
var import_node_crypto = require("node:crypto");
var import_node_fs5 = require("node:fs");
var import_node_path5 = require("node:path");

// src/workspace_mgr.ts
var import_node_child_process = require("node:child_process");
var import_node_fs4 = require("node:fs");
var import_node_path4 = require("node:path");
function git(cwd, ...args) {
  return (0, import_node_child_process.execFileSync)("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}
function probe(cwd, ...args) {
  const r = (0, import_node_child_process.spawnSync)("git", args, { cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
function ensureGitExclude(cwd, names = []) {
  const common = probe(cwd, "rev-parse", "--git-common-dir");
  if (!common) return;
  const file = (0, import_node_path4.resolve)(cwd, common, "info/exclude");
  withFileLock(file + ".swarm-lock", () => {
    const raw = (0, import_node_fs4.existsSync)(file) ? (0, import_node_fs4.readFileSync)(file, "utf8") : "";
    const prefix = git(cwd, "rev-parse", "--show-prefix");
    const wanted = ["/.swarm/", ...prefix ? [`/${prefix}.swarm/`] : [], ...names.map((name) => "/" + name)];
    const missing = wanted.filter((line) => !raw.split(/\r?\n/).includes(line));
    if (missing.length) (0, import_node_fs4.appendFileSync)(file, (raw && !raw.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
  });
}
function memberPath(swarmDir, member) {
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(member)) throw new Error("Invalid workspace member");
  const parent = (0, import_node_path4.join)(swarmDir, "worktrees");
  if ((0, import_node_fs4.lstatSync)(parent).isSymbolicLink()) throw new Error("Unexpected worktrees symlink");
  return (0, import_node_path4.resolve)(parent, member);
}
function provisionMemberWorkspace(workspace, swarmDir, member, mode, symlinks, callerCwd) {
  if (mode === "inherit") return { path: callerCwd || workspace, branch: null };
  const head = probe(workspace, "rev-parse", "--verify", "HEAD");
  if (!head) return { path: workspace, branch: null };
  const root = git(workspace, "rev-parse", "--show-toplevel");
  const deps = symlinks.filter((name) => (0, import_node_fs4.existsSync)((0, import_node_path4.join)(workspace, name)) && !git(workspace, "ls-files", "--", name));
  ensureGitExclude(workspace, deps);
  const path = memberPath(swarmDir, member);
  if ((0, import_node_fs4.lstatSync)(path, { throwIfNoEntry: false })) throw new Error(`Workspace already exists: ${path}`);
  const branch = `swarm/${(0, import_node_path4.basename)(swarmDir)}/${member}`;
  try {
    if (mode === "share") git(workspace, "worktree", "add", "--force", "-B", branch, path, head);
    else {
      git(workspace, "clone", "--local", "--no-hardlinks", "--", root, path);
      git(path, "checkout", "-B", branch, head);
      ensureGitExclude(path, deps);
    }
    for (const name of deps) {
      const dest = (0, import_node_path4.join)(path, name);
      if (!(0, import_node_fs4.lstatSync)(dest, { throwIfNoEntry: false })) (0, import_node_fs4.symlinkSync)((0, import_node_path4.join)(workspace, name), dest, "dir");
    }
    return { path, branch };
  } catch (err) {
    cleanupMemberWorkspace(workspace, swarmDir, member, mode, path);
    throw err;
  }
}
function cleanupMemberWorkspace(workspace, swarmDir, member, mode, worktreePath) {
  if (mode === "inherit" || !worktreePath || (0, import_node_path4.resolve)(worktreePath) === (0, import_node_path4.resolve)(workspace)) return;
  const path = memberPath(swarmDir, member);
  if ((0, import_node_path4.resolve)(worktreePath) !== path || (0, import_node_fs4.realpathSync)(swarmDir) !== (0, import_node_path4.join)((0, import_node_fs4.realpathSync)(workspace), ".swarm", (0, import_node_path4.basename)(swarmDir)))
    throw new Error("Unexpected worktree location");
  if (mode === "share") probe(workspace, "worktree", "remove", "--force", path);
  (0, import_node_fs4.rmSync)(path, { recursive: true, force: true });
  if (mode === "share") git(workspace, "worktree", "prune");
}

// src/swarm_ops.ts
function initSwarm({
  workspace,
  title = "",
  swarmId = (0, import_node_crypto.randomUUID)()
}) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(swarmId)) throw new Error("Invalid swarm ID");
  workspace = (0, import_node_fs5.realpathSync)(workspace);
  ensureGitExclude(workspace);
  const parent = ensureDir((0, import_node_path5.join)(workspace, ".swarm"));
  if ((0, import_node_fs5.realpathSync)(parent) !== parent) throw new Error("Unexpected .swarm symlink");
  const dir = (0, import_node_path5.join)(parent, swarmId);
  (0, import_node_fs5.mkdirSync)(dir);
  try {
    for (const name of ["transcripts", "worktrees", "logs", "scratch"]) ensureDir((0, import_node_path5.join)(dir, name));
    (0, import_node_fs5.writeFileSync)((0, import_node_path5.join)(dir, "board.jsonl"), "");
    (0, import_node_fs5.writeFileSync)((0, import_node_path5.join)(dir, "logs/daemon.log"), "");
    const ts = nowIso();
    atomicWriteJson((0, import_node_path5.join)(dir, "overview.json"), {
      version: 1,
      goal: title,
      as_of_seq: 0,
      groups: [],
      screenshots: [],
      attention: [],
      updated_at: ts
    });
    atomicWriteJson((0, import_node_path5.join)(dir, "members.json"), {
      swarm_id: swarmId,
      workspace,
      title,
      status: "active",
      created_at: ts,
      updated_at: ts,
      channels: [],
      members: {
        coordinator: {
          role: "coordinator",
          model: "antigravity",
          provider: "antigravity",
          status: "working",
          activity: "Coordinating",
          steps: 0,
          last_read_seq: 0,
          channels: ["*"],
          updated_at: ts
        }
      }
    });
  } catch (err) {
    (0, import_node_fs5.rmSync)(dir, { recursive: true, force: true });
    throw err;
  }
  return { ok: true, swarm_id: swarmId, swarm_dir: dir, workspace };
}
function getMember(d, name) {
  if (!Object.hasOwn(d.members, name)) throw new Error(`Unknown member @${name}`);
  return d.members[name];
}
function active(d, name) {
  if (d.status === "closed") throw new Error("Swarm is closed");
  const m = getMember(d, name);
  if (m.killed || m.status === "killed") throw new Error(`Member @${name} is killed`);
  return m;
}
function appendPost(d, opts, control) {
  const { swarmDir, agent } = opts;
  const text = opts.text?.trim();
  if (!text) throw new Error("Empty post");
  const channel = (opts.channel || "main").toLowerCase().replace(/^#/, "");
  if (channel !== "main") validateChannelName(channel);
  if (d.status === "closed") throw new Error("Swarm is closed");
  const sender = ["system", "user"].includes(agent) ? void 0 : active(d, agent);
  if (d.channels.some((c) => c.name === channel && c.archived)) throw new Error("Channel is archived");
  const board = new BoardStore(swarmDir);
  const message = board.append({
    ...opts,
    text,
    channel,
    role: opts.role ?? sender?.role,
    model: opts.model ?? sender?.model,
    control,
    rosterNames: Object.keys(d.members)
  });
  if (control || channel !== "main" && !d.channels.some((c) => c.name === channel))
    d.channels = buildChannelRegistry(board.readAll());
  if (sender) {
    if (!sender.model_alias || !sender.active_pid && sender.status !== "working" || (sender.last_nudged_seq ?? 0) <= sender.last_read_seq)
      sender.last_read_seq = message.seq;
    sender.updated_at = nowIso();
  }
  const woke_members = Object.keys(d.members).filter(
    (name) => messageWakesMember(name, d.members[name], message, d.channels)
  );
  for (const n of woke_members) d.members[n].last_nudged_seq = message.seq;
  mutateOverviewDoc(swarmDir, (o) => {
    o.as_of_seq = message.seq;
  });
  return { ok: true, message, woke_members, channels: d.channels };
}
function boardPost(opts) {
  return mutateMembersDoc(opts.swarmDir, (d) => appendPost(d, opts));
}
function boardRead(opts) {
  const read = (d) => {
    const m = getMember(d, opts.agent);
    const all = new BoardStore(opts.swarmDir).readAll();
    const view = computeMemberBoardView(opts.agent, m, all);
    const channel = opts.channel?.toLowerCase().replace(/^#/, "");
    const messages = (opts.unreadOnly ? view.unread : view.visible).filter((msg) => msg.seq > (opts.sinceSeq ?? 0) && (!channel || msg.channel === channel)).slice(0, Math.min(500, Math.max(0, opts.limit ?? 100)));
    if (opts.markRead !== false && messages.length) m.last_read_seq = Math.max(m.last_read_seq, messages.at(-1).seq);
    return {
      ok: true,
      agent: opts.agent,
      messages,
      last_read_seq: m.last_read_seq,
      head_seq: all.at(-1)?.seq ?? 0,
      unread_before: view.unreadCount,
      channels: view.registry
    };
  };
  return opts.markRead === false ? read(readMembersDoc(opts.swarmDir)) : mutateMembersDoc(opts.swarmDir, read);
}
function inbox(name, m, all) {
  if (!all.length || m.last_read_seq >= all[all.length - 1].seq || m.killed) return { unread: [], waking: [] };
  const view = computeMemberBoardView(name, m, all);
  const sets = channelsAtEachMessage(name, m.channels, all);
  const activeAt = activeChannelsAtEachMessage(view.registry, all);
  const indices = new Map(all.map((msg, i) => [msg.seq, i]));
  const waking = view.unread.filter((msg) => {
    const i = indices.get(msg.seq);
    const member = { ...m, channels: sets[i] };
    if (!extractChannelMentions(msg.text).length) return messageWakesMember(name, member, msg, view.registry);
    const registry = view.registry.filter((ch) => activeAt[i]?.(ch.name)).map((ch) => ({ ...ch, archived: false }));
    return messageWakesMember(name, member, msg, registry);
  });
  return { unread: view.unread, waking };
}
async function boardWait(opts) {
  const { swarmDir, agent } = opts;
  const board = new BoardStore(swarmDir);
  const deadline = Date.now() + Math.min(18e4, Math.max(0, opts.timeoutMs ?? 3e4));
  const initial = getMember(readMembersDoc(swarmDir), agent);
  const baseline = opts.sinceSeq ?? initial.last_read_seq;
  const mode = opts.wakeMode ?? initial.wake_mode ?? "mentions";
  let head = -1;
  for (; ; ) {
    const snapshot = readMembersDoc(swarmDir);
    const m = getMember(snapshot, agent);
    if (m.killed || snapshot.status === "closed")
      return { ok: false, woke: false, reason: m.killed ? "killed" : "closed", messages: [] };
    if (board.headSeq() !== head) {
      const result = mutateMembersDoc(swarmDir, (d) => {
        const rec = getMember(d, agent);
        if (rec.killed || d.status === "closed") return;
        const msgs = board.readAll();
        head = msgs.at(-1)?.seq ?? 0;
        const { unread, waking } = inbox(agent, { ...rec, last_read_seq: baseline, wake_mode: mode }, msgs);
        const woke = waking.length > 0;
        Object.assign(rec, {
          status: woke ? "working" : "waiting",
          wake_mode: mode,
          wait_since: woke ? null : rec.wait_since ?? nowIso(),
          activity: woke ? "Reading board" : "Waiting on board",
          updated_at: nowIso()
        });
        if (woke) rec.last_read_seq = Math.max(rec.last_read_seq, head);
        return { ok: true, woke, parked: !woke, head_seq: head, messages: woke ? unread : [], wake_mode: mode };
      });
      if (!result) continue;
      if (result.woke || opts.park || opts.timeoutMs === 0) return result;
    }
    if (Date.now() >= deadline)
      return { ok: true, woke: false, parked: true, timed_out: true, head_seq: head, messages: [] };
    await sleep(Math.min(100, deadline - Date.now()));
  }
}
function workerName(name) {
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,23}$/.test(name) || /^(all|here|main|system|user|coordinator)$|^coordinator-/.test(name))
    throw new Error(`Invalid worker name: ${name}`);
  return name;
}
function swarmManage(input) {
  const { caller, swarmDir, action } = input;
  const cfg = input.cfg ?? loadConfig();
  const board = new BoardStore(swarmDir);
  if (action === "models")
    return {
      ok: true,
      action,
      default_model: cfg.default_model,
      models: Object.entries(cfg.models).filter(([, m]) => input.all || m.suggested).map(([alias, m]) => ({ alias, ...m }))
    };
  if (action === "status") {
    const d = readMembersDoc(swarmDir);
    const msgs = board.readAll();
    return {
      ok: true,
      action,
      swarm_id: d.swarm_id,
      workspace: d.workspace,
      title: d.title,
      status: d.status,
      daemon_alive: isPidAlive(d.daemon_pid),
      head_seq: msgs.at(-1)?.seq ?? 0,
      channels: d.channels,
      members: Object.entries(d.members).map(([name, m]) => ({
        name,
        role: m.role,
        model: m.model,
        model_alias: m.model_alias ?? null,
        provider: m.provider,
        status: m.status,
        activity: m.activity,
        steps: m.steps,
        wake_mode: m.wake_mode ?? "mentions",
        last_read_seq: m.last_read_seq,
        last_nudged_seq: m.last_nudged_seq ?? 0,
        added_by: m.added_by ?? null,
        workspace_mode: m.workspace_mode ?? null,
        worktree_path: m.worktree_path ?? null,
        branch_name: m.branch_name ?? null,
        killed: !!m.killed,
        channels: effectiveChannels(m.role, m.channels, name),
        unread: computeMemberBoardView(name, m, msgs).unreadCount
      }))
    };
  }
  return mutateMembersDoc(swarmDir, (d) => {
    const parent = active(d, caller);
    if (action === "title") {
      if (caller !== "coordinator" || !input.title?.trim())
        throw new Error("A title and coordinator permission are required");
      d.title = input.title.trim();
      mutateOverviewDoc(swarmDir, (o) => {
        if (!o.goal) o.goal = d.title;
      });
      return { ok: true, action, title: d.title };
    }
    if (action === "add") {
      const base = workerName(input.name);
      const mode = input.workspaceMode ?? input.workspace_mode ?? input.workspace ?? "inherit";
      if (!["inherit", "share", "branch"].includes(mode)) throw new Error("Invalid workspace mode");
      const { spec, alias } = resolveModel(cfg, input.model, parent.model_alias);
      const source = input.fork && getMember(d, input.fork);
      const tasks = input.tasks;
      const count = tasks?.length ?? input.n ?? 1;
      if (!Number.isSafeInteger(count) || count < 1 || tasks && input.n !== void 0)
        throw new Error("Invalid shard count");
      const brief = input.brief?.trim() || "";
      const shards = Array.from({ length: count }, (_, i) => {
        const name = workerName(tasks || count > 1 ? `${base}-${i + 1}` : base);
        if (Object.hasOwn(d.members, name)) throw new Error(`@${name} already exists (${d.members[name].status})`);
        const task = tasks?.[i]?.trim();
        if (!task && tasks || !task && !brief) throw new Error("Assignment requires a brief or task");
        return { name, brief: [brief, task].filter(Boolean).join("\n") };
      });
      const head = board.headSeq();
      const added = [];
      try {
        for (const shard of shards) {
          const { name, brief: brief2 } = shard;
          const ws = provisionMemberWorkspace(
            d.workspace,
            swarmDir,
            name,
            mode,
            cfg.worktree.symlink_if_present,
            parent.worktree_path
          );
          d.members[name] = {
            role: caller === "coordinator" ? "worker" : "helper",
            model: spec.board_model,
            model_alias: alias,
            provider: spec.provider,
            status: "waiting",
            activity: "Waiting on board",
            steps: 0,
            last_read_seq: head,
            wake_mode: "mentions",
            added_by: caller,
            wait_since: nowIso(),
            updated_at: nowIso(),
            workspace_mode: mode,
            worktree_path: ws.path,
            branch_name: ws.branch,
            brief: brief2,
            forked_from: input.fork ?? null,
            pending_fork_session: source && (source.session_runtime ?? source.provider) === spec.runtime && source.session_id ? { runtime: spec.runtime, session_id: source.session_id } : null
          };
          added.push(name);
          if (input.fork) copyTranscript(swarmDir, input.fork, name);
          appendTranscript(swarmDir, name, { kind: "system", text: `Assignment from @${caller}: ${brief2}` });
        }
      } catch (err) {
        for (const n of added) {
          cleanupMemberWorkspace(d.workspace, swarmDir, n, mode, d.members[n].worktree_path);
          (0, import_node_fs5.rmSync)((0, import_node_path5.join)(swarmDir, "transcripts", n + ".jsonl"), { force: true });
        }
        throw err;
      }
      const posts = shards.map(
        (s) => appendPost(d, { swarmDir, agent: caller, text: `@${s.name} ${s.brief}` }).message.seq
      );
      return { ok: true, action, added, posts, model: spec.board_model, workspace_mode: mode };
    }
    if (action === "model" || action === "kill") {
      const name = input.name ?? (action === "model" ? caller : "");
      const m = getMember(d, name);
      if (name === "coordinator" || m.provider === "system") throw new Error("Expected a CLI worker");
      if (caller !== "coordinator" && m.added_by !== caller && !(action === "model" && name === caller))
        throw new Error("Permission denied");
      if (action === "kill") {
        if (!m.killed) {
          if (m.active_pid) killProcessTree(m.active_pid);
          cleanupMemberWorkspace(d.workspace, swarmDir, name, m.workspace_mode ?? "inherit", m.worktree_path);
          if (m.workspace_mode !== "inherit") {
            for (const peer of Object.values(d.members)) {
              if (peer.workspace_mode === "inherit" && peer.worktree_path === m.worktree_path)
                peer.worktree_path = d.workspace;
            }
          }
          Object.assign(m, {
            status: "killed",
            killed: true,
            active_pid: null,
            worktree_path: null,
            activity: `Killed by @${caller}`,
            wait_since: null,
            updated_at: nowIso()
          });
          appendPost(d, { swarmDir, agent: "system", kind: "system", text: `@${caller} ended @${name}.` });
        }
        return { ok: true, action, killed: name };
      }
      active(d, name);
      if (m.status === "working" && name !== caller) throw new Error("Worker is currently working");
      if (!input.model) throw new Error("Model is required");
      const { alias, spec } = resolveModel(cfg, input.model);
      if (m.provider !== spec.runtime)
        Object.assign(m, { session_id: null, session_runtime: null, pending_fork_session: null });
      Object.assign(m, { model: spec.board_model, provider: spec.provider, model_alias: alias, updated_at: nowIso() });
      const text = `@${name} switched to ${spec.display_name} by ${caller}. Resume unfinished work.`;
      appendTranscript(swarmDir, name, { kind: "system", text });
      const notice = appendPost(d, { swarmDir, agent: name === caller ? "system" : caller, text });
      return { ok: true, action, member: name, model: m.model, seq: notice.message.seq };
    }
    if (action !== "channel") throw new Error("Unknown swarm action");
    const op = input.channelOp ?? input.channel_op ?? "create";
    const ch = validateChannelName(input.channel ?? "");
    const existing = d.channels.find((c) => c.name === ch);
    if (existing?.archived || (op === "create" ? existing : !existing))
      throw new Error("Invalid channel state for " + op);
    if (!["create", "archive", "subscribe", "unsubscribe"].includes(op)) throw new Error("Unknown channel operation");
    const names = [...new Set(op === "create" ? [caller, ...input.members ?? []] : input.members ?? [caller])];
    for (const name of names) getMember(d, name);
    const record = (c) => appendPost(
      d,
      {
        swarmDir,
        agent: caller,
        channel: ch,
        kind: "control",
        text: `${c.op} #${ch}${c.members ? " " + c.members.map((n) => "@" + n).join(" ") : ""}`
      },
      c
    );
    if (op === "create" || op === "archive") record({ op, channel: ch, topic: input.topic });
    if (op !== "archive") {
      const prev = {}, next = {};
      for (const name of names) {
        const m = d.members[name];
        prev[name] = m.channels ?? null;
        const eff = effectiveChannels(m.role, m.channels, name);
        if (!eff.includes("*"))
          m.channels = op === "unsubscribe" ? eff.filter((n) => n !== ch) : [.../* @__PURE__ */ new Set([...eff, ch])];
        next[name] = m.channels ?? null;
      }
      record({ op: op === "unsubscribe" ? op : "subscribe", channel: ch, members: names, prev, next });
    }
    return { ok: true, action, op, channel: ch, channels: d.channels, seq: board.headSeq() };
  });
}
function updateOverview(input) {
  return mutateOverviewDoc(input.swarmDir, (o) => {
    for (const key of ["goal", "summary"]) {
      if (input[key] !== void 0 && typeof input[key] !== "string") throw new Error("Invalid overview " + key);
    }
    if (input.groups !== void 0 && (!Array.isArray(input.groups) || !input.groups.every(
      (g) => g && typeof g.id === "string" && typeof g.title === "string" && ["queued", "running", "done", "blocked"].includes(g.status) && Array.isArray(g.owners) && g.owners.every((n) => typeof n === "string")
    )))
      throw new Error("Invalid overview groups");
    if (input.screenshots !== void 0 && (!Array.isArray(input.screenshots) || !input.screenshots.every((s) => s && [s.id, s.path, s.caption].every((v) => typeof v === "string"))))
      throw new Error("Invalid overview screenshots");
    if (input.goal !== void 0) o.goal = input.goal;
    if (input.summary !== void 0) o.summary = input.summary;
    if (input.groups !== void 0) o.groups = input.groups;
    if (input.screenshots !== void 0) o.screenshots = input.screenshots;
    if (input.clearAttentionId) o.attention = o.attention.filter((a) => a.id !== input.clearAttentionId);
  });
}
async function closeSwarm({ swarmDir }) {
  const pid = mutateMembersDoc(swarmDir, (d) => {
    d.status = "closed";
    for (const m of Object.values(d.members)) {
      if (m.active_pid) killProcessTree(m.active_pid);
      if (!m.killed)
        Object.assign(m, { status: "stopped", activity: "Swarm closed", active_pid: null, updated_at: nowIso() });
    }
    return d.daemon_pid;
  });
  if (pid) {
    killProcessTree(pid, "SIGTERM");
    const deadline = Date.now() + 5e3;
    while (readMembersDoc(swarmDir).daemon_pid === pid && isPidAlive(pid)) {
      if (Date.now() >= deadline) throw new Error("Swarm closed, daemon shutdown timed out");
      await sleep(25);
    }
    if (readMembersDoc(swarmDir).daemon_pid === pid)
      mutateMembersDoc(swarmDir, (d) => {
        d.daemon_pid = null;
      });
  }
  return { ok: true, status: "closed" };
}

// src/worker_proc.ts
var import_node_child_process2 = require("node:child_process");
var import_node_fs6 = require("node:fs");
var import_node_path6 = require("node:path");
var import_node_readline = require("node:readline");
var toolNames = ["board_post", "board_read", "board_wait", "swarm"];
var mcpArgs = (cfg, t) => [
  cfg.cliBundle,
  "mcp-worker",
  "--swarm-dir",
  t.swarmDir,
  "--agent",
  t.agent
];
function buildClaudeArgs(cfg, t, workerMcpFile) {
  const r = cfg.runtimes.claude;
  const args = ["-p", "--model", t.spec.slug, "--output-format", "stream-json", "--verbose", ...r.base_args];
  if (t.readonly) args.push(...r.readonly_args);
  else {
    args.push(
      "--mcp-config",
      workerMcpFile,
      ...r.worker_args,
      "--allowedTools",
      ...r.worker_allowed_tools,
      ...toolNames.map((n) => "mcp__swarm_board__" + n)
    );
    if (t.forkSessionId) args.push("--resume", t.forkSessionId, "--fork-session");
    else if (t.resumeSessionId) args.push("--resume", t.resumeSessionId);
  }
  if (t.spec.reasoning_effort) args.push("--effort", t.spec.reasoning_effort);
  assertAllowedArgs(cfg, "claude", args);
  return args;
}
function buildCodexArgs(cfg, t, lastMsgFile) {
  const r = cfg.runtimes.codex;
  const id = !t.readonly && (t.forkSessionId || t.resumeSessionId);
  const args = ["exec"];
  if (id) args.push(t.forkSessionId ? "fork" : "resume", id);
  args.push("-m", t.spec.slug, ...r.base_args);
  if (!id) args.push(...t.readonly ? r.readonly_args : r.worker_args);
  args.push("--json");
  if (t.readonly) args.push("--skip-git-repo-check");
  if (!id) args.push("-C", t.cwd);
  args.push("-o", lastMsgFile);
  if (id) args.push("-c", 'sandbox_mode="workspace-write"');
  for (const override of r.config_overrides) args.push("-c", override);
  if (t.spec.reasoning_effort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(t.spec.reasoning_effort));
  if (!t.readonly)
    args.push(
      "-c",
      'mcp_servers.swarm_board.command="node"',
      "-c",
      "mcp_servers.swarm_board.args=" + JSON.stringify(mcpArgs(cfg, t))
    );
  args.push("-");
  assertAllowedArgs(cfg, "codex", args);
  return args;
}
var obj = (v) => v && typeof v === "object" ? v : {};
var str = (v) => typeof v === "string" ? v : "";
function describe(v) {
  return truncate(str(v) || JSON.stringify(v ?? ""), 2e3);
}
function event(kind, text, title) {
  return { ts: nowIso(), kind, text, title };
}
function reduceClaudeEvent(raw) {
  const ev = obj(raw);
  const out = { events: [], session_id: str(ev.session_id) || void 0 };
  if (ev.type === "assistant") {
    const blocks = obj(ev.message).content;
    for (const b of Array.isArray(blocks) ? blocks.map(obj) : []) {
      if (b.type === "thinking") out.events.push(event("thinking", str(b.thinking)));
      if (b.type === "tool_use") out.events.push(event("tool_use", describe(b.input), str(b.name)));
      if (b.type === "text") {
        out.text = (out.text ?? "") + str(b.text);
        out.events.push(event("text", str(b.text)));
      }
    }
    if (ev.error) out.error = str(ev.error) + " " + (out.text ?? "");
  } else if (ev.type === "result") {
    if (ev.is_error || ev.subtype && ev.subtype !== "success")
      out.error = str(ev.result) || describe(ev.errors ?? ev.subtype);
    else out.text = str(ev.result) || void 0;
  } else if (ev.type === "system" && ev.subtype === "api_retry")
    out.events.push(event("system", describe(ev), "API retry"));
  else if (ev.type === "error") out.error = describe(ev.error ?? ev.message);
  if (out.error) out.events.push(event("error", out.error));
  return out;
}
function reduceCodexEvent(raw) {
  const ev = obj(raw);
  const out = { events: [], session_id: str(ev.thread_id) || void 0 };
  const i = obj(ev.item);
  if (ev.type === "error" || ev.type === "turn.failed") {
    out.error = str(ev.message) || describe(obj(ev.error).message ?? ev.error);
    out.events.push(event("error", out.error));
  } else if (ev.type === "item.started" || ev.type === "item.completed" || ev.type === "item.updated") {
    if (i.type === "reasoning") out.events.push(event("thinking", str(i.text)));
    if (i.type === "agent_message") {
      out.text = str(i.text);
      out.events.push(event("text", out.text));
    }
    if (i.type === "command_execution")
      out.events.push(event("command", [str(i.command), str(i.aggregated_output)].filter(Boolean).join("\n")));
    if (i.type === "file_change") out.events.push(event("file_change", describe(i.changes)));
    if (i.type === "mcp_tool_call")
      out.events.push(event("tool_use", describe(i.arguments), [i.server, i.tool].join(".")));
    if (i.type === "web_search") out.events.push(event("tool_use", describe(i.query ?? i.action), "web_search"));
    if (i.type === "error") out.events.push(event("error", describe(i.message)));
  }
  return out;
}
async function execWorkerTurn(cfg, t) {
  const rt = t.spec.runtime;
  const temp = (0, import_node_fs6.mkdtempSync)((0, import_node_path6.join)(ensureDir((0, import_node_path6.join)(t.swarmDir, "scratch")), "turn-"));
  try {
    const mcp = (0, import_node_path6.join)(temp, "mcp.json"), last = (0, import_node_path6.join)(temp, "last.txt");
    if (rt === "claude" && !t.readonly)
      (0, import_node_fs6.writeFileSync)(mcp, JSON.stringify({ mcpServers: { swarm_board: { command: "node", args: mcpArgs(cfg, t) } } }));
    const args = rt === "claude" ? buildClaudeArgs(cfg, t, mcp) : buildCodexArgs(cfg, t, last);
    t.signal?.throwIfAborted();
    const env = buildCleanEnv(cfg);
    if (!t.readonly) {
      const { name, email } = cfg.worktree.commit_author;
      env.GIT_AUTHOR_NAME ??= name;
      env.GIT_AUTHOR_EMAIL ??= email;
      env.GIT_COMMITTER_NAME ??= name;
      env.GIT_COMMITTER_EMAIL ??= email;
    }
    const child = (0, import_node_child_process2.spawn)(cfg.runtimes[rt].bin, args, {
      cwd: t.cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const kill = () => {
      if (child.pid) killProcessTree(child.pid);
    };
    let text = "", failure = "", stderr = "", session_id, callbackError;
    const closed = new Promise((done) => {
      child.once("error", (err) => {
        failure = err.message;
      });
      child.once("close", done);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, t.timeoutMs ?? cfg.timeouts.worker_turn_ms);
    t.signal?.addEventListener("abort", kill, { once: true });
    try {
      if (child.pid) t.onSpawn?.(child.pid);
      const lines = (0, import_node_readline.createInterface)({ input: child.stdout, crlfDelay: Infinity });
      lines.on("line", (line) => {
        let raw;
        try {
          raw = JSON.parse(line);
        } catch {
          stderr = tail(stderr + "\n" + line, 8e3);
          return;
        }
        try {
          const result = rt === "claude" ? reduceClaudeEvent(raw) : reduceCodexEvent(raw);
          session_id = result.session_id ?? session_id;
          if (result.text) text = result.text;
          if (result.error) failure = result.error;
          if (obj(raw).type === "turn.completed" || obj(raw).type === "result" && obj(raw).subtype === "success")
            failure = "";
          for (const e of result.events) t.onEvent?.(e);
        } catch (err) {
          callbackError = err;
          kill();
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr = tail(stderr + chunk, 8e3);
      });
      child.stdin.on("error", () => {
      });
      child.stdin.end(t.prompt);
      const code = await closed;
      if (callbackError) throw callbackError;
      if (!failure && code !== 0) failure = stderr.trim() || `${rt} exited with ${code}`;
      if (timedOut) failure = "Worker turn timed out";
      return {
        ok: !failure && code === 0,
        text: readText(last)?.trim() || text.trim(),
        session_id,
        error: failure || void 0,
        timedOut
      };
    } finally {
      clearTimeout(timer);
      t.signal?.removeEventListener("abort", kill);
      if (child.exitCode === null && !child.signalCode) kill();
      await closed;
    }
  } finally {
    (0, import_node_fs6.rmSync)(temp, { recursive: true, force: true });
  }
}

// src/daemon.ts
async function ensureDaemon(cfg, swarmDir) {
  const doc = readMembersDoc(swarmDir);
  if (doc.status === "closed") throw new Error("Swarm is closed");
  if (isPidAlive(doc.daemon_pid)) return { ok: true, pid: doc.daemon_pid, started: false };
  const fd = (0, import_node_fs7.openSync)((0, import_node_path7.join)(swarmDir, "logs/daemon.log"), "a");
  let child;
  try {
    child = (0, import_node_child_process3.spawn)(process.execPath, [cfg.cliBundle, "daemon", "--swarm-dir", swarmDir], {
      detached: true,
      stdio: ["ignore", fd, fd]
    });
  } finally {
    (0, import_node_fs7.closeSync)(fd);
  }
  child.unref();
  let error;
  child.on("error", (e) => {
    error = e;
  });
  const deadline = Date.now() + 1e4;
  while (Date.now() < deadline) {
    const pid = readMembersDoc(swarmDir).daemon_pid;
    if (isPidAlive(pid)) return { ok: true, pid, started: pid === child.pid };
    if (error || child.exitCode !== null) break;
    await sleep(25);
  }
  throw error ?? new Error("Daemon did not start. See logs/daemon.log");
}
function promptFor(name, m, cwd, messages, history, resume) {
  const delta = messages.map((msg) => `[#${msg.seq} #${msg.channel} @${msg.agent}] ${msg.text}`).join("\n");
  if (resume) return delta;
  return [
    `You are @${name} in a native swarm. Workspace (${m.workspace_mode}): ${cwd}`,
    `Assignment: ${m.brief}`,
    history && "Recent transcript:\n" + history,
    "Use board_post to share results, board_read for context, board_wait to park, and swarm to manage helpers. Address peers or @coordinator with @mentions. Finish your turn when done to wait at zero tokens.",
    "New board messages:",
    delta
  ].filter(Boolean).join("\n");
}
async function runDaemon(cfg, dir) {
  const lock = (0, import_node_path7.join)(dir, "daemon.lock");
  const gate = lock + ".guard";
  const owned = withFileLock(gate, () => {
    if (isPidAlive(Number(readText(lock)))) return false;
    return mutateMembersDoc(dir, (d) => {
      if (d.status === "closed" || isPidAlive(d.daemon_pid)) return false;
      atomicWriteFile(lock, String(process.pid));
      d.daemon_pid = process.pid;
      for (const m of Object.values(d.members)) {
        if (m.killed || m.provider !== "claude" && m.provider !== "codex") continue;
        if (m.active_pid) killProcessTree(m.active_pid);
        m.active_pid = null;
        if (m.status === "working") m.status = "stopped";
      }
      return true;
    });
  });
  if (!owned) return;
  const log = (msg) => (0, import_node_fs7.appendFileSync)((0, import_node_path7.join)(dir, "logs/daemon.log"), nowIso() + " " + msg + "\n");
  const board = new BoardStore(dir);
  const flights = /* @__PURE__ */ new Map();
  let stopping = false;
  let lastActivity = Date.now();
  let offset = 0;
  let lastHead = 0;
  const msgs = [];
  const asleep = /* @__PURE__ */ new Map();
  let lastStallHead = -1;
  let notify;
  const stop = () => {
    stopping = true;
    for (const f of flights.values()) f.cancel.abort();
    notify?.();
  };
  const watchdog = new QuotaWatchdog({
    pattern: new RegExp(cfg.quota.pattern, "i"),
    backoffMs: cfg.quota.backoff_ms,
    maxRetries: cfg.quota.max_retries,
    onPause: (h) => raiseAttention(dir, {
      id: "quota-" + h.agent,
      kind: "429",
      title: "Rate limited",
      detail: h.detail,
      agent: h.agent,
      resume_at: h.resumeAt.toISOString()
    })
  });
  async function dispatch(name, f) {
    const claim = mutateMembersDoc(dir, (d) => {
      const m = d.members[name];
      if (d.status === "closed" || m.killed || !["waiting", "stopped"].includes(m.status) || m.provider !== f.runtime)
        return;
      const all = board.readAll();
      const { waking, unread: unread2 } = inbox(name, m, all);
      if (!waking.length) return;
      const before2 = { ...m };
      const head2 = all.at(-1).seq;
      Object.assign(m, {
        status: "working",
        activity: "Reading board",
        steps: m.steps + 1,
        error: null,
        last_read_seq: head2,
        wait_since: null,
        updated_at: nowIso()
      });
      return {
        before: before2,
        head: head2,
        turn: m.steps,
        unread: unread2,
        channel: waking.at(-1).channel,
        cwd: m.worktree_path || d.workspace
      };
    });
    if (!claim) return;
    const { before, head, turn, unread, channel, cwd } = claim;
    const { signal } = f.cancel;
    function check2() {
      signal.throwIfAborted();
      const d = readMembersDoc(dir);
      if (d.status === "closed" || d.members[name].killed) throw new Error("Worker stopped");
    }
    let error = null;
    let resume = (before.session_runtime ?? before.provider) === f.runtime ? before.session_id : null;
    let fork = before.pending_fork_session?.runtime === f.runtime ? before.pending_fork_session.session_id : null;
    try {
      const { spec } = resolveModel(cfg, before.model_alias || before.model);
      let attempt = 0;
      for (; ; ) {
        await watchdog.waitUntilClear(f.runtime, check2);
        const history = resume || !before.steps && !before.forked_from ? "" : tail(
          readTranscript(dir, name, { sinceIndex: -16 }).filter((e) => e.kind !== "prompt").map((e) => e.kind + ": " + e.text).join("\n"),
          6e3
        );
        const prompt = promptFor(name, before, cwd, unread, history, !!resume);
        appendTranscript(dir, name, { kind: "prompt", text: prompt, turn });
        const result = await execWorkerTurn(cfg, {
          agent: name,
          spec,
          swarmDir: dir,
          cwd,
          prompt,
          resumeSessionId: resume,
          forkSessionId: fork,
          signal,
          onSpawn: (pid) => mutateMembersDoc(dir, (d) => {
            if (d.members[name].killed || d.status !== "active") throw new Error("Worker stopped");
            d.members[name].active_pid = pid;
          }),
          onEvent: (ev) => {
            appendTranscript(dir, name, { ...ev, turn });
            mutateMembersDoc(dir, (d) => {
              const m = d.members[name];
              if (!m.killed && d.status === "active")
                Object.assign(m, { activity: truncate(ev.title || ev.text, 160), updated_at: nowIso() });
            });
          }
        });
        mutateMembersDoc(dir, (d) => {
          d.members[name].active_pid = null;
        });
        check2();
        if (result.ok) {
          mutateMembersDoc(dir, (d) => {
            const m = d.members[name];
            if (!m.killed && m.provider === spec.runtime)
              Object.assign(m, {
                session_id: result.session_id || resume || null,
                session_runtime: spec.runtime,
                pending_fork_session: null
              });
          });
          const posted = board.readAll().some((msg) => msg.seq > head && msg.agent === name && msg.kind === "post");
          if (result.text && !posted) boardPost({ swarmDir: dir, agent: name, text: result.text, channel });
          clearAttention(dir, "error-" + name);
          break;
        }
        const detail = result.error || "Worker failed";
        if (watchdog.matches(detail)) {
          const hit = watchdog.trip(f.runtime, name, detail, attempt++);
          if (!hit) throw new Error(detail);
          try {
            await watchdog.pauseFor(hit, check2);
          } finally {
            clearAttention(dir, "quota-" + name);
          }
        } else if (resume || fork) {
          appendTranscript(dir, name, {
            kind: "system",
            text: "Session unavailable; starting a fresh turn. " + detail,
            turn
          });
          resume = fork = null;
          mutateMembersDoc(
            dir,
            (d) => Object.assign(d.members[name], { session_id: null, session_runtime: null, pending_fork_session: null })
          );
        } else throw new Error(detail);
      }
    } catch (err) {
      const d = readMembersDoc(dir);
      if (!signal.aborted && d.status === "active" && !d.members[name].killed) {
        error = truncate(String(err), 2e3);
        appendTranscript(dir, name, { kind: "error", text: error, turn });
        raiseAttention(dir, {
          id: "error-" + name,
          kind: "error",
          title: `@${name} failed`,
          detail: error,
          agent: name
        });
        boardPost({
          swarmDir: dir,
          agent: name,
          text: `@${before.added_by || "coordinator"} Worker ${name} failed: ${truncate(error, 240)}`
        });
      }
    } finally {
      mutateMembersDoc(dir, (d) => {
        const m = d.members[name];
        if (d.status === "active" && !m.killed) {
          if (signal.aborted && m.last_read_seq === head) m.last_read_seq = before.last_read_seq;
          Object.assign(m, {
            status: "waiting",
            wait_since: nowIso(),
            active_pid: null,
            error,
            activity: "Waiting on board",
            updated_at: nowIso()
          });
        }
      });
    }
  }
  let released = false;
  function release(idleHead) {
    return withFileLock(gate, () => {
      const ready = mutateMembersDoc(dir, (d) => {
        if (d.daemon_pid !== process.pid || idleHead !== void 0 && board.headSeq() !== idleHead) return false;
        d.daemon_pid = null;
        for (const m of Object.values(d.members)) {
          if (d.status !== "closed" && (m.provider === "claude" || m.provider === "codex") && !m.killed && m.status === "waiting")
            Object.assign(m, { status: "stopped", updated_at: nowIso() });
        }
        return true;
      });
      if (ready) {
        (0, import_node_fs7.rmSync)(lock, { force: true });
        released = true;
      }
      return ready;
    });
  }
  const watcher = (0, import_node_fs7.watch)(dir, (_, file) => {
    if (file === "members.json" || file === "board.jsonl") notify?.();
  });
  watcher.on("error", (e) => log(String(e)));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    log("Daemon started");
    while (!stopping) {
      const d = readMembersDoc(dir);
      if (d.status === "closed") break;
      const delta = board.readFrom(offset, lastHead);
      for (const msg of delta.messages) msgs.push(msg);
      offset = delta.nextOffset;
      const head = delta.lastSeq;
      if (lastHead !== head || flights.size) lastActivity = Date.now();
      lastHead = head;
      const workers = Object.entries(d.members).filter(([, m]) => m.provider === "claude" || m.provider === "codex");
      for (const [name, f] of flights) if (d.members[name].killed) f.cancel.abort();
      const stalled = workers.find(([, m]) => {
        if (m.killed || watchdog.resumeTime(m.provider) > Date.now()) return false;
        if (m.status === "working") return Date.now() - Date.parse(m.updated_at) >= cfg.timeouts.idle_stall_ms;
        const nudge = m.last_nudged_seq ?? 0;
        return !flights.size && m.status === "waiting" && nudge > m.last_read_seq && Date.now() - Date.parse(msgs.find((msg) => msg.seq === nudge)?.ts ?? m.updated_at) >= cfg.timeouts.idle_stall_ms;
      });
      if (stalled && head !== lastStallHead) {
        const [name, m] = stalled;
        mutateMembersDoc(dir, (doc) => {
          doc.members.monitor ??= {
            role: "monitor",
            model: "swarm-monitor",
            provider: "system",
            status: "waiting",
            activity: "Monitoring board",
            steps: 0,
            last_read_seq: head,
            updated_at: nowIso()
          };
        });
        const text = `[stall] @${m.added_by || "coordinator"} check ${name}: ${m.activity}`;
        const notice = boardPost({ swarmDir: dir, agent: "monitor", text });
        lastStallHead = notice.message.seq;
        raiseAttention(dir, {
          id: "stall-" + name,
          title: "Worker stalled",
          kind: "stuck",
          agent: name,
          detail: text,
          seq: lastStallHead
        });
      }
      for (const [name, m] of workers) {
        if (flights.size >= cfg.concurrency.max_total) break;
        const runtime = m.provider;
        if (m.killed || flights.has(name) || !["waiting", "stopped"].includes(m.status) || watchdog.resumeTime(runtime) > Date.now())
          continue;
        if ([...flights.values()].filter((f2) => f2.runtime === runtime).length >= cfg.concurrency.per_runtime[runtime])
          continue;
        const cursor = [head, m.last_read_seq, m.wake_mode, m.channels].join("|");
        if (asleep.get(name) === cursor) continue;
        if (!inbox(name, m, msgs).waking.length) {
          asleep.set(name, cursor);
          continue;
        }
        asleep.delete(name);
        const f = { runtime, cancel: new AbortController() };
        flights.set(name, f);
        f.done = dispatch(name, f).catch((err) => log(String(err))).finally(() => {
          flights.delete(name);
          lastActivity = Date.now();
          notify?.();
        });
      }
      if (!flights.size && Date.now() - lastActivity >= cfg.timeouts.daemon_idle_exit_ms && release(head)) break;
      await new Promise((done) => {
        const timer = setTimeout(done, 250);
        notify = () => {
          clearTimeout(timer);
          done();
        };
      });
      notify = void 0;
    }
  } finally {
    stop();
    watcher.close();
    await Promise.all([...flights.values()].map((f) => f.done));
    if (!released) release();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    log("Daemon stopped");
  }
}

// src/doctor.ts
var import_node_child_process4 = require("node:child_process");
var import_node_fs8 = require("node:fs");
var import_node_os = require("node:os");
var import_node_path8 = require("node:path");
var import_node_util = require("node:util");
async function runDoctor(cfg, probe2 = true) {
  const env = buildCleanEnv(cfg);
  async function command(bin, args) {
    try {
      const r = await (0, import_node_util.promisify)(import_node_child_process4.execFile)(bin, args, { env, timeout: cfg.timeouts.doctor_probe_ms });
      return r.stdout.trim() || r.stderr.trim();
    } catch {
      return "";
    }
  }
  const [git2, claude, auth, codex, login] = await Promise.all([
    command("git", ["--version"]),
    command(cfg.runtimes.claude.bin, ["--version"]),
    command(cfg.runtimes.claude.bin, ["auth", "status", "--json"]),
    command(cfg.runtimes.codex.bin, ["--version"]),
    command(cfg.runtimes.codex.bin, ["login", "status"])
  ]);
  const ver = git2.match(/(\d+)\.(\d+)/);
  let claudeLogin = false;
  try {
    const status = JSON.parse(auth);
    claudeLogin = status.loggedIn === true && ["claude.ai", "oauth_token", "oauth"].includes(status.authMethod);
  } catch {
  }
  const subscriptions = { claude: claudeLogin, codex: /(?:^|\n)logged in using chatgpt\b/im.test(login) };
  const blocked = ["claude", "codex"].every((rt) => {
    try {
      assertAllowedArgs(cfg, rt, [rt === "claude" ? "--bare" : "--dangerously-bypass-approvals-and-sandbox"]);
      return false;
    } catch {
      return true;
    }
  });
  const checks = [
    { id: "node", ok: Number(process.versions.node.split(".")[0]) >= 20, detail: process.version },
    { id: "git", ok: !!ver && (+ver[1] > 2 || +ver[1] === 2 && +ver[2] >= 17), detail: git2 },
    {
      id: "auth_isolation",
      ok: blocked && cfg.auth_isolation.strip_env.every((k) => !(k in env)),
      detail: "API key stripping and forbidden arguments"
    },
    {
      id: "claude",
      ok: !!claude && subscriptions.claude,
      detail: firstLine(claude) + (claudeLogin ? " (OAuth)" : " (subscription unavailable)")
    },
    {
      id: "codex",
      ok: !!codex && subscriptions.codex,
      detail: firstLine(codex) + (subscriptions.codex ? " (ChatGPT)" : " (subscription unavailable)")
    }
  ];
  if (probe2) {
    const dir = (0, import_node_fs8.mkdtempSync)((0, import_node_path8.join)((0, import_node_os.tmpdir)(), "swarm-doctor-"));
    try {
      const results = await Promise.all(
        Object.entries(cfg.models).filter(([, spec]) => subscriptions[spec.runtime]).map(async ([alias, spec]) => {
          const res = await execWorkerTurn(cfg, {
            spec,
            agent: "doctor",
            cwd: dir,
            swarmDir: dir,
            readonly: true,
            prompt: "Reply OK without using tools.",
            timeoutMs: cfg.timeouts.doctor_probe_ms
          });
          return { id: alias, ok: res.ok && !!res.text, detail: res.error || res.text };
        })
      );
      checks.push(...results);
    } finally {
      (0, import_node_fs8.rmSync)(dir, { recursive: true, force: true });
    }
  }
  return { ok: checks.every((c) => c.ok), engine_version: ENGINE_VERSION, checks };
}

// src/worker_mcp.ts
var TOOLS = [
  {
    name: "board_post",
    description: "Post a message to the shared swarm board (`#main` by default or `#<channel>`). Use `@<member>` to wake a specific peer, `@#<channel>` to wake channel subscribers, or `@all` to wake everyone.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Markdown message text to post on the board." },
        channel: {
          type: "string",
          description: "Target channel name without '#' (defaults to 'main')."
        }
      },
      required: ["text"],
      additionalProperties: false
    }
  },
  {
    name: "board_read",
    description: "Read messages visible to you on the shared swarm board and advance your unread cursor (`last_read_seq`).",
    inputSchema: {
      type: "object",
      properties: {
        since_seq: { type: "number", description: "Only return messages with seq > since_seq." },
        channel: { type: "string", description: "Filter to a single channel (e.g. 'main' or 'api')." },
        unread_only: { type: "boolean", description: "Only return messages you have not read yet." },
        limit: { type: "number", description: "Maximum messages to return (default 100, max 500)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "board_wait",
    description: "Wait on the shared swarm board until a peer wakes you (`wake_mode: 'mentions'` wakes on `@you` / `@all` / `@#subscribed-channel`; `'anything'` wakes on any new visible post). Set `park: true` when your current turn is finished and you want to sleep at 0 tokens until mentioned.",
    inputSchema: {
      type: "object",
      properties: {
        wake_mode: {
          type: "string",
          enum: ["mentions", "anything"],
          description: "What wakes you from waiting (default: 'mentions')."
        },
        since_seq: {
          type: "number",
          description: "Baseline sequence number to wait after (defaults to your current last_read_seq)."
        },
        timeout_ms: {
          type: "number",
          description: "Maximum milliseconds to block waiting in-turn before returning (default 30000, max 180000; 0 parks immediately)."
        },
        park: {
          type: "boolean",
          description: "If true, marks you waiting and returns immediately so your process can exit at 0 tokens."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "swarm",
    description: "Inspect or manage the swarm roster and channels: `status` lists every member and channel; `models` lists configured models; `add` spawns helper worker(s) with a public brief; `model` switches a waiting worker's model; `kill` permanently ends a helper you added; `channel` creates, archives, subscribes, or unsubscribes channels.",
    inputSchema: {
      type: "object",
      properties: {
        all: { type: "boolean", description: "Include all configured models." },
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "channel"],
          description: "Swarm roster or channel management action."
        },
        name: { type: "string", description: "Worker roster name for add, model, or kill." },
        brief: { type: "string", description: "Public assignment brief for add." },
        model: { type: "string", description: "Model alias or name from `models` for add or model." },
        n: { type: "number", description: "Number of homogeneous copies (<name>-1..<name>-n) for add." },
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "Per-worker shard targets (<name>-1..<name>-k) for add."
        },
        workspace: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          description: "Workspace isolation mode for add (default 'inherit')."
        },
        fork: {
          type: "string",
          description: "Existing member name (or 'coordinator') whose conversation history to fork for add."
        },
        channel_op: {
          type: "string",
          enum: ["create", "archive", "subscribe", "unsubscribe"],
          description: "Channel operation when action is 'channel'."
        },
        channel: { type: "string", description: "Channel name (without '#') when action is 'channel'." },
        topic: { type: "string", description: "Optional channel topic when creating a channel." },
        members: {
          type: "array",
          items: { type: "string" },
          description: "Members to subscribe or unsubscribe when action is 'channel'."
        }
      },
      required: ["action"],
      additionalProperties: false
    }
  }
];
async function runSwarmMcpStdio(opts) {
  const cfg = loadConfig();
  const handleCallTool = async (name, args) => {
    if (name === "board_post") {
      const res = boardPost({
        swarmDir: opts.swarmDir,
        agent: opts.agent,
        text: typeof args.text === "string" ? args.text : "",
        channel: typeof args.channel === "string" ? args.channel : void 0
      });
      if (res.woke_members.length > 0 && opts.onWakeNeeded) {
        await opts.onWakeNeeded();
      }
      return res;
    }
    if (name === "board_read") {
      return boardRead({
        swarmDir: opts.swarmDir,
        agent: opts.agent,
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : void 0,
        channel: typeof args.channel === "string" ? args.channel : void 0,
        unreadOnly: typeof args.unread_only === "boolean" ? args.unread_only : void 0,
        limit: typeof args.limit === "number" ? args.limit : void 0
      });
    }
    if (name === "board_wait") {
      return boardWait({
        swarmDir: opts.swarmDir,
        agent: opts.agent,
        wakeMode: args.wake_mode === "anything" ? "anything" : "mentions",
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : void 0,
        timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : void 0,
        park: typeof args.park === "boolean" ? args.park : void 0
      });
    }
    if (name === "swarm") {
      const action = String(args.action ?? "");
      if (action === "title") throw new Error("Unknown worker action");
      const res = swarmManage({
        cfg,
        swarmDir: opts.swarmDir,
        caller: opts.agent,
        action,
        all: args.all === true,
        name: typeof args.name === "string" ? args.name : void 0,
        brief: typeof args.brief === "string" ? args.brief : void 0,
        model: typeof args.model === "string" ? args.model : void 0,
        n: typeof args.n === "number" ? args.n : void 0,
        tasks: Array.isArray(args.tasks) ? args.tasks.map((t) => String(t)) : void 0,
        workspaceMode: typeof args.workspace === "string" ? args.workspace : void 0,
        fork: typeof args.fork === "string" ? args.fork : void 0,
        channelOp: typeof args.channel_op === "string" ? args.channel_op : void 0,
        channel: typeof args.channel === "string" ? args.channel : void 0,
        topic: typeof args.topic === "string" ? args.topic : void 0,
        members: Array.isArray(args.members) ? args.members.map((m) => String(m)) : void 0
      });
      if ((action === "add" || action === "model") && opts.onWakeNeeded) {
        await opts.onWakeNeeded();
      }
      return res;
    }
    throw new Error(`Unknown tool "${name}"`);
  };
  async function handleFrame(body, framed) {
    function send(payload) {
      const json = JSON.stringify(payload);
      process.stdout.write(framed ? `Content-Length: ${Buffer.byteLength(json)}\r
\r
${json}` : json + "\n");
    }
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      send({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const { id, method, params } = msg;
    if (!method) return;
    if (id === void 0) return;
    try {
      if (method === "initialize") {
        const clientVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "swarm_board", version: ENGINE_VERSION }
          }
        });
        return;
      }
      if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }
      if (method === "tools/call") {
        const toolName = String(params?.name ?? "");
        const rawArgs = params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
        try {
          const out = await handleCallTool(toolName, rawArgs);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              structuredContent: out,
              isError: false
            }
          });
        } catch (toolErr) {
          const message = toolErr instanceof Error ? toolErr.message : String(toolErr);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
              isError: true
            }
          });
        }
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message }
      });
    }
  }
  let buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      const newline = buffer.indexOf(10);
      if (newline < 0) break;
      const first = buffer.toString("utf8", 0, newline).trim();
      const length = /^Content-Length:\s*(\d+)$/i.exec(first);
      if (length) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) break;
        const start = headerEnd + 4;
        const end = start + Number(length[1]);
        if (buffer.length < end) break;
        await handleFrame(buffer.toString("utf8", start, end), true);
        buffer = buffer.subarray(end);
      } else {
        if (first) await handleFrame(first, false);
        buffer = buffer.subarray(newline + 1);
      }
    }
  }
  return 0;
}

// src/main.ts
async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { values: v } = (0, import_node_util2.parseArgs)({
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
      json: { type: "boolean" }
    }
  });
  function required(key) {
    const value = v[key];
    if (typeof value !== "string" || !value) throw new Error("Missing --" + key);
    return value;
  }
  function number(key) {
    if (v[key] === void 0) return;
    const n = Number(v[key]);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid --" + key);
    return n;
  }
  function payload() {
    const p = JSON.parse((0, import_node_fs9.readFileSync)(required("payload-file"), "utf8"));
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
  const swarmDir = (0, import_node_path9.resolve)(required("swarm-dir"));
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
        }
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
        unreadOnly: v["unread-only"]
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
main().then((out) => {
  if (out !== void 0) console.log(JSON.stringify(out));
}).catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exitCode = 1;
});
