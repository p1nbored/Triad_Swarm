"use strict";

// src/cli.ts
var import_node_child_process5 = require("node:child_process");
var import_node_fs16 = require("node:fs");
var import_node_path17 = require("node:path");

// src/beads_state.ts
var import_node_fs2 = require("node:fs");
var import_node_path2 = require("node:path");

// src/fsx.ts
var import_node_fs = require("node:fs");
var import_node_path = require("node:path");
var tmpCounter = 0;
function ensureDir(dir) {
  (0, import_node_fs.mkdirSync)(dir, { recursive: true });
  return dir;
}
function atomicWriteFile(target, data) {
  ensureDir((0, import_node_path.dirname)(target));
  tmpCounter += 1;
  const tmp = (0, import_node_path.join)((0, import_node_path.dirname)(target), `${(0, import_node_path.basename)(target)}.tmp.${process.pid}.${tmpCounter}`);
  try {
    (0, import_node_fs.writeFileSync)(tmp, data, "utf8");
    (0, import_node_fs.renameSync)(tmp, target);
  } catch (err) {
    (0, import_node_fs.rmSync)(tmp, { force: true });
    throw err;
  }
}
function atomicWriteJson(target, value) {
  atomicWriteFile(target, JSON.stringify(value, null, 2) + "\n");
}
function readJson(file) {
  try {
    return JSON.parse((0, import_node_fs.readFileSync)(file, "utf8"));
  } catch {
    return null;
  }
}
function readText(file) {
  try {
    return (0, import_node_fs.readFileSync)(file, "utf8");
  } catch {
    return null;
  }
}
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
function sleep(ms) {
  return new Promise((resolve9) => setTimeout(resolve9, ms));
}
var sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}
function withFileLock(lockDir, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 5e3;
  const staleMs = opts.staleMs ?? 1e4;
  const deadline = Date.now() + timeoutMs;
  ensureDir((0, import_node_path.dirname)(lockDir));
  for (; ; ) {
    try {
      (0, import_node_fs.mkdirSync)(lockDir);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - (0, import_node_fs.statSync)(lockDir).mtimeMs > staleMs) {
          (0, import_node_fs.rmdirSync)(lockDir);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for lock ${lockDir}`);
      }
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }
  try {
    return fn();
  } finally {
    try {
      (0, import_node_fs.rmdirSync)(lockDir);
    } catch {
    }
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

// src/beads_state.ts
function initialMissionState(objective) {
  return {
    schema_version: 1,
    status: "running",
    objective,
    frozen_contracts: [],
    completed_slices: [],
    active_failures: [],
    review_round: 0,
    repair_rounds_used: 0,
    locked_r1_issues: [],
    next_decision_required: "triage_and_dispatch",
    steering_notes: [],
    artifacts: {}
  };
}
function strings(value) {
  return Array.isArray(value) ? value.filter((v) => v !== null && v !== void 0).map(String) : [];
}
function lockedIssues(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  value.forEach((raw, i) => {
    if (!raw || typeof raw !== "object") return;
    const issue = raw;
    if (typeof issue.title !== "string") return;
    out.push({
      id: typeof issue.id === "string" ? issue.id : `R1-${i + 1}`,
      severity: issue.severity === "P0_CRITICAL" ? "P0_CRITICAL" : "P1_BLOCKING",
      title: issue.title,
      file: issue.file ?? null,
      line: typeof issue.line === "number" ? issue.line : null,
      repro_scenario: issue.repro_scenario ?? null,
      suggestion: issue.suggestion ?? null,
      reviewer: issue.reviewer,
      status: issue.status ?? "open",
      locked_r1: true
    });
  });
  return out;
}
var BeadsStore = class {
  constructor(runDir, schemas) {
    this.schemas = schemas;
    this.dir = ensureDir((0, import_node_path2.join)(runDir, "beads"));
    this.stateFile = (0, import_node_path2.join)(this.dir, "mission_state.json");
  }
  dir;
  stateFile;
  /**
   * Reads mission_state.json, tolerating the minimal card agy-server
   * bootstraps (seven fields, no status) as well as a card left by an earlier
   * supervisor process.
   */
  load(fallbackObjective = "") {
    const raw = readJson(this.stateFile);
    const base = initialMissionState(fallbackObjective);
    if (!raw || typeof raw !== "object") return base;
    const known = {};
    const allowed = Object.keys(this.schemas.get("bead_handoff").properties ?? {});
    for (const key of allowed) {
      if (key in raw) known[key] = raw[key];
    }
    return {
      ...base,
      ...known,
      schema_version: 1,
      objective: typeof raw.objective === "string" && raw.objective ? raw.objective : fallbackObjective,
      frozen_contracts: strings(raw.frozen_contracts),
      completed_slices: strings(raw.completed_slices),
      active_failures: strings(raw.active_failures),
      review_round: typeof raw.review_round === "number" ? raw.review_round : 0,
      repair_rounds_used: typeof raw.repair_rounds_used === "number" ? raw.repair_rounds_used : 0,
      locked_r1_issues: lockedIssues(raw.locked_r1_issues),
      next_decision_required: typeof raw.next_decision_required === "string" && raw.next_decision_required ? raw.next_decision_required : "triage_and_dispatch",
      steering_notes: strings(raw.steering_notes),
      artifacts: raw.artifacts && typeof raw.artifacts === "object" ? { ...raw.artifacts } : {}
    };
  }
  exists() {
    return readJson(this.stateFile) !== null;
  }
  save(state) {
    const next = { ...state, schema_version: 1, updated_at: nowIso() };
    this.schemas.assert("bead_handoff", next);
    atomicWriteJson(this.stateFile, next);
    return next;
  }
  /** Immutable per-step card: beads/handoff_<nnn>_<step>.json. */
  writeHandoff(state, step) {
    const index = this.handoffs().length + 1;
    const card2 = { ...state, schema_version: 1, step, step_index: index, updated_at: nowIso() };
    this.schemas.assert("bead_handoff", card2);
    const file = (0, import_node_path2.join)(this.dir, `handoff_${String(index).padStart(3, "0")}_${step}.json`);
    atomicWriteJson(file, card2);
    return file;
  }
  handoffs() {
    return (0, import_node_fs2.readdirSync)(this.dir).filter((f) => /^handoff_.+\.json$/.test(f)).sort();
  }
};
var ContextBudget = class {
  constructor(cfg) {
    this.cfg = cfg;
    this.maxUtilization = Math.min(cfg.models.context_budget.max_utilization, 0.15);
    this.bytesPerToken = cfg.models.context_budget.bytes_per_token;
  }
  maxUtilization;
  bytesPerToken;
  estimateTokens(text) {
    return Math.ceil(Buffer.byteLength(text, "utf8") / this.bytesPerToken);
  }
  maxPromptBytes(model) {
    const window = this.cfg.models.models[model].context_window_tokens;
    return Math.floor(window * this.maxUtilization * this.bytesPerToken);
  }
  utilization(model, text) {
    return this.estimateTokens(text) / this.cfg.models.models[model].context_window_tokens;
  }
  /**
   * Joins sections into one prompt that fits the model's budget. Throws if the
   * untrimmable remainder alone is too large, because silently overrunning the
   * budget would defeat the point of the Ralph Loop.
   */
  fit(model, sections) {
    const limit = this.maxPromptBytes(model);
    const parts = sections.filter((s) => s.body.trim().length > 0).map((s) => ({ ...s }));
    const render = () => parts.map((s) => s.title ? `## ${s.title}
${s.body.trim()}` : s.body.trim()).join("\n\n") + "\n";
    const trimmed = [];
    let prompt = render();
    const order = parts.map((section, index) => ({ section, index })).filter(({ section }) => (section.priority ?? 0) > 0).sort((a, b) => (b.section.priority ?? 0) - (a.section.priority ?? 0));
    for (const { section } of order) {
      const over = Buffer.byteLength(prompt, "utf8") - limit;
      if (over <= 0) break;
      const size = Buffer.byteLength(section.body, "utf8");
      const floor = Math.min(size, section.minBytes ?? 600);
      const target = Math.max(floor, size - over - 200);
      if (target >= size) continue;
      section.body = trimBytes(section.body, target, Boolean(section.keepTail));
      trimmed.push(section.title ?? "(untitled)");
      prompt = render();
    }
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > limit) {
      throw new Error(
        `Prompt for ${model} needs ${bytes} bytes but the 15% context budget allows ${limit}; shrink the handoff card.`
      );
    }
    return {
      prompt,
      bytes,
      estimatedTokens: this.estimateTokens(prompt),
      utilization: this.utilization(model, prompt),
      trimmed
    };
  }
};
function trimBytes(text, targetBytes, keepTail) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= targetBytes) return text;
  const dropped = buf.length - targetBytes;
  const note = `[\u2026 ${dropped} bytes omitted to stay under the 15% context budget \u2026]`;
  return keepTail ? `${note}
${buf.subarray(buf.length - targetBytes).toString("utf8")}` : `${buf.subarray(0, targetBytes).toString("utf8")}
${note}`;
}

// src/board_store.ts
var import_node_fs3 = require("node:fs");
var import_node_path3 = require("node:path");

// src/channels.ts
var MAIN_CHANNEL = "main";
var ALL_CHANNELS = "*";
var NAME_RUNE = /[\p{L}\p{Nd}_-]/u;
var CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
var RESERVED_CHANNELS = /* @__PURE__ */ new Set(["main", "all", "here"]);
var ALL_CHANNELS_BY_ROLE = /* @__PURE__ */ new Set(["coordinator", "liaison", "narrator", "monitor"]);
var ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/i;
function prevRune(str, index) {
  if (index <= 0) return "";
  const chars = [...str.slice(Math.max(0, index - 2), index)];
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
function mentionsMember(text, memberName2) {
  const lower = String(text || "").toLowerCase();
  return isNamedInText(lower, memberName2.toLowerCase()) || namedToken(lower, "all");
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
function effectiveChannels(role, storedSet, memberName2) {
  if (Array.isArray(storedSet)) return storedSet;
  if (role && ALL_CHANNELS_BY_ROLE.has(role)) return [ALL_CHANNELS];
  if ((!role || role === "worker") && ROLE_WORKER_NAME.test(memberName2)) return [ALL_CHANNELS];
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
function channelsAtEachMessage(memberName2, currentStored, msgs) {
  let set = Array.isArray(currentStored) ? currentStored : null;
  const first = msgs.find((m) => touchesMember(m, memberName2));
  if (first) set = storedSetFromMap(controlOfMessage(first)?.prev, memberName2);
  return msgs.map((m) => {
    if (touchesMember(m, memberName2)) {
      set = storedSetFromMap(controlOfMessage(m)?.next, memberName2);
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
function mentionsMemberInContext(text, memberName2, effSet, isActiveChannel) {
  if (mentionsMember(text, memberName2)) return true;
  if (!isActiveChannel) return false;
  const seesAll = effSet.includes(ALL_CHANNELS);
  return extractChannelMentions(text).some(
    (ch) => ch !== MAIN_CHANNEL && (seesAll || effSet.includes(ch)) && isActiveChannel(ch)
  );
}
function memberSeesMessage(memberName2, effSet, msg, isActiveChannel) {
  const ch = channelOfMessage(msg);
  if (ch === MAIN_CHANNEL || msg.agent === memberName2) return true;
  if (effSet.includes(ALL_CHANNELS) || effSet.includes(ch)) return true;
  return mentionsMemberInContext(msg.text, memberName2, effSet, isActiveChannel);
}
function countsAsUnread(msg) {
  return !controlOfMessage(msg) && msg.kind !== "control";
}
function computeMemberBoardView(memberName2, member, msgs, registry = buildChannelRegistry(msgs)) {
  const sets = channelsAtEachMessage(memberName2, member.channels, msgs);
  const active = activeChannelsAtEachMessage(registry, msgs);
  const lastRead = member.last_read_seq ?? 0;
  const visible = [];
  const unread = [];
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i];
    const eff = effectiveChannels(member.role, sets[i], memberName2);
    if (!memberSeesMessage(memberName2, eff, m, active[i])) continue;
    visible.push(m);
    if (m.seq > lastRead && countsAsUnread(m) && m.agent !== memberName2) {
      unread.push(m);
    }
  }
  return { visible, unread, unreadCount: unread.length, registry };
}
function messageWakesMember(memberName2, member, msg, registry) {
  if (member.status === "killed") return false;
  if (msg.agent === memberName2) return false;
  if (!countsAsUnread(msg) || msg.kind === "system") return false;
  const eff = effectiveChannels(member.role, member.channels, memberName2);
  const isActive = (ch) => {
    const found = registry.find((r) => r.name === ch);
    return Boolean(found && !found.archived);
  };
  if (member.wake_mode === "anything") {
    return memberSeesMessage(memberName2, eff, msg, isActive);
  }
  return mentionsMemberInContext(msg.text, memberName2, eff, isActive);
}

// src/board_store.ts
var MAX_POST_CHARS = 6e3;
var TAIL_WINDOW = 64 * 1024;
var MENTION_RE = /(?:^|[^\w@/])@([A-Za-z][A-Za-z0-9_-]*)/g;
var REF_RE = /(?:^|[^\w&])#(\d{1,7})\b/g;
function extractMentions(text) {
  return Array.from(new Set(Array.from(text.matchAll(MENTION_RE), (m) => m[1])));
}
function extractRefs(text) {
  return Array.from(new Set(Array.from(text.matchAll(REF_RE), (m) => Number(m[1]))));
}
function parseBoardLine(line, fallbackSeq) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    return {
      seq: typeof obj.seq === "number" && Number.isFinite(obj.seq) ? obj.seq : fallbackSeq,
      ts: typeof obj.ts === "string" ? obj.ts : nowIso(),
      agent: typeof obj.agent === "string" ? obj.agent : "system",
      role: typeof obj.role === "string" ? obj.role : void 0,
      model: typeof obj.model === "string" ? obj.model : void 0,
      text: typeof obj.text === "string" ? obj.text : String(obj.message ?? ""),
      mentions: Array.isArray(obj.mentions) ? obj.mentions.filter((m) => typeof m === "string") : [],
      ...Array.isArray(obj.channel_mentions) ? { channel_mentions: obj.channel_mentions.filter((m) => typeof m === "string") } : {},
      ...typeof obj.all === "boolean" ? { all: obj.all } : {},
      refs: Array.isArray(obj.refs) ? obj.refs.filter((r) => typeof r === "number") : [],
      channel: typeof obj.channel === "string" && obj.channel ? obj.channel : "main",
      kind: obj.kind,
      ...obj.control && typeof obj.control === "object" ? { control: obj.control } : {}
    };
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
  /**
   * Appends one post. The sequence number is taken from the file's real tail
   * while holding the lock, so several engine processes (supervisor,
   * `intervene`) and agy-server's own appends cannot hand out duplicates.
   */
  append(input) {
    return withFileLock(this.lockDir, () => {
      const { lastSeq, endsWithNewline } = this.tailInfo();
      const text = truncate(input.text, MAX_POST_CHARS);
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
      const parsed = parseBoardLine(lines[i], -1);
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
  readFrom(offset, afterSeq) {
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
      const parsed = parseBoardLine(line, seq + 1);
      if (!parsed) continue;
      seq = Math.max(seq, parsed.seq);
      messages.push(parsed);
    }
    return { messages, nextOffset: offset + lastNewline + 1, lastSeq: seq };
  }
};
var CursorTracker = class {
  file;
  state;
  constructor(runDir) {
    this.file = (0, import_node_path3.join)(runDir, "cursors.json");
    const disk = readJson(this.file);
    this.state = {
      write_seq: disk?.write_seq ?? 0,
      ingest_seq: disk?.ingest_seq ?? 0,
      ingest_offset: disk?.ingest_offset ?? 0,
      view_seq: disk?.view_seq ?? 0,
      member_read: { ...disk?.member_read ?? {} }
    };
  }
  get() {
    return { ...this.state, member_read: { ...this.state.member_read } };
  }
  noteWrite(seq) {
    if (seq > this.state.write_seq) this.state.write_seq = seq;
  }
  noteView(seq) {
    if (seq > this.state.view_seq) this.state.view_seq = seq;
  }
  markRead(member, seq) {
    if (seq > (this.state.member_read[member] ?? 0)) this.state.member_read[member] = seq;
  }
  /** Pulls posts appended since the last call, whoever wrote them. */
  ingest(board) {
    const res = board.readFrom(this.state.ingest_offset, this.state.ingest_seq);
    this.state.ingest_offset = res.nextOffset;
    this.state.ingest_seq = res.lastSeq;
    return res.messages;
  }
  save() {
    atomicWriteJson(this.file, this.state);
  }
};
var FLUSH_INTERVAL_MS = 200;
var ThrottledEmitter = class {
  timer = null;
  lastFlush = 0;
  touch() {
    const wait = FLUSH_INTERVAL_MS - (Date.now() - this.lastFlush);
    if (wait <= 0) {
      this.flushNow();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flushNow(), wait);
      this.timer.unref();
    }
  }
  flushNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.lastFlush = Date.now();
    this.write();
  }
};
function inferProvider(model) {
  if (/astra|gpt|codex/i.test(model)) return "codex";
  if (/gemini|antigravity|host|flash/i.test(model)) return "antigravity";
  return "claude";
}
var MembersEmitter = class extends ThrottledEmitter {
  file;
  lockDir;
  doc;
  dirtyMeta = /* @__PURE__ */ new Set();
  dirtyFields = /* @__PURE__ */ new Map();
  constructor(runDir, seed) {
    super();
    this.file = (0, import_node_path3.join)(runDir, "members.json");
    this.lockDir = (0, import_node_path3.join)(runDir, "members.json.lock");
    const disk = readJson(this.file);
    this.doc = {
      title: typeof disk?.title === "string" && disk.title ? disk.title : seed.title,
      tier: seed.tier,
      phase: disk?.phase && typeof disk.phase === "object" ? { ...seed.phase, ...disk.phase } : seed.phase,
      ...Array.isArray(disk?.channels) ? { channels: disk.channels } : {},
      members: {}
    };
    this.dirtyMeta.add("tier");
    if (disk?.members && typeof disk.members === "object" && !Array.isArray(disk.members)) {
      for (const [name, raw] of Object.entries(disk.members)) {
        if (raw && typeof raw === "object") this.doc.members[name] = this.normalize(raw);
      }
    }
  }
  /** Pulls external member mutations (from worker MCP servers or CLI `board` ops) into memory. */
  reload() {
    const disk = readJson(this.file);
    if (!disk || typeof disk !== "object") return this.doc;
    if (!this.dirtyMeta.has("title") && typeof disk.title === "string" && disk.title) this.doc.title = disk.title;
    if (!this.dirtyMeta.has("tier") && typeof disk.tier === "string") this.doc.tier = disk.tier;
    if (!this.dirtyMeta.has("phase") && disk.phase && typeof disk.phase === "object") {
      this.doc.phase = { ...this.doc.phase, ...disk.phase };
    }
    if (!this.dirtyMeta.has("channels") && Array.isArray(disk.channels)) this.doc.channels = disk.channels;
    if (disk.members && typeof disk.members === "object" && !Array.isArray(disk.members)) {
      for (const [name, raw] of Object.entries(disk.members)) {
        if (!raw || typeof raw !== "object") continue;
        const fromDisk = this.normalize(raw);
        const dirty = this.dirtyFields.get(name);
        const local = this.doc.members[name];
        if (!local || !dirty || dirty.size === 0) {
          this.doc.members[name] = fromDisk;
        } else {
          const merged = { ...fromDisk };
          for (const key of dirty) {
            merged[key] = local[key];
          }
          merged.last_read_seq = Math.max(fromDisk.last_read_seq, local.last_read_seq);
          if (fromDisk.last_nudged_seq !== void 0 || local.last_nudged_seq !== void 0) {
            merged.last_nudged_seq = Math.max(fromDisk.last_nudged_seq ?? 0, local.last_nudged_seq ?? 0);
          }
          if (fromDisk.killed || fromDisk.status === "killed") {
            merged.status = "killed";
            merged.killed = true;
          }
          this.doc.members[name] = this.normalize(merged);
        }
      }
    }
    return this.doc;
  }
  normalize(raw) {
    const model = typeof raw.model === "string" ? raw.model : "claude-fable";
    const status = raw.status ?? "waiting";
    return {
      role: typeof raw.role === "string" ? raw.role : "worker",
      model,
      provider: typeof raw.provider === "string" ? raw.provider : inferProvider(model),
      status,
      activity: typeof raw.activity === "string" ? raw.activity : "",
      steps: typeof raw.steps === "number" ? raw.steps : 0,
      last_read_seq: typeof raw.last_read_seq === "number" ? raw.last_read_seq : 0,
      ...typeof raw.last_nudged_seq === "number" ? { last_nudged_seq: raw.last_nudged_seq } : {},
      ...raw.wake_mode ? { wake_mode: raw.wake_mode } : {},
      ...raw.wait_since !== void 0 ? { wait_since: raw.wait_since } : {},
      ...raw.channels !== void 0 ? { channels: raw.channels } : {},
      ...raw.added_by ? { added_by: raw.added_by } : {},
      ...raw.workspace_mode ? { workspace_mode: raw.workspace_mode } : {},
      ...raw.worktree_path !== void 0 ? { worktree_path: raw.worktree_path } : {},
      ...raw.brief ? { brief: raw.brief } : {},
      ...raw.killed || status === "killed" ? { killed: true } : {},
      updated_at: typeof raw.updated_at === "string" ? raw.updated_at : nowIso()
    };
  }
  snapshot() {
    return JSON.parse(JSON.stringify(this.doc));
  }
  has(name) {
    return name in this.doc.members;
  }
  get(name) {
    return this.doc.members[name];
  }
  names() {
    return Object.keys(this.doc.members);
  }
  setMeta(meta) {
    if (meta.title) {
      this.doc.title = meta.title;
      this.dirtyMeta.add("title");
    }
    if (meta.tier) {
      this.doc.tier = meta.tier;
      this.dirtyMeta.add("tier");
    }
    if (meta.phase) {
      this.doc.phase = meta.phase;
      this.dirtyMeta.add("phase");
    }
    if (meta.channels) {
      this.doc.channels = meta.channels;
      this.dirtyMeta.add("channels");
    }
    this.touch();
  }
  upsert(name, patch) {
    const existed = name in this.doc.members;
    const next = this.normalize({ ...this.doc.members[name], ...patch, updated_at: nowIso() });
    if (patch.activity !== void 0) next.activity = truncate(patch.activity.replace(/\s+/g, " ").trim(), 160);
    this.doc.members[name] = next;
    let dirty = this.dirtyFields.get(name);
    if (!dirty) {
      dirty = /* @__PURE__ */ new Set();
      this.dirtyFields.set(name, dirty);
    }
    for (const key of existed ? [...Object.keys(patch), "updated_at"] : Object.keys(next)) {
      dirty.add(key);
    }
    this.touch();
    return next;
  }
  /** One observable unit of agent work: a tool call, a command, a subagent line. */
  step(name, activity) {
    const current = this.doc.members[name];
    this.upsert(name, { activity, steps: (current?.steps ?? 0) + 1, status: "working" });
  }
  /** Marks every still-active member, e.g. when the mission is aborted. */
  settleAll(status, activity, only = ["working", "waiting", "paused"]) {
    this.reload();
    for (const [name, member] of Object.entries(this.doc.members)) {
      if (only.includes(member.status)) this.upsert(name, { status, activity });
    }
  }
  write() {
    withFileLock(this.lockDir, () => {
      this.reload();
      this.dirtyMeta.clear();
      this.dirtyFields.clear();
      atomicWriteJson(this.file, this.doc);
    });
  }
};
function emptyView(seed) {
  return {
    version: 1,
    as_of_seq: 0,
    headline: seed.headline,
    summary: seed.summary,
    tier: seed.tier,
    phase: seed.phase,
    attention: [],
    workstreams: [],
    screenshots: [],
    proposals: null,
    reviews: null,
    ratchet: null
  };
}
function shrinkStrings(node, max) {
  if (typeof node === "string") return truncate(node, max);
  if (Array.isArray(node)) return node.map((item) => shrinkStrings(item, max));
  if (node && typeof node === "object") {
    const out = {};
    for (const [key, value] of Object.entries(node)) out[key] = shrinkStrings(value, max);
    return out;
  }
  return node;
}
function fitView(view, maxBytes) {
  const render = (doc2) => JSON.stringify(doc2, null, 2) + "\n";
  let doc = view;
  let json = render(doc);
  const passes2 = [
    (d) => shrinkStrings(d, 1200),
    (d) => ({
      ...d,
      screenshots: d.screenshots.slice(-24),
      attention: d.attention.slice(-20),
      reviews: d.reviews ? { ...d.reviews, findings: d.reviews.findings.slice(0, 40) } : null
    }),
    (d) => ({ ...shrinkStrings(d, 400), workstreams: d.workstreams.map((w) => ({ ...w, files: w.files.slice(0, 20) })) }),
    (d) => ({
      ...shrinkStrings(d, 160),
      screenshots: d.screenshots.slice(-8),
      attention: d.attention.slice(-8),
      workstreams: d.workstreams.slice(0, 24).map((w) => ({ ...w, files: w.files.slice(0, 6) })),
      reviews: d.reviews ? { ...shrinkStrings(d.reviews, 160), findings: d.reviews.findings.slice(0, 12) } : null
    }),
    (d) => ({ ...shrinkStrings(d, 80), screenshots: [], proposals: null })
  ];
  for (const pass of passes2) {
    if (Buffer.byteLength(json, "utf8") <= maxBytes) break;
    doc = pass(doc);
    json = render(doc);
  }
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    throw new Error(`view.json cannot be reduced below ${maxBytes} bytes`);
  }
  return { doc, json };
}
var ViewEmitter = class extends ThrottledEmitter {
  constructor(runDir, seed, maxBytes, cursors) {
    super();
    this.maxBytes = maxBytes;
    this.cursors = cursors;
    this.file = (0, import_node_path3.join)(runDir, "view.json");
    const disk = readJson(this.file);
    this.doc = { ...emptyView(seed), ...disk && typeof disk === "object" ? disk : {} };
    this.doc.tier = seed.tier;
    for (const key of ["attention", "workstreams", "screenshots"]) {
      if (!Array.isArray(this.doc[key])) this.doc[key] = [];
    }
  }
  file;
  doc;
  snapshot() {
    return JSON.parse(JSON.stringify(this.doc));
  }
  mutate(fn) {
    fn(this.doc);
    this.touch();
  }
  setSeq(seq) {
    if (seq > this.doc.as_of_seq) {
      this.doc.as_of_seq = seq;
      this.touch();
    }
  }
  raise(alert) {
    this.mutate((view) => {
      view.attention = view.attention.filter((a) => a.id !== alert.id);
      view.attention.push({ ...alert, ts: alert.ts ?? nowIso() });
    });
  }
  clear(alertId) {
    if (this.doc.attention.some((a) => a.id === alertId)) {
      this.mutate((view) => {
        view.attention = view.attention.filter((a) => a.id !== alertId);
      });
    }
  }
  upsertWorkstream(card2) {
    this.mutate((view) => {
      const existing = view.workstreams.find((w) => w.id === card2.id);
      if (existing) Object.assign(existing, card2);
      else view.workstreams.push({ title: card2.id, status: "queued", files: [], refs: [], ...card2 });
    });
  }
  write() {
    const disk = readJson(this.file);
    if (this.doc.ratchet && disk?.ratchet?.adopted && disk.ratchet.rule === this.doc.ratchet.rule) {
      this.doc.ratchet.adopted = true;
      this.doc.ratchet.adopted_at = disk.ratchet.adopted_at;
    }
    const { json } = fitView(this.doc, this.maxBytes);
    ensureDir((0, import_node_path3.join)(this.file, ".."));
    atomicWriteJson(this.file, JSON.parse(json));
    this.cursors?.noteView(this.doc.as_of_seq);
  }
};
var QUOTA_RE = /\b429\b|rate[\s_-]?limit|usage limit|hit your (?:[a-z]+ )?limit|temporarily limiting requests|quota (?:exceeded|exhausted|reached)|too many requests|limit reached|overloaded_error|resource[_ ]exhausted|insufficient_quota|try again (?:in|at)/i;
var UNIT_MS = { s: 1e3, m: 6e4, h: 36e5 };
function parseResumeAt(text, now = /* @__PURE__ */ new Date()) {
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1e3);
  const retryAfter = /retry[- ]after[:=\s]+(\d+)/i.exec(text);
  if (retryAfter) return new Date(now.getTime() + Number(retryAfter[1]) * 1e3);
  const relative2 = /\bin\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (relative2) {
    let total = 0;
    for (const part of relative2[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) {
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

// src/config.ts
var import_node_fs5 = require("node:fs");
var import_node_path5 = require("node:path");

// src/schema.ts
var import_node_fs4 = require("node:fs");
var import_node_path4 = require("node:path");
var ANNOTATIONS = /* @__PURE__ */ new Set(["$schema", "$id", "$comment", "title", "description", "default", "examples"]);
var SUBSCHEMA = /* @__PURE__ */ new Set(["items", "contains", "not", "if", "then", "else"]);
var SUBSCHEMA_LIST = /* @__PURE__ */ new Set(["allOf", "anyOf", "oneOf"]);
var SUBSCHEMA_MAP = /* @__PURE__ */ new Set(["properties", "$defs"]);
var ASSERTIONS = /* @__PURE__ */ new Set([
  "type",
  "enum",
  "const",
  "required",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "$ref"
]);
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertSupported(schema, where) {
  if (typeof schema === "boolean") return;
  if (!isObject(schema)) throw new Error(`Schema at ${where} must be an object or boolean`);
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key) || ASSERTIONS.has(key)) continue;
    if (SUBSCHEMA.has(key)) {
      assertSupported(value, `${where}/${key}`);
    } else if (SUBSCHEMA_LIST.has(key)) {
      if (!Array.isArray(value)) throw new Error(`${where}/${key} must be an array`);
      value.forEach((sub, i) => assertSupported(sub, `${where}/${key}/${i}`));
    } else if (SUBSCHEMA_MAP.has(key)) {
      if (!isObject(value)) throw new Error(`${where}/${key} must be an object`);
      for (const [name, sub] of Object.entries(value)) assertSupported(sub, `${where}/${key}/${name}`);
    } else if (key === "additionalProperties") {
      assertSupported(value, `${where}/${key}`);
    } else {
      throw new Error(`Unsupported JSON Schema keyword "${key}" at ${where}`);
    }
  }
}
function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}
function matchesType(value, type) {
  const actual = typeOf(value);
  return actual === type || type === "number" && actual === "integer";
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}
function resolveRef(root, ref) {
  if (!ref.startsWith("#/")) throw new Error(`Only local $ref is supported, got "${ref}"`);
  let node = root;
  for (const part of ref.slice(2).split("/")) {
    if (!isObject(node) || !(part in node)) throw new Error(`Unresolvable $ref "${ref}"`);
    node = node[part];
  }
  return node;
}
function check(schema, value, path, root, out) {
  if (schema === true) return;
  if (schema === false) {
    out.push({ path, message: "is not allowed" });
    return;
  }
  const s = schema;
  if (typeof s.$ref === "string") check(resolveRef(root, s.$ref), value, path, root, out);
  if (s.type !== void 0) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => matchesType(value, t))) {
      out.push({ path, message: `must be ${types.join(" or ")}, got ${typeOf(value)}` });
      return;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((option) => deepEqual(option, value))) {
    out.push({ path, message: `must be one of ${JSON.stringify(s.enum)}` });
  }
  if ("const" in s && !deepEqual(s.const, value)) {
    out.push({ path, message: `must equal ${JSON.stringify(s.const)}` });
  }
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && value.length < s.minLength) {
      out.push({ path, message: `must be at least ${s.minLength} characters` });
    }
    if (typeof s.maxLength === "number" && value.length > s.maxLength) {
      out.push({ path, message: `must be at most ${s.maxLength} characters` });
    }
    if (typeof s.pattern === "string" && !new RegExp(s.pattern).test(value)) {
      out.push({ path, message: `must match pattern ${s.pattern}` });
    }
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) out.push({ path, message: `must be >= ${s.minimum}` });
    if (typeof s.maximum === "number" && value > s.maximum) out.push({ path, message: `must be <= ${s.maximum}` });
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) {
      out.push({ path, message: `must have at least ${s.minItems} item(s)` });
    }
    if (typeof s.maxItems === "number" && value.length > s.maxItems) {
      out.push({ path, message: `must have at most ${s.maxItems} item(s)` });
    }
    if (s.items !== void 0) value.forEach((item, i) => check(s.items, item, `${path}/${i}`, root, out));
    if (s.contains !== void 0 && !value.some((item) => passes(s.contains, item, root))) {
      out.push({ path, message: "has no item matching the required `contains` shape" });
    }
  }
  if (isObject(value)) {
    const props = isObject(s.properties) ? s.properties : {};
    if (Array.isArray(s.required)) {
      for (const key of s.required) {
        if (!(key in value)) out.push({ path: `${path}/${key}`, message: "is required" });
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) check(sub, value[key], `${path}/${key}`, root, out);
    }
    if (s.additionalProperties !== void 0 && s.additionalProperties !== true) {
      for (const key of Object.keys(value)) {
        if (key in props) continue;
        if (s.additionalProperties === false) out.push({ path: `${path}/${key}`, message: "is not an allowed property" });
        else check(s.additionalProperties, value[key], `${path}/${key}`, root, out);
      }
    }
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) check(sub, value, path, root, out);
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => passes(sub, value, root))) {
    out.push({ path, message: "matches none of the allowed alternatives" });
  }
  if (Array.isArray(s.oneOf)) {
    const hits = s.oneOf.filter((sub) => passes(sub, value, root)).length;
    if (hits !== 1) out.push({ path, message: `must match exactly one alternative, matched ${hits}` });
  }
  if (s.not !== void 0 && passes(s.not, value, root)) out.push({ path, message: "matches a forbidden shape" });
  if (s.if !== void 0) {
    const branch = passes(s.if, value, root) ? s.then : s.else;
    if (branch !== void 0) check(branch, value, path, root, out);
  }
}
function passes(schema, value, root) {
  const issues = [];
  check(schema, value, "", root, issues);
  return issues.length === 0;
}
function validateAgainst(schema, value) {
  const issues = [];
  check(schema, value, "", schema, issues);
  return issues;
}
function formatIssues(issues, limit = 12) {
  const lines = issues.slice(0, limit).map((i) => `${i.path || "(root)"} ${i.message}`);
  if (issues.length > limit) lines.push(`\u2026and ${issues.length - limit} more`);
  return lines.join("; ");
}
var SchemaValidationError = class extends Error {
  constructor(schemaName, issues) {
    super(`${schemaName} failed validation: ${formatIssues(issues)}`);
    this.schemaName = schemaName;
    this.issues = issues;
    this.name = "SchemaValidationError";
  }
};
var PROVIDER_DROPPED = /* @__PURE__ */ new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "default",
  "examples",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "const"
]);
function withNull(schema) {
  if (Array.isArray(schema.enum)) {
    return schema.enum.includes(null) ? schema : { ...schema, enum: [...schema.enum, null] };
  }
  if (schema.type === void 0) return { anyOf: [schema, { type: "null" }] };
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.includes("null") ? schema : { ...schema, type: [...types, "null"] };
}
function toProvider(schema, root, omit) {
  if (!isObject(schema)) return {};
  if (typeof schema.$ref === "string") {
    return toProvider(resolveRef(root, schema.$ref), root, omit);
  }
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (PROVIDER_DROPPED.has(key) || key === "$defs") continue;
    if (key === "properties" || key === "required" || key === "additionalProperties") continue;
    if (key === "items") out.items = toProvider(value, root, omit);
    else out[key] = value;
  }
  if ("const" in schema) out.enum = [schema.const];
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("object")) {
    const props = isObject(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const outProps = {};
    for (const [key, sub] of Object.entries(props)) {
      if (omit.has(key)) continue;
      const converted = toProvider(sub, root, omit);
      outProps[key] = required.has(key) ? converted : withNull(converted);
    }
    out.properties = outProps;
    out.required = Object.keys(outProps);
    out.additionalProperties = false;
  }
  return out;
}
function allowsNull(schema, root) {
  if (!isObject(schema)) return schema === true;
  if (typeof schema.$ref === "string") return allowsNull(resolveRef(root, schema.$ref), root);
  if (Array.isArray(schema.enum)) return schema.enum.includes(null);
  if ("const" in schema) return schema.const === null;
  if (schema.type === void 0) return true;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.includes("null");
}
function pruneNulls(schema, value, root) {
  let node = schema;
  while (isObject(node) && typeof node.$ref === "string") node = resolveRef(root, node.$ref);
  const s = isObject(node) ? node : {};
  if (Array.isArray(value)) return value.map((item) => pruneNulls(s.items, item, root));
  if (isObject(value)) {
    const props = isObject(s.properties) ? s.properties : {};
    const out = {};
    for (const [key, sub] of Object.entries(value)) {
      if (sub === null) {
        if (key in props && allowsNull(props[key], root)) out[key] = null;
        continue;
      }
      out[key] = pruneNulls(props[key], sub, root);
    }
    return out;
  }
  return value;
}
var SchemaRegistry = class {
  constructor(dir) {
    this.dir = dir;
  }
  cache = /* @__PURE__ */ new Map();
  names() {
    return (0, import_node_fs4.readdirSync)(this.dir).filter((f) => f.endsWith(".schema.json")).map((f) => f.slice(0, -".schema.json".length)).sort();
  }
  get(name) {
    let schema = this.cache.get(name);
    if (!schema) {
      const file = (0, import_node_path4.join)(this.dir, `${name}.schema.json`);
      schema = JSON.parse((0, import_node_fs4.readFileSync)(file, "utf8"));
      assertSupported(schema, name);
      this.cache.set(name, schema);
    }
    return schema;
  }
  issues(name, value) {
    return validateAgainst(this.get(name), value);
  }
  /** Throws SchemaValidationError; returns the value typed for convenience. */
  assert(name, value) {
    const issues = this.issues(name, value);
    if (issues.length > 0) throw new SchemaValidationError(name, issues);
    return value;
  }
  /** Drops the `null`s a structured-output reply uses for "absent"; see `pruneNulls`. */
  prune(name, value) {
    const schema = this.get(name);
    return pruneNulls(schema, value, schema);
  }
  /** @param omit property names the model must not be asked for (engine-filled metadata). */
  providerSchema(name, omit = []) {
    const schema = this.get(name);
    return toProvider(schema, schema, new Set(omit));
  }
};

// src/config.ts
var ENGINE_VERSION = "2.0.0";
function defaultEngineRoot() {
  return (0, import_node_path5.resolve)(__dirname, "..");
}
var cached = null;
function loadConfig(force = false) {
  if (cached && !force) return cached;
  const engineRoot = process.env.TRIAD_ENGINE_ROOT ? (0, import_node_path5.resolve)(process.env.TRIAD_ENGINE_ROOT) : defaultEngineRoot();
  const pluginRoot = (0, import_node_path5.resolve)(engineRoot, "..");
  const modelsFile = process.env.TRIAD_MODELS_FILE ? (0, import_node_path5.resolve)(process.env.TRIAD_MODELS_FILE) : (0, import_node_path5.resolve)(pluginRoot, "models.json");
  const schemasDir = process.env.TRIAD_SCHEMAS_DIR ? (0, import_node_path5.resolve)(process.env.TRIAD_SCHEMAS_DIR) : (0, import_node_path5.resolve)(pluginRoot, "schemas");
  if (!(0, import_node_fs5.existsSync)(modelsFile)) throw new Error(`models.json not found at ${modelsFile}`);
  if (!(0, import_node_fs5.existsSync)(schemasDir)) throw new Error(`schemas directory not found at ${schemasDir}`);
  const schemas = new SchemaRegistry(schemasDir);
  let models;
  try {
    models = JSON.parse((0, import_node_fs5.readFileSync)(modelsFile, "utf8"));
  } catch (err) {
    throw new Error(`models.json is not valid JSON: ${err.message}`);
  }
  const issues = schemas.issues("models_config", models);
  if (issues.length > 0) throw new Error(`models.json is invalid: ${formatIssues(issues)}`);
  for (const alias of Object.keys(collectRoutedAliases(models))) {
    if (!(alias in models.models)) throw new Error(`models.json routes to unknown model alias "${alias}"`);
  }
  cached = {
    pluginRoot,
    engineRoot,
    cliBundle: (0, import_node_path5.resolve)(engineRoot, "dist", "triad-engine.cjs"),
    modelsFile,
    schemasDir,
    models,
    schemas
  };
  return cached;
}
function collectRoutedAliases(models) {
  const seen = {};
  const walk = (node) => {
    if (typeof node === "string") seen[node] = true;
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") Object.values(node).forEach(walk);
  };
  walk(models.routing);
  return seen;
}
function runtimeBin(cfg, runtime) {
  const override = runtime === "claude" ? process.env.TRIAD_CLAUDE_BIN : process.env.TRIAD_CODEX_BIN;
  return override && override.trim() ? override.trim() : cfg.models.runtimes[runtime].bin;
}
function modelSpec(cfg, alias) {
  return cfg.models.models[alias];
}
function buildCleanEnv(cfg, base = process.env) {
  const env = { ...base };
  for (const name of cfg.models.auth_isolation.strip_env) delete env[name];
  return env;
}
function leakedKeyNames(cfg, env) {
  return cfg.models.auth_isolation.strip_env.filter((name) => env[name] !== void 0 && env[name] !== "");
}
function assertAllowedArgs(cfg, runtime, args) {
  const forbidden = /* @__PURE__ */ new Set([...cfg.models.runtimes[runtime].forbidden_args, ...runtime === "claude" ? ["--bare"] : []]);
  const hit = args.find((arg) => forbidden.has(arg));
  if (hit) throw new Error(`Refusing to launch ${runtime} with forbidden flag ${hit}`);
}

// src/control.ts
var import_node_path6 = require("node:path");
var MissionAborted = class extends Error {
  constructor(message = "Mission aborted by human intervention") {
    super(message);
    this.name = "MissionAborted";
  }
};
var ControlChannel = class {
  file;
  cached = "running";
  timer = null;
  abortHandlers = [];
  changeHandlers = [];
  constructor(runDir) {
    this.file = (0, import_node_path6.join)(runDir, "control.json");
    this.cached = this.read().status ?? "running";
  }
  read() {
    return readJson(this.file) ?? {};
  }
  write(patch) {
    const next = { ...this.read(), ...patch, updated_at: nowIso() };
    atomicWriteJson(this.file, next);
    if (next.status) this.cached = next.status;
    return next;
  }
  status() {
    return this.cached;
  }
  onAbort(handler) {
    this.abortHandlers.push(handler);
  }
  onChange(handler) {
    this.changeHandlers.push(handler);
  }
  /** Re-reads control.json; fires handlers on a status transition. */
  refresh() {
    const status = this.read().status ?? "running";
    if (status !== this.cached) {
      this.cached = status;
      for (const handler of this.changeHandlers) handler(status);
      if (status === "aborted") for (const handler of this.abortHandlers) handler();
    }
    return status;
  }
  startPolling(intervalMs = 400) {
    if (this.timer) return;
    this.timer = setInterval(() => this.refresh(), intervalMs);
    this.timer.unref();
  }
  stopPolling() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** Throws MissionAborted once the mission has been aborted. */
  check() {
    if (this.cached === "aborted") throw new MissionAborted();
  }
  /** Safe point: returns immediately while running, blocks while paused, throws on abort. */
  async gate() {
    for (; ; ) {
      this.refresh();
      this.check();
      if (this.cached !== "paused") return;
      await sleep(300);
    }
  }
};

// src/doctor.ts
var import_node_child_process2 = require("node:child_process");
var import_node_fs7 = require("node:fs");
var import_node_os = require("node:os");
var import_node_path8 = require("node:path");

// src/agent_proc.ts
var import_node_child_process = require("node:child_process");
var import_node_fs6 = require("node:fs");
var import_node_path7 = require("node:path");
function bashRules(commands) {
  const rules = /* @__PURE__ */ new Set();
  for (const command of commands) {
    for (const part of command.split(/&&|\|\||;/)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      rules.add(`Bash(${trimmed})`);
      rules.add(`Bash(${trimmed} *)`);
    }
  }
  return Array.from(rules);
}
function buildClaudeArgs(cfg, call) {
  const rt = cfg.models.runtimes.claude;
  const args = [
    "-p",
    "--model",
    modelSpec(cfg, call.model).slug,
    "--output-format",
    "stream-json",
    "--verbose",
    ...rt.base_args,
    ...call.access === "readonly" ? rt.readonly_args : rt.worker_args
  ];
  if (call.mcpConfigFile) args.push("--mcp-config", call.mcpConfigFile);
  if (call.schema) args.push("--json-schema", JSON.stringify(call.schema));
  if (call.subagents && Object.keys(call.subagents).length > 0) {
    args.push("--agents", JSON.stringify(call.subagents), "--forward-subagent-text");
  }
  if (call.access === "write") {
    const tools = [
      ...rt.worker_allowed_tools ?? [],
      ...bashRules(call.allowCommands ?? []),
      ...call.extraAllowedTools ?? []
    ];
    if (call.subagents && Object.keys(call.subagents).length > 0) tools.push("Agent", "Task");
    if (tools.length > 0) args.push("--allowedTools", ...Array.from(new Set(tools)));
  }
  assertAllowedArgs(cfg, "claude", args);
  return args;
}
function buildCodexArgs(cfg, call, files) {
  const rt = cfg.models.runtimes.codex;
  const args = [
    "exec",
    "-m",
    modelSpec(cfg, call.model).slug,
    ...call.access === "readonly" ? rt.readonly_args : rt.worker_args,
    "--json",
    ...rt.base_args,
    "-C",
    call.cwd,
    "-o",
    files.lastMessage
  ];
  if (files.schema) args.push("--output-schema", files.schema);
  for (const override of [...rt.config_overrides ?? [], ...call.codexConfigOverrides ?? []]) {
    args.push("-c", override);
  }
  if (call.skipGitCheck) args.push("--skip-git-repo-check");
  args.push("-");
  assertAllowedArgs(cfg, "codex", args);
  return args;
}
function describeTool(name, input) {
  const args = input && typeof input === "object" ? input : {};
  const detail = args.file_path ?? args.path ?? args.command ?? args.pattern ?? args.description ?? args.prompt ?? args.url ?? "";
  return truncate(`${name} ${typeof detail === "string" ? detail : ""}`.trim().replace(/\s+/g, " "), 140);
}
function reduceClaudeEvent(ev, state, emit) {
  if (ev.type === "assistant") {
    const prefix = ev.parent_tool_use_id ? "\u21B3 " : "";
    const message = ev.message;
    const blocks = Array.isArray(message?.content) ? message?.content : [];
    for (const block of blocks) {
      if (block.type === "tool_use") {
        state.steps += 1;
        emit(prefix + describeTool(String(block.name ?? "tool"), block.input), true);
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        if (!prefix) state.lastText = block.text;
        emit(prefix + truncate(firstLine(block.text), 140), false);
      }
    }
  } else if (ev.type === "system" && ev.subtype === "api_retry") {
    emit(`API retry ${ev.attempt ?? "?"}/${ev.max_retries ?? "?"} (${ev.error ?? ev.error_status ?? "error"})`, false);
  } else if (ev.type === "result") {
    state.result = ev;
    const usage = ev.usage;
    if (usage) {
      state.usage = {
        input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : void 0,
        output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : void 0
      };
    }
  }
}
function reduceCodexEvent(ev, state, emit) {
  const item = ev.item ?? {};
  if (ev.type === "item.started" && item.type === "command_execution") {
    state.steps += 1;
    emit(truncate(`$ ${String(item.command ?? "")}`.replace(/\s+/g, " "), 140), true);
  } else if (ev.type === "item.completed") {
    if (item.type === "agent_message" && typeof item.text === "string") {
      state.lastText = item.text;
      emit(truncate(firstLine(item.text), 140), false);
    } else if (item.type === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      state.steps += 1;
      emit(truncate(`Edit ${changes.map((c) => c.path).filter(Boolean).join(", ")}`, 140), true);
    } else if (item.type === "mcp_tool_call" || item.type === "web_search") {
      state.steps += 1;
      emit(truncate(`${item.type} ${String(item.tool ?? item.query ?? "")}`, 140), true);
    } else if (item.type === "error" && typeof item.message === "string") {
      state.errors.push(item.message);
    }
  } else if (ev.type === "turn.completed") {
    const usage = ev.usage;
    if (usage) {
      state.usage = {
        input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : void 0,
        output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : void 0
      };
    }
  } else if (ev.type === "turn.failed") {
    const error = ev.error;
    state.errors.push(error?.message ?? "turn failed");
  } else if (ev.type === "error" && typeof ev.message === "string") {
    state.errors.push(ev.message);
  }
}
function extractJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return void 0;
  try {
    return JSON.parse(trimmed);
  } catch {
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
    }
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
    }
  }
  return void 0;
}
function killTree(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
    }
  }
}
var callCounter = 0;
function execAgent(cfg, call, opts) {
  const runtime = modelSpec(cfg, call.model).runtime;
  const started = Date.now();
  callCounter += 1;
  ensureDir(opts.scratchDir);
  const stem = (0, import_node_path7.join)(opts.scratchDir, `${call.agent.replace(/[^A-Za-z0-9_-]/g, "_")}.${process.pid}.${callCounter}`);
  const logFile = `${stem}.jsonl`;
  const lastMessage = `${stem}.last.txt`;
  const schemaFile = `${stem}.schema.json`;
  let args;
  if (runtime === "claude") {
    args = buildClaudeArgs(cfg, call);
  } else {
    if (call.schema) atomicWriteFile(schemaFile, JSON.stringify(call.schema));
    args = buildCodexArgs(cfg, call, { lastMessage, schema: call.schema ? schemaFile : void 0 });
  }
  const state = { steps: 0, lastText: "", errors: [] };
  const emit = (line, isStep) => opts.hooks?.onActivity?.(line, isStep);
  const reduce = runtime === "claude" ? reduceClaudeEvent : reduceCodexEvent;
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = (0, import_node_child_process.spawn)(runtimeBin(cfg, runtime), args, {
        cwd: call.cwd,
        env: buildCleanEnv(cfg),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true
      });
    } catch (err) {
      resolvePromise({
        ok: false,
        text: "",
        error: `Failed to launch ${runtime}: ${err.message}`,
        exitCode: null,
        quotaLimited: false,
        timedOut: false,
        steps: 0,
        durationMs: Date.now() - started
      });
      return;
    }
    opts.hooks?.onSpawn?.(child);
    let stderr = "";
    let buffer = "";
    let timedOut = false;
    let stalled = false;
    let settled = false;
    let lastOutput = Date.now();
    const hardTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 5e3).unref();
    }, call.timeoutMs);
    const idleMs = opts.idleStallMs ?? 0;
    const stallTimer = idleMs > 0 ? setInterval(
      () => {
        const idle = Date.now() - lastOutput;
        if (!stalled && idle >= idleMs) {
          stalled = true;
          opts.hooks?.onStall?.(idle);
        }
      },
      Math.max(250, Math.min(5e3, Math.floor(idleMs / 4)))
    ) : null;
    const consume = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        (0, import_node_fs6.appendFileSync)(logFile, trimmed + "\n");
      } catch {
      }
      if (!trimmed.startsWith("{")) return;
      try {
        reduce(JSON.parse(trimmed), state, emit);
      } catch {
      }
    };
    child.stdout?.on("data", (chunk) => {
      lastOutput = Date.now();
      if (stalled) {
        stalled = false;
        opts.hooks?.onRecover?.();
      }
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        consume(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr = tail(stderr + chunk.toString("utf8"), 16e3);
    });
    const finish = (exitCode, launchError) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (stallTimer) clearInterval(stallTimer);
      if (buffer.trim()) consume(buffer);
      let text = state.lastText;
      let structured;
      let failed2 = exitCode !== 0 || timedOut || Boolean(launchError);
      let errorText = launchError ?? "";
      if (runtime === "claude") {
        const result = state.result;
        if (result) {
          if (typeof result.result === "string" && result.result) text = result.result;
          if (result.is_error === true) {
            failed2 = true;
            errorText = text || String(result.subtype ?? "error");
          }
          structured = result.structured_output;
        } else if (!failed2) {
          failed2 = true;
          errorText = "claude exited without a result event";
        }
      } else {
        if ((0, import_node_fs6.existsSync)(lastMessage)) {
          const final = (0, import_node_fs6.readFileSync)(lastMessage, "utf8");
          if (final.trim()) text = final;
        }
        if (state.errors.length > 0) {
          failed2 = true;
          errorText = state.errors.join("; ");
        }
      }
      (0, import_node_fs6.rmSync)(lastMessage, { force: true });
      (0, import_node_fs6.rmSync)(schemaFile, { force: true });
      if (call.schema && !failed2) {
        if (structured === void 0 || structured === null) structured = extractJson(text);
        if (structured === void 0 || structured === null) {
          failed2 = true;
          errorText = "agent returned no structured output";
        }
      }
      if (failed2 && !errorText) {
        errorText = timedOut ? `timed out after ${Math.round(call.timeoutMs / 1e3)}s` : tail(stderr.trim(), 600) || `${runtime} exited with code ${exitCode}`;
      }
      const quotaLimited = failed2 && !timedOut && Boolean(opts.isQuota?.(`${errorText}
${stderr}`));
      resolvePromise({
        ok: !failed2,
        text,
        structured: failed2 ? void 0 : structured,
        error: failed2 ? truncate(errorText, 1200) : void 0,
        exitCode,
        quotaLimited,
        timedOut,
        steps: state.steps,
        durationMs: Date.now() - started,
        usage: state.usage
      });
    };
    child.on("error", (err) => finish(null, `Failed to launch ${runtime}: ${err.message}`));
    child.on("close", (code) => finish(code));
    child.stdin?.on("error", () => void 0);
    child.stdin?.end(call.prompt);
  });
}
var Semaphore = class {
  constructor(limit) {
    this.limit = limit;
  }
  active = 0;
  waiters = [];
  async acquire() {
    if (this.active >= this.limit) await new Promise((res) => this.waiters.push(res));
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }
};
var AgentRunner = class {
  constructor(cfg, deps) {
    this.cfg = cfg;
    this.deps = deps;
    const limits = cfg.models.concurrency;
    this.total = new Semaphore(limits.max_total);
    this.perRuntime = {
      claude: new Semaphore(limits.per_runtime.claude),
      codex: new Semaphore(limits.per_runtime.codex)
    };
    deps.control.onAbort(() => this.killAll());
  }
  total;
  perRuntime;
  children = /* @__PURE__ */ new Set();
  stopped = false;
  peakUtilization = 0;
  invocations = 0;
  killAll() {
    for (const child of this.children) killTree(child, "SIGTERM");
    setTimeout(() => {
      for (const child of this.children) killTree(child, "SIGKILL");
    }, 3e3).unref();
  }
  /** Process shutdown: stop every child and refuse to launch another. */
  shutdown() {
    this.stopped = true;
    this.killAll();
  }
  assertRunning() {
    if (this.stopped) throw new MissionAborted("The supervisor is shutting down");
  }
  async run(call) {
    const { control, watchdog, budget, hooks } = this.deps;
    const limit = budget.maxPromptBytes(call.model);
    const bytes = Buffer.byteLength(call.prompt, "utf8");
    if (bytes > limit) {
      throw new Error(`Prompt for ${call.agent} is ${bytes} bytes; the 15% context budget for ${call.model} is ${limit}`);
    }
    this.peakUtilization = Math.max(this.peakUtilization, budget.utilization(call.model, call.prompt));
    const spec = modelSpec(this.cfg, call.model);
    for (let attempt = 0; ; attempt += 1) {
      await watchdog.waitUntilClear(spec.provider, () => control.check());
      await control.gate();
      const releaseTotal = await this.total.acquire();
      const releaseRuntime = await this.perRuntime[spec.runtime].acquire();
      let outcome;
      try {
        await control.gate();
        this.assertRunning();
        hooks?.onStart?.(call, attempt);
        this.invocations += 1;
        let spawned;
        outcome = await execAgent(this.cfg, call, {
          scratchDir: this.deps.scratchDir,
          idleStallMs: this.cfg.models.timeouts.idle_stall_ms,
          isQuota: (text) => watchdog.matches(text),
          hooks: {
            onActivity: (line, isStep) => hooks?.onActivity?.(call, line, isStep),
            onStall: (idle) => hooks?.onStall?.(call, idle),
            onRecover: () => hooks?.onRecover?.(call),
            onSpawn: (child) => {
              spawned = child;
              this.children.add(child);
            }
          }
        });
        if (spawned) this.children.delete(spawned);
      } finally {
        releaseRuntime();
        releaseTotal();
      }
      control.refresh();
      control.check();
      this.assertRunning();
      if (outcome.quotaLimited) {
        const hit = watchdog.trip(spec.provider, call.agent, outcome.error ?? "rate limited", attempt);
        if (hit) {
          await watchdog.pauseFor(hit, () => control.check());
          continue;
        }
      }
      hooks?.onFinish?.(call, outcome);
      return outcome;
    }
  }
};

// src/doctor.ts
function exec(bin, args, env, timeoutMs) {
  return new Promise((resolvePromise) => {
    (0, import_node_child_process2.execFile)(bin, args, { env, timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const error = err;
      resolvePromise({
        code: error ? typeof error.code === "number" ? error.code : null : 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        missing: error?.code === "ENOENT"
      });
    });
  });
}
var SUBSCRIPTION_AUTH = /* @__PURE__ */ new Set(["claude.ai", "oauth_token", "oauth"]);
async function inspectClaude(cfg, env) {
  const bin = runtimeBin(cfg, "claude");
  const version = await exec(bin, ["--version"], env, 6e3);
  const report = { bin, found: !version.missing && version.code === 0, version: null, logged_in: false, auth_method: null, subscription: false, plan: null };
  if (!report.found) return report;
  report.version = firstLine(version.stdout || version.stderr) || null;
  const status = await exec(bin, ["auth", "status", "--json"], env, 8e3);
  try {
    const parsed = JSON.parse(status.stdout);
    report.auth_method = typeof parsed.authMethod === "string" ? parsed.authMethod : null;
    report.logged_in = parsed.loggedIn === true || parsed.loggedIn === void 0 && status.code === 0;
    report.plan = typeof parsed.subscriptionType === "string" ? parsed.subscriptionType : null;
  } catch {
    report.logged_in = false;
  }
  report.subscription = report.logged_in && report.auth_method !== null && SUBSCRIPTION_AUTH.has(report.auth_method);
  return report;
}
async function inspectCodex(cfg, env) {
  const bin = runtimeBin(cfg, "codex");
  const version = await exec(bin, ["--version"], env, 6e3);
  const report = { bin, found: !version.missing && version.code === 0, version: null, logged_in: false, auth_method: null, subscription: false, plan: null };
  if (!report.found) return report;
  report.version = firstLine(version.stdout || version.stderr) || null;
  const status = await exec(bin, ["login", "status"], env, 8e3);
  const text = `${status.stdout}
${status.stderr}`;
  if (/logged in using chatgpt/i.test(text)) {
    report.logged_in = true;
    report.auth_method = "chatgpt";
    report.subscription = true;
  } else if (/logged in/i.test(text) && !/not logged in/i.test(text)) {
    report.logged_in = true;
    report.auth_method = /api key/i.test(text) ? "api_key" : "unknown";
  }
  return report;
}
async function inspectGit() {
  const res = await exec("git", ["--version"], process.env, 6e3);
  if (res.missing || res.code !== 0) return { found: false, version: null, worktrees_supported: false };
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(res.stdout);
  const version = match ? match[0] : firstLine(res.stdout);
  const supported = match ? Number(match[1]) > 2 || Number(match[1]) === 2 && Number(match[2]) >= 17 : false;
  return { found: true, version, worktrees_supported: supported };
}
var DOCTOR_BUDGET_MS = Number(process.env.TRIAD_DOCTOR_BUDGET_MS) || 13800;
async function probeModel(cfg, alias, scratchDir, usable, timeoutMs) {
  const spec = modelSpec(cfg, alias);
  const base = { alias, slug: spec.slug, runtime: spec.runtime, provider: spec.provider };
  if (!usable) return { ...base, reachable: null, duration_ms: null, detail: `skipped: ${spec.runtime} has no subscription session to probe with` };
  const outcome = await execAgent(
    cfg,
    {
      agent: `doctor-${alias}`,
      model: alias,
      cwd: scratchDir,
      prompt: "Reply with the single word OK. Do not use any tools.",
      access: "readonly",
      timeoutMs,
      skipGitCheck: true
    },
    { scratchDir }
  );
  if (outcome.ok) return { ...base, reachable: true, duration_ms: outcome.durationMs, detail: "answered" };
  if (outcome.timedOut) {
    return { ...base, reachable: null, duration_ms: outcome.durationMs, detail: `no answer within ${(timeoutMs / 1e3).toFixed(1)}s; not confirmed` };
  }
  return { ...base, reachable: false, duration_ms: outcome.durationMs, detail: truncate(outcome.error ?? "failed", 300) };
}
async function runDoctor(cfg, opts = {}) {
  const probe = opts.probe !== false && process.env.TRIAD_DOCTOR_PROBE !== "0";
  const env = buildCleanEnv(cfg);
  const leaked = leakedKeyNames(cfg, process.env);
  const childClean = leakedKeyNames(cfg, env).length === 0;
  let bareBlocked = true;
  try {
    const claudeArgs = buildClaudeArgs(cfg, { agent: "doctor", model: cfg.models.routing.master, cwd: ".", prompt: "", access: "readonly", timeoutMs: 1 });
    const codexArgs = buildCodexArgs(cfg, { agent: "doctor", model: cfg.models.routing.stress_test, cwd: ".", prompt: "", access: "readonly", timeoutMs: 1 }, { lastMessage: "x" });
    bareBlocked = !claudeArgs.includes("--bare") && !codexArgs.includes("--dangerously-bypass-approvals-and-sandbox");
  } catch {
    bareBlocked = false;
  }
  const [git, claude, codex] = await Promise.all([inspectGit(), inspectClaude(cfg, env), inspectCodex(cfg, env)]);
  const runtimes = { claude, codex };
  const aliases = Object.keys(cfg.models.models);
  let models;
  const probeMs = Math.min(cfg.models.timeouts.doctor_probe_ms, DOCTOR_BUDGET_MS - process.uptime() * 1e3);
  if (probe && probeMs < 2e3) {
    models = aliases.map((alias) => {
      const spec = modelSpec(cfg, alias);
      return { alias, slug: spec.slug, runtime: spec.runtime, provider: spec.provider, reachable: null, duration_ms: null, detail: "probe skipped: the environment checks used up the time budget" };
    });
  } else if (probe) {
    const scratchDir = (0, import_node_fs7.mkdtempSync)((0, import_node_path8.join)((0, import_node_os.tmpdir)(), "triad-doctor-"));
    try {
      models = await Promise.all(
        aliases.map((alias) => {
          const runtime = runtimes[modelSpec(cfg, alias).runtime];
          return probeModel(cfg, alias, scratchDir, runtime.found && runtime.subscription, probeMs);
        })
      );
    } finally {
      (0, import_node_fs7.rmSync)(scratchDir, { recursive: true, force: true });
    }
  } else {
    models = aliases.map((alias) => {
      const spec = modelSpec(cfg, alias);
      return { alias, slug: spec.slug, runtime: spec.runtime, provider: spec.provider, reachable: null, duration_ms: null, detail: "probe skipped (--no-probe)" };
    });
  }
  const major = Number(process.versions.node.split(".")[0]);
  const checks = [
    { id: "node", ok: major >= 20, severity: "error", detail: `Node ${process.versions.node}${major >= 20 ? "" : " (the engine needs 20 or newer)"}` },
    {
      id: "git",
      ok: git.found && git.worktrees_supported,
      severity: "error",
      detail: !git.found ? "git was not found in PATH" : git.worktrees_supported ? `git ${git.version}` : `git ${git.version} is too old for the worktree workflow (needs 2.17+)`
    },
    {
      id: "auth_isolation",
      ok: childClean && bareBlocked,
      severity: "error",
      detail: childClean && bareBlocked ? "API keys are stripped from every child environment and `claude --bare` is refused" : "API key isolation is not in effect"
    },
    {
      id: "host_api_keys",
      ok: leaked.length === 0,
      severity: "warning",
      detail: leaked.length === 0 ? "No API key variables are set in this environment" : `Set in this environment and removed for every child process: ${leaked.join(", ")}`
    }
  ];
  for (const name of ["claude", "codex"]) {
    const rt = runtimes[name];
    checks.push({ id: `${name}_cli`, ok: rt.found, severity: "error", detail: rt.found ? `${rt.bin} ${rt.version ?? ""}`.trim() : `${rt.bin} was not found in PATH` });
    checks.push({
      id: `${name}_subscription_auth`,
      ok: rt.subscription,
      severity: "error",
      detail: !rt.found ? "not checked: CLI missing" : rt.subscription ? `OAuth subscription session (${rt.auth_method}${rt.plan ? `, ${rt.plan}` : ""})` : rt.logged_in ? `Logged in with "${rt.auth_method}", which is not a subscription session. Log in with ${name === "claude" ? "`claude auth login`" : "`codex login`"} using your subscription account.` : `Not logged in. Run ${name === "claude" ? "`claude auth login`" : "`codex login`"}.`
    });
  }
  for (const model of models) {
    checks.push({
      id: `model_${model.alias}`,
      ok: model.reachable === true,
      // An unanswered probe is not proof the model is unreachable.
      severity: model.reachable === false ? "error" : "warning",
      detail: `${model.slug} via ${model.runtime}: ${model.detail}`
    });
  }
  return {
    ok: checks.every((c) => c.ok || c.severity === "warning"),
    engine_version: ENGINE_VERSION,
    generated_at: nowIso(),
    node: process.version,
    git,
    auth_isolation: {
      strip_env: cfg.models.auth_isolation.strip_env,
      present_in_host_env: leaked,
      child_env_clean: childClean,
      bare_flag_blocked: bareBlocked,
      anthropic_api_key_stripped: !env.ANTHROPIC_API_KEY,
      openai_api_key_stripped: !env.OPENAI_API_KEY,
      host_had_anthropic_key: Boolean(process.env.ANTHROPIC_API_KEY),
      host_had_openai_key: Boolean(process.env.OPENAI_API_KEY)
    },
    runtimes,
    models,
    checks
  };
}
function renderDoctor(report) {
  const lines = [`Triad Swarm engine ${report.engine_version}: ${report.ok ? "ready" : "NOT ready"}`];
  for (const check2 of report.checks) {
    const mark = check2.ok ? "ok  " : check2.severity === "warning" ? "warn" : "FAIL";
    lines.push(`  [${mark}] ${check2.id}: ${check2.detail}`);
  }
  return lines.join("\n");
}

// src/mailbox.ts
var import_node_fs8 = require("node:fs");
var import_node_path9 = require("node:path");
var EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
var Mailbox = class {
  constructor(runDir, missionId, schemas) {
    this.missionId = missionId;
    this.schemas = schemas;
    this.outbox = ensureDir((0, import_node_path9.join)(runDir, "events", "outbox"));
    this.inbox = ensureDir((0, import_node_path9.join)(runDir, "events", "inbox"));
  }
  outbox;
  inbox;
  requestFile(eventId) {
    return (0, import_node_path9.join)(this.outbox, `${eventId}.req.json`);
  }
  responseFile(eventId) {
    return (0, import_node_path9.join)(this.inbox, `${eventId}.res.json`);
  }
  list() {
    const out = [];
    for (const name of (0, import_node_fs8.readdirSync)(this.outbox).filter((f) => f.endsWith(".req.json")).sort()) {
      const file = (0, import_node_path9.join)(this.outbox, name);
      const req = readJson(file);
      if (!req || typeof req.type !== "string") continue;
      const eventId = name.slice(0, -".req.json".length);
      out.push({
        ...req,
        event_id: eventId,
        file,
        answered: (0, import_node_fs8.existsSync)(this.responseFile(eventId)) || (0, import_node_fs8.existsSync)((0, import_node_path9.join)(this.inbox, `${eventId}.ack.json`))
      });
    }
    return out;
  }
  /** Ids sort in emission order: 0003-need-browser-qa. */
  emit(type, payload, expectsReply = true) {
    const taken = (0, import_node_fs8.readdirSync)(this.outbox).filter((f) => f.endsWith(".req.json")).length;
    let n = taken + 1;
    let eventId = "";
    do {
      eventId = `${String(n).padStart(4, "0")}-${type.toLowerCase().replace(/_/g, "-")}`;
      n += 1;
    } while ((0, import_node_fs8.existsSync)(this.requestFile(eventId)));
    const request = {
      event_id: eventId,
      type,
      ts: nowIso(),
      mission_id: this.missionId,
      expects_reply: expectsReply,
      payload
    };
    this.schemas.assert("event_request", request);
    atomicWriteJson(this.requestFile(eventId), request);
    return request;
  }
  request(eventId) {
    if (!EVENT_ID_RE.test(eventId)) return null;
    return readJson(this.requestFile(eventId));
  }
  /**
   * The fulfilled payload, or null while unanswered. AGY wraps replies as
   * `{event_id, submitted_at, result}`; a bare object is accepted as the result.
   */
  response(eventId) {
    const raw = readJson(this.responseFile(eventId));
    if (!raw || typeof raw !== "object") return null;
    const result = raw.result;
    if (result && typeof result === "object" && !Array.isArray(result)) return result;
    return raw;
  }
  /**
   * Waits for a reply without spending tokens. Returns null on timeout so the
   * caller can degrade (for example, run the RFC arena with two proposals).
   * `check` is called every poll and throws to abandon the wait on abort.
   */
  async awaitResponse(eventId, opts = {}) {
    const deadline = opts.timeoutMs === void 0 ? Infinity : Date.now() + opts.timeoutMs;
    const pollMs = opts.pollMs ?? 400;
    for (; ; ) {
      opts.check?.();
      const res = this.response(eventId);
      if (res) return res;
      if (Date.now() >= deadline) return null;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  }
  /**
   * `triad-engine reply-event`: validates and files a response. agy-server
   * writes the inbox file itself and then passes that same path as --file, so
   * source and destination are often identical.
   */
  deliver(eventId, sourceFile) {
    if (!EVENT_ID_RE.test(eventId)) throw new Error(`Invalid event id "${eventId}"`);
    const request = this.request(eventId);
    const source = (0, import_node_path9.resolve)(sourceFile);
    const body = readJson(source);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new Error(`${source} is missing or is not a JSON object`);
    }
    const record = body;
    const isEnvelope = record.result !== void 0 && typeof record.result === "object" && record.result !== null;
    const envelope = isEnvelope ? { ...record, event_id: eventId } : { event_id: eventId, submitted_at: nowIso(), result: record };
    this.schemas.assert("event_response", envelope);
    const inboxFile = this.responseFile(eventId);
    if (source !== (0, import_node_path9.resolve)(inboxFile) || !isEnvelope) atomicWriteJson(inboxFile, envelope);
    return { request, inboxFile, wrapped: !isEnvelope };
  }
};

// src/report.ts
var import_node_fs10 = require("node:fs");
var import_node_path11 = require("node:path");

// src/wave0_worktree.ts
var import_node_child_process3 = require("node:child_process");
var import_node_fs9 = require("node:fs");
var import_node_path10 = require("node:path");
function globToRegExp(glob) {
  let pattern = glob.trim().replace(/^\.\//, "");
  if (pattern.endsWith("/")) pattern += "**";
  let re = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}
function matchesAny(file, patterns) {
  const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((pattern) => {
    const clean = pattern.trim().replace(/^\.\//, "");
    if (!clean) return false;
    if (!/[*?]/.test(clean) && normalized.startsWith(clean.replace(/\/$/, "") + "/")) return true;
    return globToRegExp(clean).test(normalized);
  });
}
function ownedPathViolations(files, ownedPaths) {
  return files.filter((file) => !matchesAny(file, ownedPaths));
}
function shapeOf(pattern) {
  const clean = pattern.trim().replace(/^\.\//, "").replace(/\/$/, "");
  const wildcard = clean.search(/[*?]/);
  const literal = wildcard < 0;
  const prefix = literal ? clean : clean.slice(0, wildcard).replace(/[^/]*$/, "").replace(/\/$/, "");
  const ext = /\.[A-Za-z0-9]+$/.exec(clean)?.[0] ?? null;
  return { clean, literal, prefix, ext };
}
function related(a, b) {
  return a === "" || b === "" || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}
function pathsOverlap(a, b) {
  for (const rawA of a) {
    for (const rawB of b) {
      const pa = shapeOf(rawA);
      const pb = shapeOf(rawB);
      if (pa.literal && pb.literal) {
        if (related(pa.clean, pb.clean) && pa.clean !== "" && pb.clean !== "") return true;
        continue;
      }
      if (!related(pa.prefix, pb.prefix)) continue;
      if (pa.ext && pb.ext && pa.ext !== pb.ext) continue;
      if (pa.literal && pa.ext) {
        if (matchesAny(pa.clean, [pb.clean])) return true;
        continue;
      }
      if (pb.literal && pb.ext) {
        if (matchesAny(pb.clean, [pa.clean])) return true;
        continue;
      }
      return true;
    }
  }
  return false;
}
function computeWaves(slices) {
  const byId = new Map(slices.map((s) => [s.id, s]));
  const depth = /* @__PURE__ */ new Map();
  const visiting = /* @__PURE__ */ new Set();
  const visit = (id) => {
    const known = depth.get(id);
    if (known !== void 0) return known;
    if (visiting.has(id)) throw new Error(`Dependency cycle through slice "${id}"`);
    visiting.add(id);
    const slice = byId.get(id);
    if (!slice) throw new Error(`Unknown slice "${id}"`);
    const level = slice.depends_on.length === 0 ? 0 : 1 + Math.max(...slice.depends_on.map(visit));
    visiting.delete(id);
    depth.set(id, level);
    return level;
  };
  const waves = [];
  for (const slice of slices) {
    const level = visit(slice.id);
    (waves[level] ??= []).push(slice);
  }
  return waves;
}
function validateDag(dag) {
  const problems = [];
  const ids = /* @__PURE__ */ new Set();
  for (const slice of dag.slices) {
    if (ids.has(slice.id)) problems.push(`duplicate slice id "${slice.id}"`);
    ids.add(slice.id);
  }
  for (const slice of dag.slices) {
    for (const dep of slice.depends_on) {
      if (!ids.has(dep)) problems.push(`slice "${slice.id}" depends on unknown slice "${dep}"`);
      if (dep === slice.id) problems.push(`slice "${slice.id}" depends on itself`);
    }
    for (const path of [...slice.owned_paths, ...slice.integration_paths ?? []]) {
      if ((0, import_node_path10.isAbsolute)(path) || path.split("/").includes("..")) {
        problems.push(`slice "${slice.id}" owns "${path}", which escapes the workspace`);
      }
      if (/^\.?\/?\.triad(\/|$)/.test(path) || /^\.?\/?\.git(\/|$)/.test(path)) {
        problems.push(`slice "${slice.id}" may not own "${path}"`);
      }
    }
    for (const path of slice.integration_paths ?? []) {
      if (!pathsOverlap([path], slice.owned_paths)) {
        problems.push(`slice "${slice.id}" integration path "${path}" is outside its owned_paths`);
      }
    }
    if (slice.mode === "red_to_green" && !slice.repro_cmd) {
      problems.push(`slice "${slice.id}" is red_to_green but has no repro_cmd`);
    }
    if (slice.squad === "multimodal" && !slice.raster_assets?.length) {
      problems.push(`slice "${slice.id}" is multimodal but lists no raster_assets`);
    }
    for (const asset of slice.raster_assets ?? []) {
      if (!matchesAny(asset.path, slice.owned_paths)) {
        problems.push(`slice "${slice.id}" raster asset "${asset.path}" is outside its owned_paths`);
      }
    }
  }
  if (problems.length > 0) return problems;
  let waves;
  try {
    waves = computeWaves(dag.slices);
  } catch (err) {
    return [err.message];
  }
  for (const wave of waves) {
    for (let i = 0; i < wave.length; i += 1) {
      for (let j = i + 1; j < wave.length; j += 1) {
        if (pathsOverlap(wave[i].owned_paths, wave[j].owned_paths)) {
          problems.push(`slices "${wave[i].id}" and "${wave[j].id}" run in the same wave but their owned_paths overlap`);
        }
      }
    }
  }
  return problems;
}
function runCommand(command, cwd, timeoutMs, env = process.env) {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = (0, import_node_child_process3.spawn)(command, { cwd, env: { ...env, CI: env.CI ?? "1" }, shell: true, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    const collect = (chunk) => {
      output = tail(output + chunk.toString("utf8"), 24e3);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    const done = (code, extra = "") => {
      clearTimeout(timer);
      resolvePromise({
        command,
        code,
        ok: code === 0 && !timedOut,
        output: (output + extra).trim(),
        durationMs: Date.now() - started,
        timedOut
      });
    };
    child.on("error", (err) => done(null, `
${err.message}`));
    child.on("close", (code) => done(code));
  });
}
var GitError = class extends Error {
  constructor(message, stderr) {
    super(message);
    this.stderr = stderr;
    this.name = "GitError";
  }
};
var GitWorkspace = class {
  constructor(workspace, missionId, author, symlinks = []) {
    this.missionId = missionId;
    this.author = author;
    this.symlinks = symlinks;
    this.workspace = (0, import_node_path10.resolve)(workspace);
    this.integrationBranch = `triad/${missionId}`;
    this.worktreesDir = (0, import_node_path10.join)(this.workspace, ".triad", "worktrees");
  }
  workspace;
  integrationBranch;
  worktreesDir;
  git(args, cwd = this.workspace, allowFail = false) {
    try {
      return (0, import_node_child_process3.execFileSync)("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" }
      }).trimEnd();
    } catch (err) {
      const e = err;
      const stderr = String(e.stderr ?? "").trim();
      if (allowFail) return "";
      throw new GitError(`git ${args.join(" ")} failed: ${stderr || e.message}`, stderr);
    }
  }
  succeeds(args, cwd = this.workspace) {
    try {
      (0, import_node_child_process3.execFileSync)("git", args, { cwd, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }
  /** Throws unless the workspace is a Git work tree with at least one commit. */
  assertRepo() {
    if (!(0, import_node_fs9.existsSync)(this.workspace)) throw new Error(`Workspace does not exist: ${this.workspace}`);
    if (!this.succeeds(["rev-parse", "--is-inside-work-tree"])) {
      throw new Error(`Workspace is not a Git repository: ${this.workspace}`);
    }
    const head = this.git(["rev-parse", "--verify", "HEAD"], this.workspace, true);
    if (!head) throw new Error(`Workspace has no commits yet; commit once before starting a mission: ${this.workspace}`);
    return { head };
  }
  resolveRef(ref) {
    return this.git(["rev-parse", "--verify", `${ref}^{commit}`]);
  }
  /**
   * Keeps engine state out of the user's `git status` without editing their
   * tracked .gitignore: entries go to the repository-local info/exclude.
   */
  ensureExcluded() {
    const commonDir = (0, import_node_path10.resolve)(this.workspace, this.git(["rev-parse", "--git-common-dir"]));
    const file = (0, import_node_path10.join)(ensureDir((0, import_node_path10.join)(commonDir, "info")), "exclude");
    const current = (0, import_node_fs9.existsSync)(file) ? (0, import_node_fs9.readFileSync)(file, "utf8") : "";
    const lines = new Set(current.split("\n").map((l) => l.trim()));
    const wanted = ["/.triad/", ...this.symlinks.map((name) => `/${name}`)].filter((entry) => !lines.has(entry));
    if (wanted.length > 0) {
      (0, import_node_fs9.appendFileSync)(file, `${current.endsWith("\n") || !current ? "" : "\n"}${wanted.join("\n")}
`);
    }
  }
  /** Creates `triad/<mission_id>` at the base ref. Safe to call again on resume. */
  createIntegrationBranch(baseRef = "HEAD") {
    const existing = this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${this.integrationBranch}`], this.workspace, true);
    if (existing) return { baseSha: existing, created: false };
    const baseSha = this.resolveRef(baseRef);
    this.git(["branch", "--no-track", this.integrationBranch, baseSha]);
    return { baseSha, created: true };
  }
  integrationTip() {
    return this.resolveRef(`refs/heads/${this.integrationBranch}`);
  }
  /** Where the integration branch left `ref`; used to recover the mission base on resume. */
  mergeBase(ref) {
    return this.git(["merge-base", `refs/heads/${this.integrationBranch}`, ref], this.workspace, true);
  }
  /** Deletes merged per-slice branches once their worktrees are gone. */
  pruneSliceBranches() {
    const prefix = `refs/heads/triad-wt/${this.missionId}/`;
    const refs = this.git(["for-each-ref", "--format=%(refname:short)", prefix], this.workspace, true);
    for (const branch of refs.split("\n").map((l) => l.trim()).filter(Boolean)) {
      this.git(["branch", "-D", branch], this.workspace, true);
    }
  }
  sliceBranch(id) {
    return `triad-wt/${this.missionId}/${id}`;
  }
  /**
   * Checks out a fresh branch for a slice at the current integration tip.
   * An existing worktree for the same id is reused, which is what a resumed
   * supervisor wants.
   */
  provisionWorktree(id) {
    const path = (0, import_node_path10.join)(this.worktreesDir, id);
    const branch = this.sliceBranch(id);
    if ((0, import_node_fs9.existsSync)((0, import_node_path10.join)(path, ".git"))) {
      const baseSha2 = this.git(["merge-base", "HEAD", this.integrationBranch], path);
      return { id, path, branch, baseSha: baseSha2 };
    }
    ensureDir(this.worktreesDir);
    this.git(["worktree", "prune"]);
    const baseSha = this.integrationTip();
    this.git(["worktree", "add", "--force", "-B", branch, path, baseSha]);
    this.linkSharedDirs(path);
    return { id, path, branch, baseSha };
  }
  /**
   * A worktree pinned to the current integration tip, for read-only agents
   * (planners, reviewers). They see exactly the committed mission state and
   * never the user's uncommitted edits.
   */
  syncToIntegration(id) {
    const worktree = this.provisionWorktree(id);
    const tip = this.integrationTip();
    this.resetHard(worktree.path, tip);
    return { ...worktree, baseSha: tip };
  }
  /** Dependency directories are untracked, so a new worktree would not have them. */
  linkSharedDirs(worktreePath) {
    for (const name of this.symlinks) {
      const source = (0, import_node_path10.join)(this.workspace, name);
      const target = (0, import_node_path10.join)(worktreePath, name);
      if (!(0, import_node_fs9.existsSync)(source) || (0, import_node_fs9.existsSync)(target)) continue;
      if (this.git(["ls-files", "--", name], this.workspace, true)) continue;
      try {
        (0, import_node_fs9.symlinkSync)(source, target, (0, import_node_fs9.lstatSync)(source).isDirectory() ? "dir" : "file");
      } catch {
      }
    }
  }
  removeWorktree(id) {
    const path = (0, import_node_path10.join)(this.worktreesDir, id);
    if (!(0, import_node_fs9.existsSync)(path)) return;
    this.git(["worktree", "remove", "--force", path], this.workspace, true);
    (0, import_node_fs9.rmSync)(path, { recursive: true, force: true });
    this.git(["worktree", "prune"], this.workspace, true);
  }
  /** Every file that differs from `baseSha`: committed, staged, unstaged and untracked. */
  changedFiles(worktreePath, baseSha) {
    const tracked = this.git(["diff", "--name-only", "--no-renames", baseSha], worktreePath);
    const untracked = this.git(["ls-files", "--others", "--exclude-standard"], worktreePath);
    return Array.from(new Set(`${tracked}
${untracked}`.split("\n").map((l) => l.trim()).filter(Boolean))).sort();
  }
  deletedFiles(worktreePath, baseSha) {
    return this.git(["diff", "--name-only", "--no-renames", "--diff-filter=D", baseSha], worktreePath).split("\n").map((l) => l.trim()).filter(Boolean);
  }
  /** Unified diff of the working tree against `baseSha`, untracked files included. */
  diffAgainst(worktreePath, baseSha) {
    this.git(["add", "--all", "--intent-to-add"], worktreePath, true);
    return this.git(["diff", "--no-color", "--no-renames", baseSha], worktreePath);
  }
  diffRange(from, to) {
    return this.git(["diff", "--no-color", "--no-renames", `${from}..${to}`]);
  }
  diffStat(from, to) {
    return this.git(["diff", "--stat", "--no-color", `${from}..${to}`]);
  }
  filesBetween(from, to) {
    return this.git(["diff", "--name-only", "--no-renames", `${from}..${to}`]).split("\n").map((l) => l.trim()).filter(Boolean);
  }
  /** Restores files a slice was not allowed to touch. */
  revertPaths(worktreePath, baseSha, files) {
    for (const file of files) {
      const inBase = this.succeeds(["cat-file", "-e", `${baseSha}:${file}`], worktreePath);
      if (inBase) {
        this.git(["checkout", baseSha, "--", file], worktreePath, true);
      } else {
        this.git(["rm", "--cached", "--force", "--quiet", "--", file], worktreePath, true);
        (0, import_node_fs9.rmSync)((0, import_node_path10.join)(worktreePath, file), { recursive: true, force: true });
      }
    }
  }
  /** Discards everything since `sha`, including untracked files. */
  resetHard(worktreePath, sha) {
    this.git(["reset", "--hard", sha], worktreePath);
    this.git(["clean", "-fd"], worktreePath);
  }
  /**
   * Commits all changes in a worktree. Hooks are skipped: the engine's own
   * gate is the verification here, and the user's hooks run when they merge.
   */
  commitAll(worktreePath, message) {
    this.git(["add", "--all"], worktreePath);
    if (this.succeeds(["diff", "--cached", "--quiet"], worktreePath)) return null;
    this.git(
      ["-c", `user.name=${this.author.name}`, "-c", `user.email=${this.author.email}`, "commit", "--no-verify", "-m", message],
      worktreePath
    );
    return this.git(["rev-parse", "HEAD"], worktreePath);
  }
  head(worktreePath) {
    return this.git(["rev-parse", "HEAD"], worktreePath);
  }
  /**
   * Moves the integration branch forward to `newSha`. Refuses anything that is
   * not a fast-forward, and uses a compare-and-swap so a concurrent update
   * cannot be overwritten.
   */
  fastForwardIntegration(newSha) {
    const current = this.integrationTip();
    if (current === newSha) return;
    if (!this.succeeds(["merge-base", "--is-ancestor", current, newSha])) {
      throw new GitError(`Refusing non-fast-forward update of ${this.integrationBranch}`, "");
    }
    this.git(["update-ref", `refs/heads/${this.integrationBranch}`, newSha, current]);
  }
  /**
   * Merges slice branches into a throwaway reconciliation worktree cut from
   * the integration tip. The caller verifies that tree and then calls
   * `fastForwardIntegration`; integration itself is never merged into directly.
   */
  reconcile(reconId, slices) {
    this.removeWorktree(reconId);
    const worktree = this.provisionWorktree(reconId);
    const merged = [];
    for (const slice of slices) {
      const ok = this.succeeds(
        [
          "-c",
          `user.name=${this.author.name}`,
          "-c",
          `user.email=${this.author.email}`,
          "merge",
          "--no-ff",
          "--no-verify",
          "-m",
          `triad: merge slice ${slice.id}`,
          slice.branch
        ],
        worktree.path
      );
      if (!ok) {
        const files = this.git(["diff", "--name-only", "--diff-filter=U"], worktree.path, true).split("\n").filter(Boolean);
        return { ok: false, merged, conflict: { sliceId: slice.id, files }, worktree };
      }
      merged.push(slice.id);
    }
    return { ok: true, merged, worktree };
  }
  abortMerge(worktreePath) {
    this.git(["merge", "--abort"], worktreePath, true);
  }
};

// src/report.ts
function workspaceOf(runDir, brief, supervisor) {
  if (supervisor?.workspace) return supervisor.workspace;
  if (brief?.workspace) return (0, import_node_path11.resolve)(brief.workspace);
  const candidate = (0, import_node_path11.resolve)(runDir, "..", "..", "..");
  return (0, import_node_path11.basename)((0, import_node_path11.resolve)(runDir, "..", "..")) === ".triad" ? candidate : null;
}
function deriveStatus(control, state, final, alive) {
  if (control.status === "aborted" || state.status === "aborted") return "aborted";
  if (final || control.status === "completed" || state.status === "completed") return "completed";
  if (state.status === "awaiting_user") return "awaiting_user";
  if (state.status === "failed") return "failed";
  if (control.status === "paused" || state.status === "paused") return "paused";
  return alive ? "running" : "stalled";
}
function buildReport(cfg, runDirInput, opts = {}) {
  const runDir = (0, import_node_path11.resolve)(runDirInput);
  const brief = readJson((0, import_node_path11.join)(runDir, "brief.json"));
  if (!brief) throw new Error(`No mission found at ${runDir} (brief.json is missing)`);
  const stored = readJson((0, import_node_path11.join)(runDir, "report.json"));
  const final = Boolean(opts.final) || stored?.final === true;
  const supervisor = readJson((0, import_node_path11.join)(runDir, "supervisor.json"));
  const control = readJson((0, import_node_path11.join)(runDir, "control.json")) ?? {};
  const view = readJson((0, import_node_path11.join)(runDir, "view.json")) ?? {};
  const members = readJson((0, import_node_path11.join)(runDir, "members.json")) ?? {};
  const beads = new BeadsStore(runDir, cfg.schemas);
  const state = beads.load(brief.objective);
  const dag = readJson((0, import_node_path11.join)(runDir, "artifacts", "dag_plan.json"));
  const plan = readJson((0, import_node_path11.join)(runDir, "artifacts", "master_plan.json"));
  const missionId = brief.mission_id ?? state.mission_id ?? (0, import_node_path11.basename)(runDir);
  const workspace = workspaceOf(runDir, brief, supervisor);
  const tier = state.tier ?? view.tier ?? brief.tier ?? "M";
  const alive = Boolean(opts.final) || supervisor?.state !== "exited" && isPidAlive(supervisor?.pid);
  const status = deriveStatus(control, state, final, alive);
  const branch = state.integration_branch ?? null;
  const baseSha = state.base_sha ?? null;
  let headSha = null;
  let changedFiles = [];
  let diffStat = "";
  let resultWorktree = null;
  if (workspace && branch && (0, import_node_fs10.existsSync)(workspace)) {
    const git = new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author);
    headSha = git.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], workspace, true) || null;
    if (headSha && baseSha && headSha !== baseSha) {
      changedFiles = git.git(["diff", "--name-only", "--no-renames", `${baseSha}..${headSha}`], workspace, true).split("\n").map((l) => l.trim()).filter(Boolean);
      diffStat = git.git(["diff", "--shortstat", `${baseSha}..${headSha}`], workspace, true).trim();
    }
    const tip = (0, import_node_path11.join)(git.worktreesDir, "_scout");
    if ((0, import_node_fs10.existsSync)(tip)) resultWorktree = tip;
  }
  const reviews = view.reviews ?? null;
  const locked = state.locked_r1_issues;
  const openCount = locked.filter((i) => (i.status ?? "open") === "open").length;
  const reviewOutcome = state.review_outcome ?? null;
  const slices = dag?.slices ?? [];
  const landed = state.completed_slices.length;
  let outcome;
  if (status === "aborted") outcome = "ABORTED";
  else if (status === "completed") outcome = reviewOutcome ?? (tier === "S" ? "LOCAL_GATE_PASSED" : "COMPLETED");
  else if (status === "awaiting_user") outcome = "USER_ESCALATION";
  else outcome = "IN_PROGRESS";
  const sliceText = slices.length > 0 ? `${landed}/${slices.length} slice(s) landed` : "no slices planned yet";
  const changeText = changedFiles.length > 0 ? `, ${changedFiles.length} file(s) changed` : "";
  const repairs = state.repair_rounds_used ?? 0;
  let summary;
  if (status === "completed") {
    const reviewText = tier === "S" ? "Fast track: verified by the local gate only." : `Blind review: ${reviewOutcome ?? "not run"}${repairs > 0 ? ` after ${repairs} repair round(s)` : ""}.`;
    summary = `Tier ${tier} mission "${brief.title}" completed: ${sliceText} on ${branch ?? "the integration branch"}${changeText}. ${reviewText}`;
  } else if (status === "aborted") {
    summary = `Tier ${tier} mission "${brief.title}" was aborted at step ${state.next_decision_required}: ${sliceText}${changeText}.`;
  } else if (status === "awaiting_user") {
    summary = `Tier ${tier} mission "${brief.title}" is waiting for a human decision (${openCount} unresolved P0/P1 issue(s), ${state.active_failures.length} failure(s)): ${sliceText}.`;
  } else if (status === "stalled") {
    summary = `Tier ${tier} mission "${brief.title}" has no running supervisor; it can be resumed from step ${state.next_decision_required}: ${sliceText}.`;
  } else {
    summary = `Tier ${tier} mission "${brief.title}" is ${status} at step ${state.next_decision_required}: ${sliceText}${changeText}.`;
  }
  const mailbox = new Mailbox(runDir, missionId, cfg.schemas);
  const stats = opts.stats ?? supervisor?.stats ?? stored?.stats ?? {};
  const started = state.started_at ? Date.parse(state.started_at) : NaN;
  const ended = status === "completed" || status === "aborted" ? Date.parse(state.updated_at ?? "") : Date.now();
  return {
    ok: true,
    engine_version: ENGINE_VERSION,
    generated_at: nowIso(),
    final,
    mission_id: missionId,
    title: brief.title,
    headline: typeof view.headline === "string" && view.headline ? view.headline : brief.title,
    objective: brief.objective,
    workspace,
    run_dir: runDir,
    status,
    outcome,
    summary,
    tier,
    phase: view.phase ?? members.phase ?? null,
    next_decision_required: state.next_decision_required,
    supervisor: {
      pid: supervisor?.pid ?? null,
      alive,
      state: supervisor?.state ?? null,
      exit_reason: supervisor?.exit_reason ?? null
    },
    integration_branch: branch,
    base_sha: baseSha,
    head_sha: headSha,
    merge_hint: branch && headSha && headSha !== baseSha ? `git merge --ff-only ${branch}` : null,
    result_worktree: resultWorktree,
    changed_files: changedFiles,
    diff_stat: diffStat,
    workstreams: Array.isArray(view.workstreams) ? view.workstreams : [],
    completed_slices: state.completed_slices,
    frozen_contracts: state.frozen_contracts,
    active_failures: state.active_failures,
    gates: dag?.gates ?? null,
    proposals_synthesis: view.proposals?.synthesis ?? (plan ? {
      synthesizer: plan.synthesizer ?? `${modelSpec(cfg, cfg.models.routing.master).display_name} Master`,
      base_winner: plan.base_winner,
      adopted_from_others: plan.adopted_from_others,
      frozen_contracts: plan.frozen_contracts.map((c) => `${c.id} ${c.title}`),
      summary: plan.summary
    } : null),
    review: {
      outcome: reviewOutcome,
      passes: state.review_round,
      repair_rounds_used: repairs,
      max_repair_rounds: cfg.models.review.max_repair_rounds,
      overrule_reason: state.overrule_reason ?? null,
      locked_r1_issues: locked,
      verdicts: reviews?.verdicts ?? [],
      advisory_notes: reviews?.findings?.length ?? 0
    },
    blind_reviews: reviews,
    ratchet: view.ratchet ?? null,
    pending_events: mailbox.list().filter((e) => !e.answered && e.expects_reply !== false).map((e) => ({ event_id: e.event_id, type: e.type, ts: e.ts })),
    attention: Array.isArray(view.attention) ? view.attention : [],
    stats: {
      board_messages: new BoardStore(runDir).headSeq(),
      members: Object.keys(members.members ?? {}).length,
      handoff_cards: beads.handoffs().length,
      agent_invocations: stats.agent_invocations ?? 0,
      peak_context_utilization: stats.peak_context_utilization ?? state.context_utilization ?? 0,
      quota_pauses: stats.quota_pauses ?? 0,
      duration_ms: Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null
    }
  };
}

// src/supervisor.ts
var import_node_path16 = require("node:path");

// src/mission.ts
var import_node_fs11 = require("node:fs");
var import_node_path12 = require("node:path");
var StepFailure = class extends Error {
  constructor(step, message) {
    super(message);
    this.step = step;
    this.name = "StepFailure";
  }
};
function roleTag(role, attrs = {}) {
  const parts = Object.entries(attrs).filter(([, v]) => v !== void 0 && v !== "").map(([k, v]) => `${k}=${String(v).replace(/[\s\]]/g, "_")}`);
  return `[triad role=${role}${parts.length ? " " + parts.join(" ") : ""}]`;
}
var Mission = class {
  constructor(cfg, runDir, workspace) {
    this.cfg = cfg;
    this.runDir = runDir;
    this.workspace = workspace;
    this.runDir = (0, import_node_path12.resolve)(runDir);
    this.workspace = (0, import_node_path12.resolve)(workspace);
    const brief = readJson((0, import_node_path12.join)(this.runDir, "brief.json"));
    if (!brief) throw new Error(`Mission brief not found at ${(0, import_node_path12.join)(this.runDir, "brief.json")}`);
    this.brief = cfg.schemas.assert("mission_brief", brief);
    this.missionId = this.brief.mission_id ?? (0, import_node_path12.basename)(this.runDir);
    this.artifactsDir = ensureDir((0, import_node_path12.join)(this.runDir, "artifacts"));
    this.logsDir = ensureDir((0, import_node_path12.join)(this.runDir, "logs"));
    this.contextPack = this.loadContextPack();
    this.beads = new BeadsStore(this.runDir, cfg.schemas);
    this.state = this.beads.load(this.brief.objective);
    this.state.mission_id = this.missionId;
    this.state.title = this.brief.title;
    this.tier = this.state.tier ?? this.brief.tier ?? "M";
    const phase = { index: 1, total: this.tier === "S" ? 2 : 4, label: "Adaptive Triage" };
    this.board = new BoardStore(this.runDir);
    this.cursors = new CursorTracker(this.runDir);
    this.members = new MembersEmitter(this.runDir, { title: this.brief.title, tier: this.tier, phase });
    this.view = new ViewEmitter(
      this.runDir,
      { headline: this.brief.title, summary: this.brief.objective, tier: this.tier, phase },
      cfg.models.context_budget.view_max_bytes,
      this.cursors
    );
    this.budget = new ContextBudget(cfg);
    this.mailbox = new Mailbox(this.runDir, this.missionId, cfg.schemas);
    this.control = new ControlChannel(this.runDir);
    this.git = new GitWorkspace(
      this.workspace,
      this.missionId,
      cfg.models.worktree.commit_author,
      cfg.models.worktree.symlink_if_present
    );
    this.watchdog = new QuotaWatchdog({
      pattern: new RegExp(cfg.models.quota.pattern, "i"),
      backoffMs: cfg.models.quota.backoff_ms,
      maxRetries: cfg.models.quota.max_retries,
      onPause: (hit) => {
        this.quotaPauses += 1;
        const resume = hit.resumeAt.toISOString();
        this.members.upsert(hit.agent, { status: "paused", activity: `Rate-limited \xB7 resuming ${resume.slice(11, 16)}Z` });
        const post = this.post("system", `**${hit.provider}** hit a rate limit while @${hit.agent} was working. Holding that provider until ${resume}, then retrying.`, { kind: "system" });
        this.view.raise({
          id: `quota-${hit.provider}`,
          kind: "429",
          title: `${hit.provider} rate-limited`,
          detail: hit.detail,
          agent: hit.agent,
          seq: post.seq,
          resume_at: resume
        });
      },
      onResume: (hit) => {
        this.view.clear(`quota-${hit.provider}`);
        this.members.upsert(hit.agent, { status: "working", activity: "Quota window reopened \xB7 retrying" });
        this.post("system", `**${hit.provider}** quota window reopened; @${hit.agent} is retrying.`, { kind: "system" });
      }
    });
    this.runner = new AgentRunner(cfg, {
      control: this.control,
      watchdog: this.watchdog,
      budget: this.budget,
      scratchDir: this.logsDir,
      hooks: {
        onStart: (call, attempt) => {
          const spec = modelSpec(cfg, call.model);
          this.members.upsert(call.agent, {
            status: "working",
            activity: attempt === 0 ? `Booting ${spec.display_name}` : `Retrying on ${spec.display_name}`
          });
        },
        onActivity: (call, line, isStep) => {
          const fromSubagent = line.startsWith("\u21B3 ") && call.subagentMember && this.members.has(call.subagentMember);
          const target = fromSubagent ? call.subagentMember : call.agent;
          const text = fromSubagent ? line.slice(2) : line;
          if (isStep) this.members.step(target, text);
          else this.members.upsert(target, { activity: text, status: "working" });
        },
        onStall: (call, idleMs) => {
          this.view.raise({
            id: `stuck-${call.agent}`,
            kind: "stuck",
            title: `${call.agent} has been silent for ${Math.round(idleMs / 1e3)}s`,
            detail: "No output from the agent process. It is killed if it reaches its hard timeout.",
            agent: call.agent
          });
        },
        onRecover: (call) => this.view.clear(`stuck-${call.agent}`),
        onFinish: (call, outcome) => {
          this.view.clear(`stuck-${call.agent}`);
          this.members.upsert(call.agent, {
            status: "waiting",
            activity: outcome.ok ? "Finished \xB7 awaiting next instruction" : `Failed: ${truncate(outcome.error ?? "error", 100)}`
          });
        }
      }
    });
  }
  missionId;
  brief;
  board;
  cursors;
  members;
  view;
  beads;
  budget;
  mailbox;
  control;
  watchdog;
  runner;
  git;
  artifactsDir;
  logsDir;
  contextPack;
  startedAt = Date.now();
  state;
  tier;
  quotaPauses = 0;
  loadContextPack() {
    const raw = this.brief.context_pack_path;
    if (!raw) return "";
    const file = (0, import_node_path12.isAbsolute)(raw) ? raw : (0, import_node_path12.resolve)(this.workspace, raw);
    const text = readText(file) ?? "";
    const max = this.cfg.models.context_budget.context_pack_max_bytes;
    const buf = Buffer.from(text, "utf8");
    return buf.length > max ? buf.subarray(0, max).toString("utf8") + "\n[context pack truncated to its 2KB contract]" : text;
  }
  // -------------------------------------------------------------- logging and the board
  log(message) {
    const line = `${nowIso()} ${message}
`;
    try {
      (0, import_node_fs11.appendFileSync)((0, import_node_path12.join)(this.logsDir, "supervisor.log"), line);
    } catch {
    }
  }
  /** Registers a member once; later calls only refresh the role. */
  ensureMember(name, role, model, status = "waiting") {
    const spec = typeof model === "string" ? modelSpec(this.cfg, model) : model;
    if (this.members.has(name)) {
      this.members.upsert(name, { role, model: spec.board_model, provider: spec.provider });
    } else {
      const startSeq = this.board.headSeq();
      this.members.upsert(name, { role, model: spec.board_model, provider: spec.provider, status, activity: "", steps: 0, last_read_seq: startSeq });
      this.cursors.markRead(name, startSeq);
    }
  }
  post(agent, text, opts = {}) {
    const member = this.members.get(agent);
    const message = this.board.append({
      agent,
      role: opts.role ?? member?.role ?? (agent === "system" ? "system" : void 0),
      model: opts.model ?? member?.model ?? (agent === "system" ? "triad-engine" : void 0),
      text,
      rosterNames: this.members.names(),
      ...opts
    });
    const registry = buildChannelRegistry(this.board.readAll());
    this.members.setMeta({ channels: registry });
    this.cursors.noteWrite(message.seq);
    this.view.setSeq(message.seq);
    if (member) this.members.upsert(agent, { last_read_seq: Math.max(member.last_read_seq, message.seq) });
    this.cursors.markRead(agent, message.seq);
    for (const mentioned of message.mentions) {
      const target = this.members.get(mentioned);
      if (target) {
        this.members.upsert(mentioned, {
          last_nudged_seq: Math.max(target.last_nudged_seq ?? 0, message.seq)
        });
      }
    }
    return message;
  }
  setPhase(index, label) {
    const phase = { index, total: this.tier === "S" ? 2 : 4, label };
    this.members.setMeta({ phase, tier: this.tier });
    this.view.mutate((view) => {
      view.phase = phase;
      view.tier = this.tier;
    });
  }
  /**
   * Consumes posts written by anyone other than this supervisor. Human posts
   * (the `inject` intervention, or a note typed in the Aux Pane) become
   * steering notes that every later prompt carries.
   */
  ingestBoard() {
    const fresh = [];
    for (const message of this.cursors.ingest(this.board)) {
      if (message.agent !== "user" || message.kind === "system" || message.kind === "control") continue;
      const note = message.text.replace(/^@[\w-]+\s*/, "").trim();
      if (!note) continue;
      fresh.push(note);
      this.state.steering_notes = [...this.state.steering_notes ?? [], truncate(note, 1e3)].slice(-8);
      this.members.upsert("fable-master", { last_read_seq: message.seq });
    }
    this.cursors.save();
    return fresh;
  }
  // -------------------------------------------------------------- state and artifacts
  /** Persists the mission card, and an immutable handoff card when a step finished. */
  saveState(patch = {}, handoffStep) {
    this.state = {
      ...this.state,
      ...patch,
      tier: this.tier,
      context_utilization: Number(this.runner.peakUtilization.toFixed(4))
    };
    this.state = this.beads.save(this.state);
    if (handoffStep) this.beads.writeHandoff(this.state, handoffStep);
    this.cursors.save();
  }
  artifactPath(rel) {
    return (0, import_node_path12.join)(this.artifactsDir, rel);
  }
  writeArtifact(rel, value) {
    const file = this.artifactPath(rel);
    atomicWriteJson(file, value);
    this.state.artifacts = { ...this.state.artifacts ?? {}, [rel.replace(/\.json$/, "")]: (0, import_node_path12.relative)(this.runDir, file) };
    return file;
  }
  readArtifact(rel) {
    return readJson(this.artifactPath(rel));
  }
  /** Mission framing shared by every orchestration prompt. Small by construction. */
  briefSections() {
    const sections = [
      { title: "Mission", body: `${this.brief.title}

${this.brief.objective}` }
    ];
    const criteria = [...this.brief.acceptance_criteria ?? []];
    if (criteria.length) sections.push({ title: "Acceptance criteria", body: criteria.map((c) => `- ${c}`).join("\n") });
    if (this.brief.constraints?.length) sections.push({ title: "Constraints", body: this.brief.constraints.map((c) => `- ${c}`).join("\n") });
    if (this.contextPack.trim()) sections.push({ title: "Context pack (repository blast-radius map)", body: this.contextPack, priority: 3 });
    if (this.state.steering_notes?.length) {
      sections.push({ title: "Steering notes from the human operator (newest last; these override earlier instructions)", body: this.state.steering_notes.map((n) => `- ${n}`).join("\n") });
    }
    return sections;
  }
  // -------------------------------------------------------------- agent calls
  /**
   * Read-only structured call. The reply is validated against the canonical
   * schema; on a failed call or an invalid document the agent gets exactly one
   * repair attempt with the problems spelled out.
   */
  async ask(opts) {
    const schema = opts.providerSchema ?? this.cfg.schemas.providerSchema(opts.schemaName, opts.omit ?? []);
    let problem = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sections = [...opts.sections];
      if (problem) {
        sections.push({
          title: "Your previous reply was rejected",
          body: `${problem}

Return a corrected JSON object that satisfies the schema and fixes every problem listed.`
        });
      }
      sections.push({ body: "Reply with a single JSON object matching the required schema. No prose outside the JSON." });
      const fitted = this.budget.fit(opts.model, sections);
      const outcome = await this.runner.run({
        agent: opts.agent,
        model: opts.model,
        cwd: opts.cwd,
        prompt: fitted.prompt,
        access: "readonly",
        schema,
        timeoutMs: opts.timeoutMs
      });
      if (!outcome.ok) {
        problem = `The call failed: ${outcome.error ?? "unknown error"}`;
        this.log(`${opts.agent} ${opts.role} attempt ${attempt + 1} failed: ${outcome.error}`);
        continue;
      }
      let value = this.cfg.schemas.prune(opts.schemaName, outcome.structured);
      if (opts.postprocess && value && typeof value === "object") value = opts.postprocess(value);
      const issues = this.cfg.schemas.issues(opts.schemaName, value);
      const semantic = issues.length === 0 && opts.validate ? opts.validate(value) : [];
      if (issues.length === 0 && semantic.length === 0) return value;
      problem = issues.length > 0 ? `Schema violations: ${formatIssues(issues)}` : `Problems: ${semantic.join("; ")}`;
      this.log(`${opts.agent} ${opts.role} attempt ${attempt + 1} invalid: ${problem}`);
    }
    throw new StepFailure(opts.role, `${opts.agent} could not produce a valid ${opts.schemaName}: ${problem}`);
  }
  /**
   * Formats any unread visible board messages for `agent` and advances its
   * `last_read_seq` cursor so delivered messages are not re-delivered.
   */
  consumeUnreadFor(agent) {
    const member = this.members.get(agent);
    if (!member) return null;
    const msgs = this.board.readAll();
    if (msgs.length === 0) return null;
    const headSeq = msgs[msgs.length - 1].seq;
    const view = computeMemberBoardView(agent, member, msgs);
    if (headSeq > member.last_read_seq) {
      this.members.upsert(agent, { last_read_seq: headSeq });
      this.cursors.markRead(agent, headSeq);
    }
    if (view.unread.length === 0) return null;
    const lines = view.unread.slice(-16).map((m) => {
      const ch = m.channel && m.channel !== "main" ? ` [#${m.channel}]` : "";
      return `- #${m.seq}${ch} @${m.agent}: ${truncate(m.text.replace(/\s+/g, " ").trim(), 420)}`;
    });
    return {
      title: `Unread swarm board messages for @${agent} (${view.unread.length})`,
      priority: 3,
      body: `${lines.join("\n")}

(You can coordinate directly with peers using your \`swarm_post\`, \`swarm_read\`, \`swarm_wait\`, and \`swarm\` MCP tools.)`
    };
  }
  /**
   * Builds per-agent stdio MCP configuration pointing `claude` and `codex`
   * workers at `triad-engine mcp-board` so they can communicate peer-to-peer.
   */
  workerMcpOptions(agent) {
    if (!(0, import_node_fs11.existsSync)(this.cfg.cliBundle)) return {};
    const mcpDir = ensureDir((0, import_node_path12.join)(this.runDir, "mcp"));
    const safeAgent = agent.replace(/[^A-Za-z0-9_-]/g, "_");
    const mcpConfigFile = (0, import_node_path12.join)(mcpDir, `${safeAgent}.mcp.json`);
    const serverArgs = [this.cfg.cliBundle, "mcp-board", "--run-dir", this.runDir, "--workspace", this.workspace, "--agent", agent];
    atomicWriteJson(mcpConfigFile, {
      mcpServers: {
        triad_board: {
          command: process.execPath,
          args: serverArgs
        }
      }
    });
    return {
      mcpConfigFile,
      extraAllowedTools: [
        "mcp__triad_board__swarm_post",
        "mcp__triad_board__swarm_read",
        "mcp__triad_board__swarm_wait",
        "mcp__triad_board__swarm"
      ],
      codexConfigOverrides: [
        `mcp_servers.triad_board.command=${JSON.stringify(process.execPath)}`,
        `mcp_servers.triad_board.args=${JSON.stringify(serverArgs)}`
      ]
    };
  }
  /** Write-mode call inside a worktree. Failures are returned, not thrown. */
  async work(call) {
    const { sections, ...rest } = call;
    const unread = this.consumeUnreadFor(call.agent);
    const allSections = unread ? [...sections, unread] : sections;
    const fitted = this.budget.fit(call.model, allSections);
    const mcp = this.workerMcpOptions(call.agent);
    return this.runner.run({
      ...mcp,
      ...rest,
      extraAllowedTools: [...mcp.extraAllowedTools ?? [], ...rest.extraAllowedTools ?? []],
      codexConfigOverrides: [...mcp.codexConfigOverrides ?? [], ...rest.codexConfigOverrides ?? []],
      prompt: fitted.prompt,
      access: "write"
    });
  }
  flush() {
    this.members.flushNow();
    this.view.flushNow();
    this.cursors.save();
  }
};

// src/reactive_swarm.ts
var import_node_fs13 = require("node:fs");

// src/swarm_ops.ts
var import_node_fs12 = require("node:fs");
var import_node_path13 = require("node:path");
var WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
var FORBIDDEN_WORKER_NAMES = /* @__PURE__ */ new Set(["all", "here", "main", "coordinator", "system", "user"]);
var COORDINATOR_NAMES = /* @__PURE__ */ new Set(["fable-master", "coordinator", "gemini-liaison", "user"]);
var COORDINATOR_ROLES = /* @__PURE__ */ new Set(["coordinator", "liaison", "operator"]);
function memberHistoryFile(runDir, agent) {
  const safe = agent.replace(/[^A-Za-z0-9_-]/g, "_");
  return (0, import_node_path13.join)(runDir, "beads", "members", `${safe}.json`);
}
function readMemberHistory(runDir, agent) {
  const disk = readJson(memberHistoryFile(runDir, agent));
  return disk && Array.isArray(disk.entries) ? disk : { agent, entries: [] };
}
function appendMemberHistory(runDir, agent, entry, patch = {}) {
  const file = memberHistoryFile(runDir, agent);
  return withFileLock(`${file}.lock`, () => {
    const doc = readMemberHistory(runDir, agent);
    Object.assign(doc, patch);
    doc.entries.push({ ...entry, ts: entry.ts ?? nowIso(), text: truncate(entry.text, 1600) });
    if (doc.entries.length > 24) doc.entries = doc.entries.slice(-24);
    atomicWriteJson(file, doc);
    return doc;
  });
}
function defaultMembersDoc() {
  const phase = { index: 1, total: 4, label: "Swarm Active" };
  return { title: "Triad Swarm", tier: "M", phase, members: {} };
}
function mutateMembersDoc(runDir, fn) {
  const file = (0, import_node_path13.join)(runDir, "members.json");
  const lock = (0, import_node_path13.join)(runDir, "members.json.lock");
  return withFileLock(lock, () => {
    const disk = readJson(file);
    const base = defaultMembersDoc();
    const doc = {
      title: typeof disk?.title === "string" && disk.title ? disk.title : base.title,
      tier: disk?.tier ?? base.tier,
      phase: disk?.phase && typeof disk.phase === "object" ? { ...base.phase, ...disk.phase } : base.phase,
      ...Array.isArray(disk?.channels) ? { channels: disk.channels } : {},
      members: disk?.members && typeof disk.members === "object" && !Array.isArray(disk.members) ? { ...disk.members } : {}
    };
    const result = fn(doc);
    atomicWriteJson(file, doc);
    return result;
  });
}
function updateCursorRead(runDir, agent, seq) {
  withFileLock((0, import_node_path13.join)(runDir, "cursors.json.lock"), () => {
    const cursors = new CursorTracker(runDir);
    cursors.markRead(agent, seq);
    cursors.save();
  });
}
function resolveModelAlias(cfg, query, fallbackAlias) {
  const entries = Object.entries(cfg.models.models);
  if (!query || !query.trim()) {
    const alias = fallbackAlias ?? cfg.models.routing.squads.medium.worker;
    return { alias, spec: modelSpec(cfg, alias) };
  }
  const needle = query.trim().toLowerCase();
  const hit = entries.find(
    ([alias, spec]) => alias.toLowerCase() === needle || spec.slug.toLowerCase() === needle || spec.board_model.toLowerCase() === needle || spec.display_name.toLowerCase() === needle
  );
  if (!hit) {
    const valid = entries.map(([a, s]) => `${a} (${s.display_name})`).join(", ");
    throw new Error(`Unknown model "${query}". Available models in models.json: ${valid}`);
  }
  return { alias: hit[0], spec: hit[1] };
}
function inferAliasFromBoardModel(cfg, boardModel) {
  if (!boardModel) return void 0;
  const needle = boardModel.toLowerCase();
  const entries = Object.entries(cfg.models.models);
  const exact = entries.find(
    ([alias, spec]) => alias.toLowerCase() === needle || spec.board_model.toLowerCase() === needle || spec.slug.toLowerCase() === needle || spec.display_name.toLowerCase() === needle
  );
  return exact?.[0];
}
function isCoordinator(caller, doc) {
  if (COORDINATOR_NAMES.has(caller)) return true;
  const rec = doc.members[caller];
  return Boolean(rec && COORDINATOR_ROLES.has(rec.role));
}
function validateWorkerBaseName(raw) {
  const clean = raw.trim().toLowerCase();
  if (!WORKER_NAME_RE.test(clean) || FORBIDDEN_WORKER_NAMES.has(clean) || clean.startsWith("coordinator-")) {
    throw new Error(
      `Invalid worker name "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,23}$/ and cannot be all, main, here, system, user, or coordinator*.`
    );
  }
  return clean;
}
function swarmPost(opts) {
  const runDir = (0, import_node_path13.resolve)(opts.runDir);
  const text = String(opts.text ?? "").trim();
  if (!text) throw new Error("swarm_post requires non-empty `text`.");
  const channel = opts.channel && opts.channel.trim() && opts.channel.trim().toLowerCase() !== MAIN_CHANNEL ? validateChannelName(opts.channel) : MAIN_CHANNEL;
  const board = new BoardStore(runDir);
  const preMsgs = board.readAll();
  const preRegistry = buildChannelRegistry(preMsgs);
  if (channel !== MAIN_CHANNEL) {
    const existing = preRegistry.find((c) => c.name === channel);
    if (existing?.archived) {
      throw new Error(`Channel "#${channel}" is archived and cannot receive new posts.`);
    }
  }
  const snap = readJson((0, import_node_path13.join)(runDir, "members.json"));
  const senderRec = snap?.members?.[opts.agent];
  if (senderRec && (senderRec.killed || senderRec.status === "killed")) {
    throw new Error(`Member "@${opts.agent}" has been killed and cannot post to the board.`);
  }
  const rosterNames = Object.keys(snap?.members ?? {});
  const message = board.append({
    agent: opts.agent,
    role: opts.role ?? senderRec?.role ?? (opts.agent === "user" ? "operator" : "worker"),
    model: opts.model ?? senderRec?.model ?? (opts.agent === "user" ? "human" : void 0),
    text,
    channel,
    kind: opts.kind ?? "post",
    rosterNames
  });
  const allMsgs = [...preMsgs, message];
  const channels = buildChannelRegistry(allMsgs);
  const wokeMembers = [];
  mutateMembersDoc(runDir, (doc) => {
    doc.channels = channels;
    const sender = doc.members[opts.agent];
    if (sender) {
      sender.last_read_seq = Math.max(sender.last_read_seq ?? 0, message.seq);
      sender.updated_at = nowIso();
    }
    for (const [name, rec] of Object.entries(doc.members)) {
      if (name === opts.agent) continue;
      if (messageWakesMember(name, rec, message, channels)) {
        rec.last_nudged_seq = Math.max(rec.last_nudged_seq ?? 0, message.seq);
        rec.updated_at = nowIso();
        wokeMembers.push(name);
      }
    }
  });
  updateCursorRead(runDir, opts.agent, message.seq);
  const viewFile = (0, import_node_path13.join)(runDir, "view.json");
  const viewDisk = readJson(viewFile);
  if (viewDisk && message.seq > (viewDisk.as_of_seq ?? 0)) {
    viewDisk.as_of_seq = message.seq;
    atomicWriteJson(viewFile, viewDisk);
  }
  return { ok: true, message, woke_members: wokeMembers, channels };
}
function swarmRead(opts) {
  const runDir = (0, import_node_path13.resolve)(opts.runDir);
  const board = new BoardStore(runDir);
  const allMsgs = board.readAll();
  const headSeq = allMsgs.length > 0 ? allMsgs[allMsgs.length - 1].seq : 0;
  const doc = readJson((0, import_node_path13.join)(runDir, "members.json")) ?? defaultMembersDoc();
  const member = doc.members[opts.agent] ?? {
    role: COORDINATOR_NAMES.has(opts.agent) ? "coordinator" : "worker",
    channels: null,
    last_read_seq: 0
  };
  const view = computeMemberBoardView(opts.agent, member, allMsgs);
  let filtered = opts.unreadOnly ? view.unread : view.visible;
  if (typeof opts.sinceSeq === "number" && Number.isFinite(opts.sinceSeq)) {
    filtered = filtered.filter((m) => m.seq > opts.sinceSeq);
  }
  if (opts.channel && opts.channel.trim()) {
    const targetCh = opts.channel.trim().replace(/^#/, "").toLowerCase();
    filtered = filtered.filter((m) => (m.channel || MAIN_CHANNEL) === targetCh);
  }
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  if (filtered.length > limit) filtered = filtered.slice(-limit);
  let nextReadSeq = member.last_read_seq ?? 0;
  if (opts.markRead !== false && headSeq > nextReadSeq) {
    nextReadSeq = headSeq;
    mutateMembersDoc(runDir, (mDoc) => {
      if (mDoc.members[opts.agent]) {
        mDoc.members[opts.agent].last_read_seq = Math.max(mDoc.members[opts.agent].last_read_seq ?? 0, headSeq);
        mDoc.members[opts.agent].updated_at = nowIso();
      }
      mDoc.channels = view.registry;
    });
    updateCursorRead(runDir, opts.agent, headSeq);
  }
  return {
    ok: true,
    agent: opts.agent,
    head_seq: headSeq,
    unread_before: view.unreadCount,
    last_read_seq: nextReadSeq,
    messages: filtered,
    channels: view.registry
  };
}
async function swarmWait(opts) {
  const runDir = (0, import_node_path13.resolve)(opts.runDir);
  const wakeMode = opts.wakeMode === "anything" ? "anything" : "mentions";
  const board = new BoardStore(runDir);
  const control = new ControlChannel(runDir);
  const checkWaking = (baseline) => {
    const msgs = board.readAll();
    const headSeq = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
    const registry = buildChannelRegistry(msgs);
    const doc = readJson((0, import_node_path13.join)(runDir, "members.json")) ?? defaultMembersDoc();
    const rec = doc.members[opts.agent] ?? {
      role: "worker",
      model: "worker",
      provider: "claude",
      status: "waiting",
      activity: "",
      steps: 0,
      last_read_seq: baseline,
      wake_mode: wakeMode,
      updated_at: nowIso()
    };
    if (rec.killed || rec.status === "killed") {
      return { headSeq, killed: true, waking: [], unread: [] };
    }
    const candidateRec = { ...rec, wake_mode: wakeMode, last_read_seq: baseline };
    const waking = msgs.filter((m) => m.seq > baseline && messageWakesMember(opts.agent, candidateRec, m, registry));
    const view = computeMemberBoardView(opts.agent, candidateRec, msgs, registry);
    return { headSeq, killed: false, waking, unread: view.unread };
  };
  const initialDoc = readJson((0, import_node_path13.join)(runDir, "members.json"));
  const baselineSeq = typeof opts.sinceSeq === "number" && Number.isFinite(opts.sinceSeq) ? opts.sinceSeq : initialDoc?.members?.[opts.agent]?.last_read_seq ?? 0;
  const immediate = checkWaking(baselineSeq);
  if (immediate.killed) {
    return { ok: false, woke: false, parked: true, reason: "killed", wake_mode: wakeMode, head_seq: immediate.headSeq, messages: [] };
  }
  if (immediate.waking.length > 0) {
    mutateMembersDoc(runDir, (doc) => {
      const m = doc.members[opts.agent];
      if (m) {
        m.status = "working";
        m.wake_mode = wakeMode;
        m.wait_since = null;
        m.last_read_seq = Math.max(m.last_read_seq ?? 0, immediate.headSeq);
        m.activity = `Woken by @${immediate.waking[immediate.waking.length - 1].agent}`;
        m.updated_at = nowIso();
      }
    });
    updateCursorRead(runDir, opts.agent, immediate.headSeq);
    return {
      ok: true,
      woke: true,
      parked: false,
      wake_mode: wakeMode,
      head_seq: immediate.headSeq,
      messages: immediate.unread.length > 0 ? immediate.unread : immediate.waking
    };
  }
  mutateMembersDoc(runDir, (doc) => {
    const m = doc.members[opts.agent];
    if (m && !m.killed && m.status !== "killed") {
      m.status = "waiting";
      m.wake_mode = wakeMode;
      m.wait_since = nowIso();
      m.activity = wakeMode === "anything" ? "Waiting on board (for any post)" : "Waiting on board (for @mentions)";
      m.updated_at = nowIso();
    }
  });
  if (opts.park || opts.timeoutMs === 0) {
    return {
      ok: true,
      woke: false,
      parked: true,
      wake_mode: wakeMode,
      head_seq: immediate.headSeq,
      messages: []
    };
  }
  const maxWait = Math.max(200, Math.min(18e4, opts.timeoutMs ?? 3e4));
  const deadline = Date.now() + maxWait;
  while (Date.now() < deadline) {
    const ctrlStatus = control.read().status;
    if (ctrlStatus === "aborted" || ctrlStatus === "paused") {
      return {
        ok: true,
        woke: false,
        parked: true,
        reason: ctrlStatus,
        wake_mode: wakeMode,
        head_seq: board.headSeq(),
        messages: []
      };
    }
    await sleep(150);
    const polled = checkWaking(baselineSeq);
    if (polled.killed) {
      return { ok: false, woke: false, parked: true, reason: "killed", wake_mode: wakeMode, head_seq: polled.headSeq, messages: [] };
    }
    if (polled.waking.length > 0) {
      mutateMembersDoc(runDir, (doc) => {
        const m = doc.members[opts.agent];
        if (m) {
          m.status = "working";
          m.wake_mode = wakeMode;
          m.wait_since = null;
          m.last_read_seq = Math.max(m.last_read_seq ?? 0, polled.headSeq);
          m.activity = `Woken by @${polled.waking[polled.waking.length - 1].agent}`;
          m.updated_at = nowIso();
        }
      });
      updateCursorRead(runDir, opts.agent, polled.headSeq);
      return {
        ok: true,
        woke: true,
        parked: false,
        wake_mode: wakeMode,
        head_seq: polled.headSeq,
        messages: polled.unread.length > 0 ? polled.unread : polled.waking
      };
    }
  }
  return {
    ok: true,
    woke: false,
    parked: true,
    timed_out: true,
    wake_mode: wakeMode,
    head_seq: board.headSeq(),
    messages: []
  };
}
function provisionWorkerWorkspace(cfg, runDir, workspace, workerName, mode, callerWorktree) {
  if (!workspace || !(0, import_node_fs12.existsSync)(workspace)) return callerWorktree ?? null;
  if (mode === "inherit") {
    if (callerWorktree && (0, import_node_fs12.existsSync)(callerWorktree)) return callerWorktree;
    return workspace;
  }
  const brief = readJson((0, import_node_path13.join)(runDir, "brief.json"));
  const missionId = brief?.mission_id ?? "swarm";
  const git = new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author, cfg.models.worktree.symlink_if_present);
  try {
    git.assertRepo();
    git.ensureExcluded();
    git.createIntegrationBranch(brief?.base_ref ?? "HEAD");
    const wt = git.provisionWorktree(`member-${workerName}`);
    return wt.path;
  } catch {
    return callerWorktree ?? workspace;
  }
}
function removeWorkerWorkspace(cfg, runDir, workspace, workerName) {
  if (!workspace || !(0, import_node_fs12.existsSync)(workspace)) return;
  const brief = readJson((0, import_node_path13.join)(runDir, "brief.json"));
  const missionId = brief?.mission_id ?? "swarm";
  const git = new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author, cfg.models.worktree.symlink_if_present);
  try {
    git.removeWorktree(`member-${workerName}`);
  } catch {
  }
}
function swarmManage(input) {
  const cfg = input.cfg ?? loadConfig();
  const runDir = (0, import_node_path13.resolve)(input.runDir);
  const caller = input.caller || "user";
  const board = new BoardStore(runDir);
  if (input.action === "models") {
    const models = Object.entries(cfg.models.models).map(([alias, spec]) => ({
      alias,
      slug: spec.slug,
      runtime: spec.runtime,
      provider: spec.provider,
      display_name: spec.display_name,
      board_model: spec.board_model,
      context_window_tokens: spec.context_window_tokens
    }));
    return { ok: true, action: "models", models };
  }
  if (input.action === "status") {
    const msgs = board.readAll();
    const registry = buildChannelRegistry(msgs);
    const doc = readJson((0, import_node_path13.join)(runDir, "members.json")) ?? defaultMembersDoc();
    const members = Object.entries(doc.members).map(([name, rec]) => {
      const view = computeMemberBoardView(name, rec, msgs, registry);
      return {
        name,
        role: rec.role,
        model: rec.model,
        provider: rec.provider,
        status: rec.status,
        activity: rec.activity,
        steps: rec.steps,
        wake_mode: rec.wake_mode ?? "mentions",
        unread: view.unreadCount,
        last_read_seq: rec.last_read_seq,
        last_nudged_seq: rec.last_nudged_seq ?? 0,
        added_by: rec.added_by ?? null,
        workspace_mode: rec.workspace_mode ?? "inherit",
        channels: effectiveChannels(rec.role, rec.channels, name),
        killed: Boolean(rec.killed || rec.status === "killed")
      };
    });
    return {
      ok: true,
      action: "status",
      title: doc.title,
      tier: doc.tier,
      phase: doc.phase,
      head_seq: msgs.length > 0 ? msgs[msgs.length - 1].seq : 0,
      channels: registry,
      members
    };
  }
  if (input.action === "title") {
    const nextTitle = String(input.title ?? "").trim();
    if (!nextTitle) throw new Error("swarm action 'title' requires non-empty `title`.");
    mutateMembersDoc(runDir, (doc) => {
      if (!isCoordinator(caller, doc)) {
        throw new Error(`Only the coordinator can rename the swarm (caller: "@${caller}").`);
      }
      doc.title = truncate(nextTitle, 140);
    });
    const viewFile = (0, import_node_path13.join)(runDir, "view.json");
    const view = readJson(viewFile);
    if (view) {
      view.headline = truncate(nextTitle, 140);
      atomicWriteJson(viewFile, view);
    }
    return { ok: true, action: "title", title: truncate(nextTitle, 140) };
  }
  if (input.action === "add") {
    if (!input.name) throw new Error("swarm action 'add' requires `name`.");
    const baseName = validateWorkerBaseName(input.name);
    const briefText = String(input.brief ?? "").trim();
    if (!briefText) throw new Error("swarm action 'add' requires a public `brief` describing what the worker owns and what done looks like.");
    const currentDoc = readJson((0, import_node_path13.join)(runDir, "members.json")) ?? defaultMembersDoc();
    const callerRec = currentDoc.members[caller];
    if (callerRec && (callerRec.killed || callerRec.status === "killed")) {
      throw new Error(`Killed member "@${caller}" cannot add workers.`);
    }
    const inheritedAlias = inferAliasFromBoardModel(cfg, callerRec?.model);
    const resolvedModel = resolveModelAlias(cfg, input.model, inheritedAlias);
    const wsMode = input.workspaceMode ?? "inherit";
    const tasks = Array.isArray(input.tasks) && input.tasks.length > 0 ? input.tasks.map((t) => String(t)) : null;
    const count = tasks ? tasks.length : Math.max(1, Math.min(16, input.n ?? 1));
    const specs = [];
    if (!tasks && (input.n === void 0 || input.n <= 1)) {
      specs.push({ workerName: baseName, fullBrief: briefText });
    } else {
      for (let i = 0; i < count; i += 1) {
        const suffix = `${baseName}-${i + 1}`;
        validateWorkerBaseName(suffix);
        const sliceNote = tasks ? `

Assigned slice (${i + 1}/${count}): ${tasks[i]}` : "";
        specs.push({ workerName: suffix, fullBrief: `${briefText}${sliceNote}` });
      }
    }
    const startSeq = board.headSeq();
    mutateMembersDoc(runDir, (doc) => {
      for (const s of specs) {
        const existing = doc.members[s.workerName];
        if (existing && (existing.killed || existing.status === "killed")) {
          throw new Error(`Worker "@${s.workerName}" was killed and cannot be revived; add a new worker under a fresh name.`);
        }
        if (existing) {
          throw new Error(`Member "@${s.workerName}" already exists on the roster.`);
        }
      }
      for (const s of specs) {
        const wtPath = provisionWorkerWorkspace(cfg, runDir, input.workspace, s.workerName, wsMode, callerRec?.worktree_path);
        doc.members[s.workerName] = {
          role: input.role?.trim() || (isCoordinator(caller, doc) ? "worker" : "helper"),
          model: resolvedModel.spec.board_model,
          provider: resolvedModel.spec.provider,
          status: "waiting",
          activity: `Added by @${caller} \xB7 awaiting wakeup`,
          steps: 0,
          last_read_seq: startSeq,
          wake_mode: "mentions",
          wait_since: nowIso(),
          added_by: caller,
          workspace_mode: wsMode,
          worktree_path: wtPath,
          brief: truncate(s.fullBrief, 1200),
          updated_at: nowIso()
        };
      }
    });
    if (input.fork) {
      const forkSource = input.fork === "coordinator" ? "fable-master" : input.fork;
      const srcFile = memberHistoryFile(runDir, forkSource);
      for (const s of specs) {
        if ((0, import_node_fs12.existsSync)(srcFile)) {
          const dstFile = memberHistoryFile(runDir, s.workerName);
          ensureDir((0, import_node_path13.join)(dstFile, ".."));
          (0, import_node_fs12.copyFileSync)(srcFile, dstFile);
        }
        appendMemberHistory(
          runDir,
          s.workerName,
          { kind: "brief", text: `Forked from @${forkSource}. Assignment from @${caller}: ${s.fullBrief}` },
          { forked_from: forkSource, model_alias: resolvedModel.alias }
        );
      }
    } else {
      for (const s of specs) {
        appendMemberHistory(
          runDir,
          s.workerName,
          { kind: "brief", text: `Assignment from @${caller}: ${s.fullBrief}` },
          { model_alias: resolvedModel.alias }
        );
      }
    }
    for (const s of specs) {
      updateCursorRead(runDir, s.workerName, startSeq);
    }
    const posts = [];
    if (tasks) {
      for (const s of specs) {
        posts.push(swarmPost({ runDir, agent: caller, text: `@${s.workerName} ${s.fullBrief}` }).message);
      }
    } else if (specs.length > 1) {
      const mentions = specs.map((s) => `@${s.workerName}`).join(" ");
      posts.push(swarmPost({ runDir, agent: caller, text: `${mentions} ${briefText}` }).message);
    } else {
      posts.push(swarmPost({ runDir, agent: caller, text: `@${specs[0].workerName} ${specs[0].fullBrief}` }).message);
    }
    return {
      ok: true,
      action: "add",
      added: specs.map((s) => s.workerName),
      model: resolvedModel.spec.board_model,
      provider: resolvedModel.spec.provider,
      workspace_mode: wsMode,
      posts: posts.map((p) => p.seq)
    };
  }
  if (input.action === "model") {
    const target = (input.name?.trim() || caller).toLowerCase();
    if (!input.model) throw new Error("swarm action 'model' requires `model`.");
    const resolvedModel = resolveModelAlias(cfg, input.model);
    mutateMembersDoc(runDir, (doc) => {
      const rec = doc.members[target];
      if (!rec) throw new Error(`Member "@${target}" does not exist.`);
      if (rec.killed || rec.status === "killed") throw new Error(`Member "@${target}" has been killed and cannot switch models.`);
      if (!isCoordinator(caller, doc) && target !== caller && rec.added_by !== caller) {
        throw new Error(`"@${caller}" may only switch models on itself or helpers it added (not "@${target}").`);
      }
      if (rec.status === "working" && target !== caller) {
        throw new Error(`Member "@${target}" is currently working; wait for it to enter 'waiting' before switching its model.`);
      }
      rec.model = resolvedModel.spec.board_model;
      rec.provider = resolvedModel.spec.provider;
      rec.activity = `Switched to ${resolvedModel.spec.display_name}`;
      rec.updated_at = nowIso();
    });
    appendMemberHistory(
      runDir,
      target,
      { kind: "model_switch", text: `Model switched to ${resolvedModel.spec.display_name} (${resolvedModel.spec.board_model}) by @${caller}.` },
      { model_alias: resolvedModel.alias }
    );
    const notice = swarmPost({
      runDir,
      agent: caller,
      kind: "system",
      text: `Switched @${target} to **${resolvedModel.spec.display_name}** (\`${resolvedModel.spec.board_model}\`).`
    });
    return {
      ok: true,
      action: "model",
      member: target,
      model: resolvedModel.spec.board_model,
      display_name: resolvedModel.spec.display_name,
      provider: resolvedModel.spec.provider,
      seq: notice.message.seq
    };
  }
  if (input.action === "kill") {
    if (!input.name) throw new Error("swarm action 'kill' requires `name`.");
    const target = input.name.trim().toLowerCase();
    if (target === "fable-master" || target === "gemini-liaison") {
      throw new Error(`Core member "@${target}" cannot be killed.`);
    }
    let wsMode = "inherit";
    mutateMembersDoc(runDir, (doc) => {
      const rec = doc.members[target];
      if (!rec) throw new Error(`Member "@${target}" does not exist.`);
      if (!isCoordinator(caller, doc) && rec.added_by !== caller) {
        throw new Error(`"@${caller}" may only kill helpers it added (not "@${target}").`);
      }
      wsMode = rec.workspace_mode ?? "inherit";
      rec.status = "killed";
      rec.killed = true;
      rec.wait_since = null;
      rec.worktree_path = null;
      rec.activity = `Killed by @${caller}`;
      rec.updated_at = nowIso();
    });
    if (wsMode !== "inherit") {
      removeWorkerWorkspace(cfg, runDir, input.workspace, target);
    }
    const post = board.append({
      agent: caller,
      kind: "control",
      text: `Ended worker @${target} permanently.`,
      rosterNames: Object.keys((readJson((0, import_node_path13.join)(runDir, "members.json")) ?? defaultMembersDoc()).members)
    });
    return { ok: true, action: "kill", killed: target, seq: post.seq };
  }
  if (input.action === "channel") {
    const op = input.channelOp ?? "create";
    if (!input.channel) throw new Error(`swarm channel '${op}' requires \`channel\`.`);
    const ch = validateChannelName(input.channel);
    const prevMap = {};
    const nextMap = {};
    let targetMembers = [];
    if (op === "subscribe" || op === "unsubscribe") {
      targetMembers = Array.isArray(input.members) && input.members.length > 0 ? input.members : [caller];
      mutateMembersDoc(runDir, (doc) => {
        for (const mName of targetMembers) {
          const rec = doc.members[mName];
          if (!rec) continue;
          const prev = Array.isArray(rec.channels) ? [...rec.channels] : null;
          prevMap[mName] = prev;
          const eff = effectiveChannels(rec.role, prev, mName);
          if (eff.includes(ALL_CHANNELS)) {
            nextMap[mName] = prev;
            continue;
          }
          const set = new Set(prev ?? []);
          if (op === "subscribe") set.add(ch);
          else set.delete(ch);
          const next = Array.from(set);
          rec.channels = next;
          rec.updated_at = nowIso();
          nextMap[mName] = next;
        }
      });
    }
    const control = {
      op,
      channel: ch,
      ...op === "create" && input.topic ? { topic: truncate(input.topic.trim(), 200) } : {},
      ...targetMembers.length > 0 ? { members: targetMembers, prev: prevMap, next: nextMap } : {}
    };
    const summaryText = op === "create" ? `Created channel #${ch}${input.topic ? ` \u2014 ${truncate(input.topic.trim(), 120)}` : ""}` : op === "archive" ? `Archived channel #${ch}` : op === "subscribe" ? `Subscribed ${targetMembers.map((m) => `@${m}`).join(", ")} to #${ch}` : `Unsubscribed ${targetMembers.map((m) => `@${m}`).join(", ")} from #${ch}`;
    const msg = board.append({
      agent: caller,
      channel: ch,
      kind: "control",
      control,
      text: summaryText
    });
    const registry = buildChannelRegistry(board.readAll());
    mutateMembersDoc(runDir, (doc) => {
      doc.channels = registry;
    });
    if (op === "create") {
      const autoMembers = Array.from(/* @__PURE__ */ new Set([caller, ...input.members ?? []]));
      if (autoMembers.length > 0) {
        swarmManage({
          cfg,
          runDir,
          workspace: input.workspace,
          caller,
          action: "channel",
          channelOp: "subscribe",
          channel: ch,
          members: autoMembers
        });
      }
    }
    return { ok: true, action: "channel", op, channel: ch, seq: msg.seq, channels: buildChannelRegistry(board.readAll()) };
  }
  throw new Error(`Unsupported swarm action "${String(input.action)}"`);
}

// src/reactive_swarm.ts
var NON_CLI_MEMBERS = /* @__PURE__ */ new Set(["system", "user", "monitor"]);
var EVENT_NOTICE_RE = /\(event `[A-Za-z0-9._-]+`/;
var ReactiveSwarm = class {
  constructor(mission) {
    this.mission = mission;
    this.lastBoardSeq = mission.board.headSeq();
  }
  inFlight = /* @__PURE__ */ new Set();
  timer = null;
  stopped = false;
  lastBoardSeq = 0;
  lastActivityAt = Date.now();
  lastStallNudgeSeq = -1;
  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        if (!(err instanceof MissionAborted)) {
          this.mission.log(`ReactiveSwarm tick error: ${err.message}`);
        }
      });
    }, 250);
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
  hasInFlight() {
    return this.inFlight.size > 0;
  }
  /**
   * Scans the board once and dispatches any newly woken `waiting` members.
   * Returns the number of newly launched or in-flight reactive member turns.
   */
  async tick() {
    if (this.stopped) return 0;
    const ctrl = this.mission.control.read().status;
    if (ctrl === "paused" || ctrl === "aborted") return this.inFlight.size;
    this.mission.members.reload();
    const msgs = this.mission.board.readAll();
    const headSeq = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
    if (headSeq > this.lastBoardSeq) {
      this.lastBoardSeq = headSeq;
      this.lastActivityAt = Date.now();
    }
    if (msgs.length === 0) return this.inFlight.size;
    const registry = buildChannelRegistry(msgs);
    const snap = this.mission.members.snapshot();
    const maxParallel = Math.max(1, this.mission.cfg.models.concurrency.max_parallel_slices);
    for (const [name, rec] of Object.entries(snap.members)) {
      if (this.stopped) break;
      if (NON_CLI_MEMBERS.has(name)) continue;
      if (this.inFlight.has(name)) continue;
      if (rec.killed || rec.status !== "waiting" && rec.status !== "done" && rec.status !== "stopped") continue;
      const lastRead = rec.last_read_seq ?? 0;
      const wakingMsgs = msgs.filter((m) => m.seq > lastRead && messageWakesMember(name, rec, m, registry));
      if (wakingMsgs.length === 0) continue;
      if (name === "gemini-liaison" || rec.provider === "antigravity") {
        const peerMentions = wakingMsgs.filter((m) => !EVENT_NOTICE_RE.test(m.text));
        this.mission.members.upsert(name, { last_read_seq: headSeq });
        this.mission.cursors.markRead(name, headSeq);
        if (peerMentions.length > 0) {
          const alreadyPending = this.mission.mailbox.list().some((e) => !e.answered && e.type === "PEER_BOARD_MENTION");
          if (!alreadyPending) {
            this.mission.mailbox.emit(
              "PEER_BOARD_MENTION",
              {
                agent: name,
                head_seq: headSeq,
                messages: peerMentions.map((m) => ({
                  seq: m.seq,
                  ts: m.ts,
                  agent: m.agent,
                  channel: m.channel,
                  text: m.text
                })),
                instructions: "A swarm peer mentioned @gemini-liaison on the board. Reply on the board via `triad_board_post` (and/or submit an acknowledgment via `triad_submit_event_result`)."
              },
              false
            );
          }
        }
        continue;
      }
      if (name === "fable-master") {
        const step = this.mission.state.next_decision_required;
        const parked = step === "await_user_decision" || step === "done";
        const fromPeer = wakingMsgs.some((m) => m.agent !== "user" && m.agent !== "system");
        if (!parked && !fromPeer) continue;
      }
      if (this.inFlight.size >= maxParallel) break;
      this.inFlight.add(name);
      void this.runMemberTurn(name, rec, wakingMsgs, headSeq).finally(() => {
        this.inFlight.delete(name);
      });
    }
    this.checkStall(snap.members, msgs, headSeq);
    return this.inFlight.size;
  }
  /**
   * Drains all pending reactive `@mention` chains until no reactive turns are
   * in flight and no `waiting` CLI member has unprocessed waking messages.
   */
  async drainUntilSettled(maxRounds = 12) {
    for (let round = 0; round < maxRounds; round += 1) {
      if (this.stopped) return;
      const active = await this.tick();
      if (active === 0) {
        await sleep(120);
        const recheck = await this.tick();
        if (recheck === 0) return;
      }
      while (this.inFlight.size > 0 && !this.stopped) {
        await sleep(150);
      }
    }
  }
  async runMemberTurn(agent, rec, wakingMsgs, seenHeadSeq) {
    const { mission } = this;
    const alias = inferAliasFromBoardModel(mission.cfg, rec.model) ?? mission.cfg.models.routing.squads.medium.worker;
    let cwd = mission.workspace;
    if (rec.worktree_path && (0, import_node_fs13.existsSync)(rec.worktree_path)) {
      cwd = rec.worktree_path;
    } else {
      try {
        cwd = mission.git.syncToIntegration("_scout").path;
      } catch {
        cwd = mission.workspace;
      }
    }
    const history = readMemberHistory(mission.runDir, agent);
    const view = computeMemberBoardView(agent, rec, mission.board.readAll());
    const unreadToDeliver = view.unread.length > 0 ? view.unread : wakingMsgs;
    mission.members.upsert(agent, {
      status: "working",
      wait_since: null,
      last_read_seq: Math.max(rec.last_read_seq ?? 0, seenHeadSeq),
      activity: `Responding to @${wakingMsgs[wakingMsgs.length - 1].agent}`
    });
    mission.cursors.markRead(agent, seenHeadSeq);
    mission.flush();
    const beforeTurnHead = mission.board.headSeq();
    appendMemberHistory(mission.runDir, agent, {
      kind: "read",
      seq: seenHeadSeq,
      text: unreadToDeliver.map((m) => `#${m.seq} [#${m.channel}] @${m.agent}: ${m.text}`).join("\n")
    });
    const sections = [
      { body: roleTag("peer_member", { mission: mission.missionId, slice: agent }) },
      {
        body: `You are **@${agent}** (role: \`${rec.role}\`) participating on the live Triad Swarm shared message board.
- Coordinate directly with peers using your \`swarm_post\`, \`swarm_read\`, \`swarm_wait\`, and \`swarm\` MCP tools.
- Address whoever needs your answer with \`@<member>\` (or \`@#<channel>\`) via \`swarm_post\`.
- If you write code in your assigned workspace (\`${cwd}\`), verify it cleanly and do not run destructive git commands.
- Keep board replies concise, factual, and actionable. When your turn's work is done, finish cleanly (you will sleep at 0 tokens in \`waiting\` until mentioned again).`
      }
    ];
    if (rec.brief) {
      sections.push({
        title: `Your assignment brief${rec.added_by ? ` (from @${rec.added_by})` : ""}`,
        priority: 1,
        body: rec.brief
      });
    }
    if (history.entries.length > 0) {
      const prior = history.entries.slice(-10).map((e) => `- [${e.kind}${e.seq ? ` #${e.seq}` : ""}] ${truncate(e.text.replace(/\s+/g, " ").trim(), 320)}`).join("\n");
      sections.push({
        title: "Your recent memory bead",
        priority: 2,
        body: prior
      });
    }
    sections.push({
      title: `New board messages waking @${agent} (${unreadToDeliver.length})`,
      priority: 1,
      body: unreadToDeliver.slice(-16).map((m) => `- #${m.seq} [#${m.channel || "main"}] @${m.agent}: ${m.text}`).join("\n")
    });
    sections.push(...mission.briefSections());
    let outcome;
    try {
      const fitted = mission.budget.fit(alias, sections);
      const mcp = mission.workerMcpOptions(agent);
      outcome = await mission.runner.run({
        ...mcp,
        agent,
        model: alias,
        cwd,
        prompt: fitted.prompt,
        access: "write",
        timeoutMs: mission.cfg.models.timeouts.worker_ms
      });
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`Reactive turn for @${agent} failed: ${err.message}`);
      mission.members.upsert(agent, {
        status: "waiting",
        wait_since: nowIso(),
        activity: `Turn error: ${truncate(err.message, 100)}`
      });
      mission.flush();
      return;
    }
    const afterMsgs = mission.board.readAll();
    const postedViaMcp = afterMsgs.some((m) => m.seq > beforeTurnHead && m.agent === agent && m.kind !== "control");
    if (outcome.ok && !postedViaMcp && outcome.text.trim()) {
      const sender = wakingMsgs[wakingMsgs.length - 1];
      const replyChannel = sender?.channel || "main";
      const replyText = outcome.text.trim();
      swarmPost({
        runDir: mission.runDir,
        agent,
        channel: replyChannel,
        text: truncate(replyText, 2400)
      });
    }
    if (outcome.text.trim()) {
      appendMemberHistory(mission.runDir, agent, {
        kind: "reply",
        seq: mission.board.headSeq(),
        text: outcome.text.trim()
      });
    }
    if ((rec.workspace_mode === "share" || rec.workspace_mode === "branch") && rec.worktree_path && (0, import_node_fs13.existsSync)(rec.worktree_path)) {
      try {
        mission.git.commitAll(rec.worktree_path, `triad(${agent}): swarm worker update`);
      } catch {
      }
    }
    mission.members.reload();
    const latest = mission.members.get(agent);
    if (latest && !latest.killed && latest.status !== "killed") {
      mission.members.upsert(agent, {
        status: "waiting",
        wait_since: nowIso(),
        last_read_seq: Math.max(latest.last_read_seq, mission.board.headSeq()),
        activity: outcome.ok ? "Waiting on board" : `Failed: ${truncate(outcome.error ?? "error", 90)}`
      });
    }
    mission.flush();
  }
  checkStall(members, msgs, headSeq) {
    const stallMs = this.mission.cfg.models.timeouts.idle_stall_ms;
    if (!stallMs || stallMs <= 0) return;
    if (this.inFlight.size > 0) return;
    if (Date.now() - this.lastActivityAt < stallMs) return;
    if (this.lastStallNudgeSeq === headSeq) return;
    const anyWorking = Object.values(members).some((m) => m.status === "working");
    if (anyWorking) return;
    const stalled = Object.entries(members).find(
      ([name, m]) => !NON_CLI_MEMBERS.has(name) && name !== "gemini-liaison" && !m.killed && m.status === "waiting" && (m.last_nudged_seq ?? 0) > (m.last_read_seq ?? 0)
    );
    if (!stalled) return;
    const [blockerName] = stalled;
    this.lastStallNudgeSeq = headSeq;
    this.lastActivityAt = Date.now();
    this.mission.ensureMember("monitor", "monitor", { board_model: "swarm-monitor", provider: "triad" }, "waiting");
    const lastMsg = msgs[msgs.length - 1];
    swarmPost({
      runDir: this.mission.runDir,
      agent: "monitor",
      role: "monitor",
      model: "swarm-monitor",
      text: `[stall] @${blockerName} Swarm has been idle for ${Math.round(stallMs / 1e3)}s since #${lastMsg?.seq ?? headSeq}. Please process your unread mentions or post status to unblock peers.`
    });
  }
};

// src/review_ratchet.ts
var import_node_child_process4 = require("node:child_process");
var import_node_fs14 = require("node:fs");
var import_node_path14 = require("node:path");
var TEST_FILE_RE = /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[A-Za-z0-9]+$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|kt|cs)$/;
function isTestFile(file) {
  return TEST_FILE_RE.test(file);
}
function classifyCommand(command) {
  if (/\b(eslint|lint|ruff|flake8|clippy|rubocop|prettier|fmt)\b/i.test(command)) return "lint";
  if (/\b(test|tests|pytest|jest|vitest|mocha|spec|rspec)\b/i.test(command)) return "test";
  if (/\b(tsc|typecheck|type-check|mypy|pyright|check)\b/i.test(command)) return "typecheck";
  return "build";
}
function detectGates(brief, contextPack, repoDir) {
  const gates = { setup: null, typecheck: null, build: null, lint: null, test: null };
  const line = contextPack.split("\n").find((l) => /gates/i.test(l) && l.includes("`"));
  if (line) {
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const command = match[1].trim();
      if (!command || /^<.*>$/.test(command)) continue;
      const slot = classifyCommand(command);
      if (!gates[slot]) gates[slot] = command;
    }
  }
  if (!gates.typecheck && !gates.build && !gates.lint && !gates.test) {
    const pkg = readJson((0, import_node_path14.join)(repoDir, "package.json"));
    const scripts = pkg?.scripts ?? {};
    if (scripts.typecheck) gates.typecheck = "npm run typecheck";
    if (scripts.build) gates.build = "npm run build";
    if (scripts.lint) gates.lint = "npm run lint";
    if (scripts.test && !/no test specified/i.test(scripts.test)) gates.test = "npm test";
  }
  for (const key of ["setup", "typecheck", "build", "lint", "test"]) {
    const explicit = brief.gates?.[key];
    if (explicit !== void 0) gates[key] = explicit;
  }
  return gates;
}
function parseDiff(diff) {
  const files = /* @__PURE__ */ new Map();
  let current = null;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const path = raw.slice(4).trim().replace(/^b\//, "");
      current = path === "/dev/null" ? null : { added: [], hunks: [] };
      if (current) files.set(path, current);
      continue;
    }
    if (raw.startsWith("--- ") || raw.startsWith("diff --git")) {
      if (raw.startsWith("diff --git")) current = null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      const count = hunk[2] === void 0 ? 1 : Number(hunk[2]);
      if (current && count > 0) current.hunks.push([line, line + count - 1]);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("+")) {
      current.added.push({ line, text: raw.slice(1) });
      line += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      line += 1;
    }
  }
  return files;
}
var CHEAT_RULES = [
  { rule: "skipped test (.skip)", re: /\b(?:describe|it|test|context|suite|bench)\s*\.\s*skip\s*\(/ },
  { rule: "focused test (.only)", re: /\b(?:describe|it|test|context|suite|bench)\s*\.\s*only\s*\(/ },
  { rule: "disabled or focused test (xit / fit)", re: /(?<![.\w$])(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(/, testFilesOnly: true },
  { rule: "skipped test (pytest / unittest)", re: /@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|\bpytest\.skip\s*\(/ },
  { rule: "skipped test (Go)", re: /\bt\.Skip(?:f|Now)?\s*\(/, testFilesOnly: true },
  // Rust keeps unit tests inside the source file, so this one applies everywhere.
  { rule: "ignored test (#[ignore])", re: /#\[ignore(?:\s*=\s*"[^"]*")?\]/ },
  { rule: "ignored test (@Disabled / @Ignore)", re: /@(?:Disabled|Ignore)\b/, testFilesOnly: true },
  {
    rule: "empty assertion",
    re: /\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:true|1)\s*\)|\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)|\bassert(?:\.ok)?\s*\(\s*true\s*\)|\bassert\.(?:equal|strictEqual)\s*\(\s*(true|1)\s*,\s*\1\s*\)|^\s*assert\s+True\s*$|\bassertTrue\s*\(\s*[Tt]rue\s*\)/,
    testFilesOnly: true
  },
  {
    rule: "empty test body",
    re: /\b(?:it|test)\s*\(\s*(['"`])[^'"`]*\1\s*,\s*(?:async\s*)?(?:\(\s*\)\s*=>|function\s*\(\s*\))\s*\{\s*\}\s*\)/,
    testFilesOnly: true
  }
];
function staticCheatScan(diff, deletedFiles = []) {
  const hits = [];
  for (const [file, info] of parseDiff(diff)) {
    const testFile = isTestFile(file);
    for (const { line, text } of info.added) {
      for (const rule of CHEAT_RULES) {
        if (rule.testFilesOnly && !testFile) continue;
        if (rule.re.test(text)) hits.push({ file, line, rule: rule.rule, excerpt: truncate(text.trim(), 120) });
      }
    }
  }
  for (const file of deletedFiles) {
    if (isTestFile(file)) hits.push({ file, line: 0, rule: "deleted test file", excerpt: "(file removed)" });
  }
  return hits;
}
function renderCommand(result, max) {
  const status = result.timedOut ? "TIMED OUT" : result.ok ? "PASS" : `FAIL (exit ${result.code})`;
  return `$ ${result.command}
[${status} in ${(result.durationMs / 1e3).toFixed(1)}s]
${tail(result.output, max)}`;
}
async function runLocalGate(mission, opts) {
  const { git, cfg } = mission;
  const result = { ok: false, stage: "paths", violations: [], cheats: [], commands: [], failure: "", proof: "" };
  if (opts.ownedPaths) {
    const changed = git.changedFiles(opts.worktree, opts.baseSha);
    result.violations = ownedPathViolations(changed, opts.ownedPaths);
    if (result.violations.length > 0) {
      result.failure = `Path violation: these files are outside the slice's owned paths and must not be modified:
${result.violations.map((f) => `- ${f}`).join("\n")}`;
      return result;
    }
  }
  result.stage = "anti_cheat";
  const diff = git.diffAgainst(opts.worktree, opts.baseSha);
  result.cheats = staticCheatScan(diff, git.deletedFiles(opts.worktree, opts.baseSha));
  if (result.cheats.length > 0) {
    result.failure = `Anti-cheat scan rejected the change. Tests may not be skipped, focused, emptied or deleted:
${result.cheats.map((c) => `- ${c.file}${c.line ? `:${c.line}` : ""} ${c.rule}: ${c.excerpt}`).join("\n")}`;
    return result;
  }
  result.stage = "commands";
  for (const key of ["typecheck", "build", "lint", "test"]) {
    const command = opts.gates[key];
    if (!command) continue;
    await mission.control.gate();
    const run = await runCommand(command, opts.worktree, cfg.models.timeouts.gate_command_ms);
    mission.control.check();
    result.commands.push(run);
    if (!run.ok) {
      result.failure = `Local gate failed at ${key}:
${renderCommand(run, 6e3)}`;
      result.proof = result.commands.map((c) => renderCommand(c, 1500)).join("\n\n");
      return result;
    }
  }
  result.ok = true;
  result.stage = "ok";
  result.proof = result.commands.length > 0 ? result.commands.map((c) => renderCommand(c, 1500)).join("\n\n") : "No compile, lint or test command is configured for this repository; only the static anti-cheat scan ran.";
  return result;
}
function buildReviewBundle(mission, opts) {
  const { git, brief, state } = mission;
  const diff = git.diffRange(opts.fromSha, opts.toSha);
  const changedFiles = git.filesBetween(opts.fromSha, opts.toSha);
  const contract = [
    `Objective: ${brief.objective}`,
    brief.acceptance_criteria?.length ? `Acceptance criteria:
${brief.acceptance_criteria.map((c) => `- ${c}`).join("\n")}` : "",
    brief.constraints?.length ? `Constraints:
${brief.constraints.map((c) => `- ${c}`).join("\n")}` : "",
    state.frozen_contracts.length ? `Frozen contracts:
${state.frozen_contracts.map((c) => `- ${c}`).join("\n")}` : ""
  ].filter(Boolean).join("\n\n");
  const dir = ensureDir(mission.artifactPath((0, import_node_path14.join)("review", `r${opts.round}`)));
  const file = (0, import_node_path14.join)(dir, "bundle.md");
  atomicWriteFile(file, `# Contract

${contract}

# Test Proof

${opts.proof}

# Raw Diff

\`\`\`diff
${diff}
\`\`\`
`);
  return {
    file,
    diff,
    changedFiles,
    sections: [
      { title: "Contract", body: contract, priority: 1 },
      { title: "Test proof", body: opts.proof, priority: 4, keepTail: true, minBytes: 800 },
      {
        title: "Raw diff",
        priority: 5,
        minBytes: 4e3,
        body: `Changed files: ${changedFiles.join(", ") || "(none)"}
The complete bundle is at ${file}; the changed tree is checked out in your working directory.

${diff}`
      }
    ]
  };
}
var BLOCKING = ["P0_CRITICAL", "P1_BLOCKING"];
var isBlocking = (f) => BLOCKING.includes(f.severity);
function enforceReproThreshold(verdict, minChars) {
  let demoted = 0;
  const findings = verdict.findings.map((finding) => {
    if (!isBlocking(finding)) return finding;
    const repro = (finding.repro_scenario ?? "").trim();
    if (repro.length >= minChars) return finding;
    demoted += 1;
    return { ...finding, severity: "P2_ADVISORY" };
  });
  const unresolved = (verdict.r1_resolutions ?? []).some((r) => r.status === "UNRESOLVED");
  const blocking = findings.some(isBlocking) || unresolved;
  return {
    demoted,
    verdict: {
      ...verdict,
      findings,
      verdict: blocking ? "CHANGES_REQUESTED" : findings.length > 0 ? "APPROVED_WITH_NOTES" : verdict.verdict === "APPROVED" ? "APPROVED" : "APPROVED_WITH_NOTES"
    }
  };
}
function enforceDeltaScope(verdict, lockedIds, delta, slack = 3) {
  const inPatch = (finding) => {
    if (!finding.file) return false;
    const file = delta.get(finding.file.replace(/^\.\//, ""));
    if (!file) return false;
    if (finding.line === null || finding.line === void 0) return true;
    return file.hunks.some(([start, end]) => finding.line >= start - slack && finding.line <= end + slack);
  };
  const kept = verdict.findings.filter(inPatch);
  const resolutions = (verdict.r1_resolutions ?? []).filter((r) => lockedIds.includes(r.issue_id));
  return {
    discarded: verdict.findings.length - kept.length,
    verdict: { ...verdict, findings: kept, r1_resolutions: resolutions }
  };
}
function findingKey(finding) {
  return `${finding.file ?? ""}:${finding.line ?? ""}:${finding.title.toLowerCase().replace(/\s+/g, " ").slice(0, 60)}`;
}
function trackFindings(verdicts, prefix) {
  const seen = /* @__PURE__ */ new Map();
  for (const verdict of verdicts) {
    for (const finding of verdict.findings) {
      const key = findingKey(finding);
      const existing = seen.get(key);
      if (existing) {
        if (BLOCKING.includes(finding.severity) && !BLOCKING.includes(existing.severity)) {
          Object.assign(existing, finding, { id: existing.id, reviewer: verdict.reviewer, status: "open" });
        }
        continue;
      }
      seen.set(key, { ...finding, id: `${prefix}-${seen.size + 1}`, reviewer: verdict.reviewer, status: isBlocking(finding) ? "open" : "noted" });
    }
  }
  return Array.from(seen.values());
}
function toLockedIssue(finding, id) {
  return {
    id,
    severity: finding.severity === "P0_CRITICAL" ? "P0_CRITICAL" : "P1_BLOCKING",
    title: finding.title,
    file: finding.file ?? null,
    line: finding.line ?? null,
    repro_scenario: finding.repro_scenario ?? null,
    suggestion: finding.suggestion ?? null,
    reviewer: finding.reviewer,
    status: "open",
    locked_r1: true
  };
}
function coerceExternalVerdict(raw, reviewer, model, role) {
  if (!raw || typeof raw !== "object") return null;
  const r = raw;
  const list = Array.isArray(r.findings) ? r.findings : Array.isArray(r.issues) ? r.issues : [];
  const findings = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const f = item;
    const title = typeof f.title === "string" ? f.title : typeof f.description === "string" ? f.description : "";
    if (!title.trim()) continue;
    const severity = ["P0_CRITICAL", "P1_BLOCKING", "P2_ADVISORY", "P3_NIT"].find((s) => s === f.severity) ?? "P2_ADVISORY";
    findings.push({
      severity,
      title,
      file: typeof f.file === "string" ? f.file : null,
      line: typeof f.line === "number" && Number.isInteger(f.line) ? f.line : null,
      repro_scenario: typeof f.repro_scenario === "string" ? f.repro_scenario : typeof f.repro === "string" ? f.repro : null,
      suggestion: typeof f.suggestion === "string" ? f.suggestion : null
    });
  }
  return {
    reviewer,
    model,
    role,
    verdict: "APPROVED_WITH_NOTES",
    summary: typeof r.summary === "string" && r.summary.trim() ? r.summary : `${findings.length} finding(s) reported.`,
    findings: findings.slice(0, 40)
  };
}
var REVIEW_RULES = `You are a blind reviewer. You are given the contract, the raw diff and the test proof, and nothing about who wrote the change or why. Judge only what the code does. You may read the checked-out tree for context; do not modify anything.

Severity is strict:
- P0_CRITICAL or P1_BLOCKING only for a crash, data loss, a security flaw, or a violation of the contract or its acceptance criteria, and only with a concrete repro_scenario: the exact input, steps or command and the wrong result it produces. If you cannot write that repro, the finding is not P0/P1.
- P2_ADVISORY or P3_NIT for everything else: style, naming, optional refactors, speculative concerns, missing nice-to-haves. These never block.
- Do not ask for features, abstractions or hardening the contract does not require.
- verdict is CHANGES_REQUESTED only when you report at least one P0/P1; otherwise APPROVED_WITH_NOTES, or APPROVED with no findings.`;
var DELTA_RULES = `Round 2 is delta-only. Your scope is locked to exactly two things:
1. For each locked Round 1 issue below, decide whether the fix patch resolves it. Return one r1_resolutions entry per issue id, RESOLVED or UNRESOLVED, with evidence.
2. Regressions introduced on lines the fix patch touched. A regression is P0/P1 only with a concrete repro_scenario.
Findings about code the fix patch did not touch are out of scope and will be discarded. Do not raise new nitpicks.
verdict is CHANGES_REQUESTED only if an issue is UNRESOLVED or you report a P0/P1 regression.`;
var REVIEWER_NAMES = { astra: "astra-reviewer", fable: "fable-reviewer" };
async function waitForUrl(url, timeoutMs, check2) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    check2();
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2e3) });
      if (res.status < 500) return true;
    } catch {
    }
    await sleep(500);
  }
  return false;
}
async function browserQa(mission, dag, cwd) {
  const plan = dag.browser_qa;
  if (!plan) return { verdict: null, screenshots: [] };
  let server = null;
  try {
    if (plan.start_cmd) {
      server = (0, import_node_child_process4.spawn)(plan.start_cmd, { cwd, shell: true, stdio: "ignore", detached: true });
      const up = await waitForUrl(plan.url, 9e4, () => mission.control.check());
      if (!up) {
        mission.view.raise({ id: "browser-qa-server", kind: "warning", title: "Dev server did not come up for browser QA", detail: `${plan.start_cmd} never answered at ${plan.url}.` });
        return { verdict: null, screenshots: [] };
      }
    }
    mission.ensureMember("gemini-vision", "browser-qa", { board_model: "browser-subagent", provider: "antigravity" });
    mission.members.upsert("gemini-vision", { status: "working", activity: `Live QA on ${plan.url}` });
    const event = mission.mailbox.emit("NEED_BROWSER_QA", {
      url: plan.url,
      flows: plan.flows,
      completion_criteria: plan.completion_criteria ?? [],
      worktree: cwd,
      severity_rule: "Report P0_CRITICAL / P1_BLOCKING only with a concrete repro_scenario; everything else is P2_ADVISORY or P3_NIT."
    });
    const post = mission.post("fable-master", `@gemini-liaison Live browser QA requested on ${plan.url} (event \`${event.event_id}\`).`);
    const reply = await mission.mailbox.awaitResponse(event.event_id, {
      timeoutMs: mission.cfg.models.timeouts.event_reply_ms.NEED_BROWSER_QA,
      check: () => mission.control.check()
    });
    mission.members.upsert("gemini-vision", { status: "waiting", activity: reply ? "QA evidence delivered" : "No QA reply" });
    if (!reply) {
      mission.view.raise({ id: "browser-qa-timeout", kind: "warning", title: "Browser QA did not reply in time", detail: "Blind review continues without screenshot evidence." });
      return { verdict: null, screenshots: [] };
    }
    const shots = [];
    const rawShots = Array.isArray(reply.screenshots) ? reply.screenshots : [];
    rawShots.forEach((raw, i) => {
      const s = typeof raw === "string" ? { path: raw } : raw;
      if (!s || typeof s !== "object") return;
      const path = typeof s.path === "string" ? s.path : void 0;
      const url = typeof s.url === "string" ? s.url : void 0;
      if (!path && !url) return;
      shots.push({
        id: `shot-${event.event_id}-${i + 1}`,
        path,
        url,
        caption: typeof s.caption === "string" ? s.caption : `Browser QA screenshot ${i + 1}`,
        route: typeof s.route === "string" ? s.route : void 0,
        ts: (/* @__PURE__ */ new Date()).toISOString(),
        agent: "gemini-vision",
        seq: post.seq
      });
    });
    return { verdict: coerceExternalVerdict(reply, "gemini-vision", "browser-subagent", "browser-qa"), screenshots: shots };
  } finally {
    if (server?.pid) {
      try {
        process.kill(-server.pid, "SIGTERM");
      } catch {
        server.kill("SIGTERM");
      }
    }
  }
}
async function securityAudit(mission, bundle, sensitive) {
  const hostModel = mission.brief.host_model || mission.members.get("gemini-liaison")?.model || "host-auditor";
  mission.ensureMember("gemini-redteam", "security-auditor", { board_model: hostModel, provider: "antigravity" });
  mission.members.upsert("gemini-redteam", { status: "working", activity: `Red-team audit of ${sensitive.length} sensitive file(s)` });
  const event = mission.mailbox.emit("NEED_SECURITY_AUDIT", {
    bundle_path: bundle.file,
    sensitive_files: sensitive,
    changed_files: bundle.changedFiles,
    objective: mission.brief.objective,
    severity_rule: "Report P0_CRITICAL / P1_BLOCKING only with a concrete repro_scenario; everything else is P2_ADVISORY or P3_NIT.",
    response_shape: { reviewer: "host-redteam", model: hostModel, verdict: "APPROVED_WITH_NOTES | CHANGES_REQUESTED", findings: [] }
  });
  mission.post("fable-master", `@gemini-liaison Security red-team audit requested for sensitive paths (event \`${event.event_id}\`).`);
  const reply = await mission.mailbox.awaitResponse(event.event_id, {
    timeoutMs: mission.cfg.models.timeouts.event_reply_ms.NEED_SECURITY_AUDIT,
    check: () => mission.control.check()
  });
  mission.members.upsert("gemini-redteam", { status: "waiting", activity: reply ? "Audit delivered" : "No audit reply" });
  if (!reply) {
    mission.view.raise({ id: "security-audit-timeout", kind: "warning", title: "Security audit did not reply in time", detail: "Blind review continues with the model reviewers only." });
    return null;
  }
  return coerceExternalVerdict(reply, "gemini-redteam", hostModel, "security-auditor");
}
async function runBlindReview(mission, dag, opts) {
  const { cfg } = mission;
  const review = cfg.models.review;
  const delta = opts.round > 1;
  const bundle = buildReviewBundle(mission, opts);
  const lockedIds = opts.locked.map((i) => i.id);
  const lockedSection = delta ? [
    {
      title: "Locked Round 1 issues",
      priority: 1,
      body: opts.locked.map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ""})` : ""}
  Repro: ${i.repro_scenario ?? "(none)"}`).join("\n")
    }
  ] : [];
  const omit = ["reviewer", "model", "role", "round", "ts", "id", ...delta ? [] : ["r1_resolutions"]];
  const deltaIndex = delta ? parseDiff(bundle.diff) : null;
  const tally = /* @__PURE__ */ new Map();
  const normalise = (key, verdict) => {
    let current = verdict;
    let discarded2 = 0;
    if (deltaIndex) {
      const scoped = enforceDeltaScope(current, lockedIds, deltaIndex);
      discarded2 = scoped.discarded;
      current = scoped.verdict;
    }
    const thresholded = enforceReproThreshold(current, review.repro_min_chars);
    tally.set(key, { demoted: thresholded.demoted, discarded: discarded2 });
    return thresholded.verdict;
  };
  const viaModel = async (model) => {
    const agent = REVIEWER_NAMES[model] ?? `${model}-reviewer`;
    mission.ensureMember(agent, "blind-reviewer", model);
    try {
      const verdict = await mission.ask({
        agent,
        role: delta ? "delta_review" : "review",
        model,
        cwd: opts.cwd,
        schemaName: "blind_verdict",
        omit,
        sections: [
          { body: roleTag(delta ? "delta_review" : "review", { mission: mission.missionId, round: opts.round }) },
          { body: delta ? DELTA_RULES : REVIEW_RULES },
          ...lockedSection,
          ...bundle.sections
        ],
        timeoutMs: cfg.models.timeouts.reviewer_ms,
        // Structured-output dialects cannot express the repro rule, so a model
        // may return P0/P1 without one. Normalise before canonical validation.
        postprocess: (raw) => Array.isArray(raw.findings) ? normalise(agent, raw) : raw,
        validate: (value) => {
          if (!delta) return [];
          const answered = new Set((value.r1_resolutions ?? []).map((r) => r.issue_id));
          const missing = lockedIds.filter((id) => !answered.has(id));
          return missing.length ? [`r1_resolutions is missing a ruling for: ${missing.join(", ")}`] : [];
        }
      });
      return { ...verdict, reviewer: agent, model: cfg.models.models[model].board_model, role: "blind-reviewer", round: opts.round, ts: (/* @__PURE__ */ new Date()).toISOString() };
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`Reviewer ${agent} failed: ${err.message}`);
      mission.view.raise({ id: `review-${agent}`, kind: "warning", title: `${agent} did not return a verdict`, detail: truncate(err.message, 300), agent });
      return null;
    }
  };
  const sensitive = delta ? [] : bundle.changedFiles.filter((f) => matchesAny(f, review.sensitive_paths));
  const touchesUi = !delta && bundle.changedFiles.some((f) => matchesAny(f, review.frontend_paths));
  const [modelVerdicts, audit, qa] = await Promise.all([
    Promise.all(cfg.models.routing.blind_review.map(viaModel)),
    sensitive.length > 0 ? securityAudit(mission, bundle, sensitive) : Promise.resolve(null),
    touchesUi ? browserQa(mission, dag, opts.cwd) : Promise.resolve({ verdict: null, screenshots: [] })
  ]);
  const fromModels = modelVerdicts.filter((v) => v !== null);
  if (fromModels.length === 0) {
    throw new Error("No blind reviewer returned a verdict.");
  }
  const external = [audit, qa.verdict].filter((v) => v !== null);
  const verdicts = [...fromModels, ...external.map((v) => normalise(v.reviewer ?? "external", v))];
  let demoted = 0;
  let discarded = 0;
  for (const count of tally.values()) {
    demoted += count.demoted;
    discarded += count.discarded;
  }
  const tracked = trackFindings(verdicts, `R${opts.round}`);
  const fresh = tracked.filter(isBlocking);
  const notes = tracked.filter((f) => !isBlocking(f));
  let blocking;
  if (!delta) {
    blocking = fresh.map((f, i) => toLockedIssue(f, `R1-${i + 1}`));
  } else {
    const unresolved = /* @__PURE__ */ new Set();
    for (const verdict of verdicts) {
      for (const r of verdict.r1_resolutions ?? []) if (r.status === "UNRESOLVED") unresolved.add(r.issue_id);
    }
    blocking = [
      ...opts.locked.filter((i) => unresolved.has(i.id)),
      ...fresh.map((f, i) => toLockedIssue(f, `R${opts.round}-${i + 1}`))
    ];
  }
  const status = blocking.length > 0 ? "NEEDS_JUDGE" : notes.length > 0 || verdicts.some((v) => v.verdict !== "APPROVED") ? "APPROVED_WITH_NOTES" : "APPROVED";
  const dir = ensureDir(mission.artifactPath((0, import_node_path14.join)("review", `r${opts.round}`)));
  verdicts.forEach((v) => mission.cfg.schemas.assert("blind_verdict", v));
  for (const verdict of verdicts) {
    atomicWriteFile((0, import_node_path14.join)(dir, `verdict_${verdict.reviewer}.json`), JSON.stringify(verdict, null, 2) + "\n");
  }
  return { round: opts.round, verdicts, blocking, notes, status, demoted, discarded, screenshots: qa.screenshots };
}
function projectReviews(mission, round, locked, status, overruleReason) {
  const maxRounds = mission.cfg.models.review.max_repair_rounds;
  const block = {
    round: Math.max(1, Math.min(round.round, Math.max(1, maxRounds))),
    max_rounds: Math.max(1, maxRounds),
    status,
    delta_lock_active: round.round > 1,
    locked_r1_issues: locked.map((i) => ({ ...i, locked_r1: true })),
    findings: round.notes,
    verdicts: round.verdicts.map((v) => ({
      reviewer: v.reviewer ?? "reviewer",
      model: v.model ?? "",
      role: v.role,
      verdict: v.verdict,
      summary: v.summary,
      p0_p1_count: v.findings.filter(isBlocking).length + (v.r1_resolutions ?? []).filter((r) => r.status === "UNRESOLVED").length,
      p2_p3_count: v.findings.filter((f) => !isBlocking(f)).length,
      ts: v.ts
    }))
  };
  if (overruleReason) block.overrule_reason = overruleReason;
  mission.view.mutate((view) => {
    view.reviews = block;
    if (round.screenshots.length > 0) {
      const known = new Set(view.screenshots.map((s) => s.id));
      view.screenshots.push(...round.screenshots.filter((s) => !known.has(s.id)));
    }
  });
}
async function runMasterJudge(mission, opts) {
  const { cfg } = mission;
  const max = cfg.models.review.max_repair_rounds;
  if (opts.repairsUsed >= max) {
    return {
      decision: "USER_ESCALATION",
      summary: `Circuit breaker: ${opts.blocking.length} P0/P1 issue(s) remain after ${opts.repairsUsed} repair round(s).`,
      rulings: opts.blocking.map((i) => ({ issue_id: i.id, ruling: "VALID", reason: "Unresolved when the repair budget ran out." })),
      escalation_reason: `The 2-round repair cap was reached with ${opts.blocking.length} blocking issue(s) still unresolved: ${opts.blocking.map((i) => i.title).join("; ")}`
    };
  }
  const ids = opts.blocking.map((i) => i.id);
  const judgment = await mission.ask({
    agent: "fable-master",
    role: "judge",
    model: cfg.models.routing.judge,
    cwd: opts.cwd,
    schemaName: "master_judgment",
    sections: [
      { body: roleTag("judge", { mission: mission.missionId, round: opts.round }) },
      {
        body: `You are the Master judging blind-review findings. Rule on every issue below.
- VALID: a real crash, security flaw or contract violation within this mission's scope. It will be fixed.
- OVERRULED: out of scope, over-engineering, or a demand the contract does not make, even if the reviewer is technically right. Give the reason.
Then set decision: DELTA_FIX if any issue is VALID; OVERRULE_AND_APPROVE if every issue is OVERRULED (overrule_reason is recorded in the final report); USER_ESCALATION only if the contract itself is ambiguous and a human must decide (explain in escalation_reason).
fix_directives are minimal, issue-scoped repair instructions: fix exactly the VALID issues and nothing else.`
      },
      ...mission.briefSections(),
      {
        title: "Blocking findings",
        priority: 1,
        body: opts.blocking.map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ""})` : ""}
  Repro: ${i.repro_scenario ?? "(none)"}
  Suggested fix: ${i.suggestion ?? "(none)"}`).join("\n")
      }
    ],
    timeoutMs: cfg.models.timeouts.judge_ms,
    validate: (value) => {
      const ruled = new Set(value.rulings.map((r) => r.issue_id));
      const missing = ids.filter((id) => !ruled.has(id));
      return missing.length ? [`rulings is missing: ${missing.join(", ")}`] : [];
    }
  });
  const valid = judgment.rulings.filter((r) => ids.includes(r.issue_id) && r.ruling === "VALID");
  if (judgment.decision !== "USER_ESCALATION") {
    judgment.decision = valid.length > 0 ? "DELTA_FIX" : "OVERRULE_AND_APPROVE";
  }
  const overruled = judgment.rulings.filter((r) => r.ruling === "OVERRULED");
  if (overruled.length > 0 && (judgment.overrule_reason ?? "").trim().length < 12) {
    judgment.overrule_reason = `Overruled as out of scope. ${overruled.map((r) => `${r.issue_id}: ${r.reason}`).join(" | ")}`;
  }
  return cfg.schemas.assert("master_judgment", judgment);
}
async function extractRatchet(mission, fixed, cwd) {
  if (fixed.length === 0) return null;
  const { cfg } = mission;
  const target = ["AGENTS.md", "CLAUDE.md"].find((f) => (0, import_node_fs14.existsSync)((0, import_node_path14.join)(mission.workspace, f))) ?? "AGENTS.md";
  const raw = await mission.ask({
    agent: "fable-master",
    role: "ratchet",
    model: cfg.models.routing.ratchet,
    cwd,
    schemaName: "ratchet_rule",
    omit: ["id", "target_file"],
    sections: [
      { body: roleTag("ratchet", { mission: mission.missionId }) },
      {
        body: `Blind review caught the bug(s) below and they were fixed. Write one Harness Ratchet rule that would have prevented this class of bug: an imperative instruction to future coding agents working in this repository. The rule is at most 3 lines and under 480 characters, specific to this codebase, and checkable. Do not restate the bug; state the practice.`
      },
      {
        title: "Fixed P0/P1 issues",
        body: fixed.map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file})` : ""}
  Repro: ${i.repro_scenario ?? "(none)"}`).join("\n")
      }
    ],
    timeoutMs: cfg.models.timeouts.judge_ms,
    postprocess: (value) => ({ ...value, target_file: target })
  });
  const rule = {
    id: `ratchet-${mission.missionId}`,
    title: raw.title,
    rule: raw.rule.trim(),
    rationale: raw.rationale ?? null,
    target_file: target,
    source_issue: raw.source_issue ?? fixed.map((i) => i.id).join(", ")
  };
  return cfg.schemas.assert("ratchet_rule", rule);
}

// src/squad_runners.ts
var import_node_crypto = require("node:crypto");
var import_node_fs15 = require("node:fs");
var import_node_path15 = require("node:path");
var SQUAD_PREFIX = {
  frontend: "fe",
  backend: "be",
  hardest: "core",
  medium: "mid",
  trivial: "triv",
  multimodal: "img"
};
function memberName(dag, slice, model) {
  const peers = dag.slices.filter((s) => s.squad === slice.squad);
  const base = `${SQUAD_PREFIX[slice.squad]}-${model}`;
  return peers.length > 1 ? `${base}-${peers.findIndex((s) => s.id === slice.id) + 1}` : base;
}
var WORKER_RULES = `You are implementing one slice of a larger mission inside an isolated Git worktree: your current directory. Other slices are being built in parallel by other agents in their own worktrees.

Rules:
- Write only inside the owned paths listed below. Changes anywhere else are reverted by the harness.
- Frozen contracts are read-only. Build against them; if one looks wrong, say so in your summary instead of changing it.
- Do not run git commit, branch, merge, push or stash. The harness commits your work.
- Never skip, focus (.only), empty or delete a test to make a gate pass. A static scan rejects it.
- Implement exactly the spec. No extra features, abstractions or dependencies.
- Before finishing, run the gate commands listed below if you can, and fix what they report.
- End with a short plain-text summary of what you changed.`;
function gateList(gates) {
  return ["typecheck", "build", "lint", "test"].map((k) => gates[k]).filter((c) => Boolean(c));
}
function contractsSection(mission, dag) {
  const fromDag = dag.wave0.contracts.map(
    (c) => `- ${c.id} ${c.title}: ${c.description}${c.files?.length ? ` (defined in ${c.files.join(", ")})` : ""}`
  );
  const lines = fromDag.length > 0 ? fromDag : mission.state.frozen_contracts.map((c) => `- ${c}`);
  return lines.length > 0 ? [{ title: "Frozen contracts (read-only)", body: lines.join("\n"), priority: 2, minBytes: 1500 }] : [];
}
function sliceSections(ctx, role, extra = [], owned) {
  const { mission, dag, slice } = ctx;
  const gates = gateList(dag.gates);
  const notes = mission.state.steering_notes ?? [];
  return [
    { body: roleTag(role, { mission: mission.missionId, slice: slice.id, squad: slice.squad }) },
    { body: WORKER_RULES },
    { title: `Slice ${slice.id}: ${slice.title}`, body: slice.spec, priority: 3, minBytes: 6e3 },
    {
      title: "Acceptance criteria",
      body: slice.acceptance_criteria.map((c) => `- ${c}`).join("\n")
    },
    { title: "Owned paths (the only files you may write)", body: (owned ?? slice.owned_paths).map((p) => `- ${p}`).join("\n") },
    ...contractsSection(mission, dag),
    { title: "Gate commands (run from the current directory)", body: gates.map((g) => `- ${g}`).join("\n") },
    ...extra,
    {
      title: "Steering notes from the human operator (newest last; these override earlier instructions)",
      body: notes.map((n) => `- ${n}`).join("\n")
    }
  ];
}
var summarise = (outcome) => truncate(outcome.text.trim() || "(no summary returned)", 600);
function renderRun(result, max = 4e3) {
  const status = result.timedOut ? "TIMED OUT" : `exit ${result.code}`;
  return `$ ${result.command}
[${status} in ${(result.durationMs / 1e3).toFixed(1)}s]
${tail(result.output, max)}`;
}
async function gateAndRepair(mission, opts) {
  const max = mission.cfg.models.review.max_gate_repair_attempts;
  const notes = [];
  const check2 = () => runLocalGate(mission, { worktree: opts.worktree.path, baseSha: opts.worktree.baseSha, ownedPaths: opts.ownedPaths, gates: opts.gates });
  for (let attempt = 0; ; attempt += 1) {
    let gate = await check2();
    let reverted = [];
    if (!gate.ok && gate.stage === "paths") {
      reverted = gate.violations;
      mission.git.revertPaths(opts.worktree.path, opts.worktree.baseSha, reverted);
      notes.push(`Reverted out-of-bounds edits: ${reverted.join(", ")}`);
      mission.log(`${opts.repairer.agent}: reverted out-of-bounds edits ${reverted.join(", ")}`);
      gate = await check2();
    }
    if (gate.ok) return { ok: true, gate, notes };
    if (attempt >= max) return { ok: false, gate, notes };
    mission.members.upsert(opts.repairer.agent, {
      status: "working",
      activity: `Local gate failed (${gate.stage}) \xB7 repair ${attempt + 1}/${max}`
    });
    const failure = [
      reverted.length > 0 ? `These edits were outside your owned paths and have been reverted. Do not repeat them: ${reverted.join(", ")}` : "",
      gate.failure
    ].filter(Boolean).join("\n\n");
    const outcome = await mission.work({
      agent: opts.repairer.agent,
      model: opts.repairer.model,
      cwd: opts.worktree.path,
      timeoutMs: mission.cfg.models.timeouts.worker_ms,
      allowCommands: opts.allowCommands,
      sections: opts.sections(failure)
    });
    if (!outcome.ok) notes.push(`Repair attempt ${attempt + 1} errored: ${truncate(outcome.error ?? "error", 200)}`);
  }
}
async function runWorker(ctx, opts) {
  const { mission, worktree } = ctx;
  mission.ensureMember(opts.agent, opts.memberRole, opts.model, "working");
  return mission.work({
    agent: opts.agent,
    model: opts.model,
    cwd: worktree.path,
    timeoutMs: mission.cfg.models.timeouts.worker_ms,
    allowCommands: ctx.allowCommands,
    subagents: opts.subagents,
    subagentMember: opts.subagentMember,
    sections: sliceSections(ctx, opts.role, opts.extra ?? [], opts.owned)
  });
}
async function solo(ctx, model, memberRole, extra = []) {
  const agent = memberName(ctx.dag, ctx.slice, model);
  const outcome = await runWorker(ctx, { agent, model, memberRole, role: "worker", extra });
  return { ok: outcome.ok, error: outcome.error, summary: summarise(outcome), owners: [agent], repairer: { agent, model } };
}
async function frontend(ctx) {
  const { mission, dag, slice } = ctx;
  const squad = mission.cfg.models.routing.squads.frontend;
  const lead = memberName(dag, slice, squad.lead);
  const sub = memberName(dag, slice, squad.subagent);
  mission.ensureMember(sub, "frontend-subagent", squad.subagent);
  const outcome = await runWorker(ctx, {
    agent: lead,
    model: squad.lead,
    memberRole: "frontend-lead",
    role: "frontend_lead",
    subagentMember: sub,
    subagents: {
      "ui-builder": {
        description: "Implements one UI component or view from a tight spec, using the design tokens and file paths it is given. Launch several in parallel for independent components.",
        prompt: "You implement exactly the UI component you are asked for, in exactly the files you are told to write, using the design tokens you are given. Icons, logos and illustrations are inline SVG or CSS written as code, never raster placeholders. Do not touch other files and do not run git. Reply with a one-paragraph summary of what you built.",
        model: modelSpec(mission.cfg, squad.subagent).slug
      }
    },
    extra: [
      {
        title: "How to run this slice",
        body: `You lead the frontend squad. First settle the design tokens (colour, type, spacing, radius, motion) and the layout architecture yourself. Then delegate independent components to \`ui-builder\` subagents, several at once where they do not share files, giving each its files, its spec and the tokens. Integrate and polish their output yourself.
- Vector graphics, icons, logos, charts and illustrations are SVG/CSS code. Never add a placeholder raster image.
- Follow the repository's existing component and styling conventions.
- The UI must be accessible: semantic elements, labelled controls, visible focus, sufficient contrast.`
      }
    ]
  });
  mission.members.upsert(sub, { status: "waiting", activity: outcome.ok ? "Subagent work integrated by the lead" : "Idle" });
  return { ok: outcome.ok, error: outcome.error, summary: summarise(outcome), owners: [lead, sub], repairer: { agent: lead, model: squad.lead } };
}
async function backend(ctx) {
  const { mission, dag, slice, worktree } = ctx;
  const { git } = mission;
  const squad = mission.cfg.models.routing.squads.backend;
  const core = memberName(dag, slice, squad.core);
  const integrationPaths = slice.integration_paths ?? [];
  const repairer = { agent: core, model: squad.core };
  const coreOutcome = await runWorker(ctx, {
    agent: core,
    model: squad.core,
    memberRole: "backend-core",
    role: "backend_core",
    extra: integrationPaths.length > 0 ? [
      {
        title: "Layer boundary",
        body: `You build the core logic. The integration layer is wired by another engineer after you, so do not write these paths:
${integrationPaths.map((p) => `- ${p}`).join("\n")}
Expose what the integration layer needs through the frozen contracts.`
      }
    ] : []
  });
  if (!coreOutcome.ok || integrationPaths.length === 0) {
    return { ok: coreOutcome.ok, error: coreOutcome.error, summary: summarise(coreOutcome), owners: [core], repairer };
  }
  const crossed = git.changedFiles(worktree.path, worktree.baseSha).filter((f) => matchesAny(f, integrationPaths));
  if (crossed.length > 0) git.revertPaths(worktree.path, worktree.baseSha, crossed);
  const coreSha = git.commitAll(worktree.path, `triad(${slice.id}): core`) ?? git.head(worktree.path);
  const wiring = memberName(dag, slice, squad.integration);
  const wiringOutcome = await runWorker(ctx, {
    agent: wiring,
    model: squad.integration,
    memberRole: "backend-integration",
    role: "backend_integration",
    owned: integrationPaths,
    extra: [
      {
        title: "Layer boundary",
        body: "The core logic for this slice is already written and committed in this worktree. Wire it into the rest of the system through the integration paths only. Do not edit the core; if it is wrong, say so in your summary."
      },
      { title: "What the core engineer reported", body: summarise(coreOutcome), priority: 4 }
    ]
  });
  const stray = git.changedFiles(worktree.path, coreSha).filter((f) => !matchesAny(f, integrationPaths));
  if (stray.length > 0) git.revertPaths(worktree.path, coreSha, stray);
  return {
    ok: wiringOutcome.ok,
    error: wiringOutcome.error,
    summary: `${summarise(coreOutcome)}
Integration: ${summarise(wiringOutcome)}`,
    owners: [core, wiring],
    repairer
  };
}
async function redToGreen(ctx) {
  const { mission, dag, slice, worktree } = ctx;
  const cfg = mission.cfg;
  const model = cfg.models.routing.squads.hardest.primary;
  const agent = memberName(dag, slice, model);
  const repairer = { agent, model };
  const repro = slice.repro_cmd;
  const owners = [agent];
  mission.ensureMember(agent, "core-engineer", model);
  const run = async () => {
    await mission.control.gate();
    const result = await runCommand(repro, worktree.path, cfg.models.timeouts.gate_command_ms);
    mission.control.check();
    return result;
  };
  const fail = (error, summary = "") => ({ ok: false, error, summary, owners, repairer });
  let red = await run();
  if (red.ok) {
    const authored = await runWorker(ctx, {
      agent,
      model,
      memberRole: "core-engineer",
      role: "red",
      extra: [
        {
          title: "Red phase",
          body: `The reproduction command \`${repro}\` currently passes, so the bug is not captured yet. Write or correct the failing reproduction test only. Do not fix the bug in this step. The command must exit non-zero because of the bug itself.`
        }
      ]
    });
    if (!authored.ok) return fail(authored.error ?? "red phase failed");
    red = await run();
    if (red.ok) return fail(`Red-to-Green: \`${repro}\` passes before any fix, so the bug is not reproduced.`);
  }
  mission.post(agent, `RED proven for slice \`${slice.id}\`: \`${repro}\` fails (${red.timedOut ? "timed out" : `exit ${red.code}`}).`);
  const attempts = cfg.models.review.max_gate_repair_attempts + 1;
  let failing = renderRun(red);
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await runWorker(ctx, {
      agent,
      model,
      memberRole: "core-engineer",
      role: "green",
      extra: [
        {
          title: "Green phase",
          body: `The reproduction command \`${repro}\` fails as shown below. Fix the root cause so that it exits 0. Do not weaken, skip or delete the reproduction.`
        },
        { title: attempt === 0 ? "Failing reproduction" : "Reproduction is still failing", body: failing, priority: 4, keepTail: true, minBytes: 2e3 }
      ]
    });
    const green = await run();
    if (green.ok) {
      mission.post(agent, `GREEN for slice \`${slice.id}\`: \`${repro}\` now passes.`);
      mission.writeArtifact(`slices/${slice.id}/red_to_green.json`, {
        repro_cmd: repro,
        red: { code: red.code, timed_out: red.timedOut, output: tail(red.output, 4e3) },
        green: { code: green.code, output: tail(green.output, 4e3), fix_attempts: attempt + 1 }
      });
      return {
        ok: true,
        summary: summarise(last),
        owners,
        repairer,
        proofExtra: `Red-to-Green (run by the harness)
Before the fix:
${renderRun(red, 1200)}

After the fix:
${renderRun(green, 1200)}`
      };
    }
    failing = renderRun(green);
  }
  return fail(`Red-to-Green: \`${repro}\` still fails after ${attempts} fix attempt(s).`, last ? summarise(last) : "");
}
function hardest(ctx) {
  if (ctx.slice.mode === "red_to_green" && ctx.slice.repro_cmd) return redToGreen(ctx);
  return solo(ctx, ctx.mission.cfg.models.routing.squads.hardest.primary, "core-engineer");
}
function nonEmptyFile(file) {
  try {
    return (0, import_node_fs15.statSync)(file).size > 0;
  } catch {
    return false;
  }
}
function replyPaths(reply) {
  const out = [];
  const push = (value) => {
    if (typeof value === "string" && value.trim()) out.push(value.trim());
    else if (value && typeof value === "object" && typeof value.path === "string") out.push(value.path);
  };
  for (const key of ["path", "file", "image_path", "output_path"]) push(reply[key]);
  for (const key of ["paths", "files", "images", "assets"]) if (Array.isArray(reply[key])) reply[key].forEach(push);
  return out;
}
async function generateAssets(ctx, assets) {
  const { mission, dag, slice, worktree } = ctx;
  const cfg = mission.cfg;
  const gptModel = cfg.models.routing.squads.multimodal.gpt_image;
  const gptAgent = memberName(dag, slice, gptModel);
  const repairer = { agent: gptAgent, model: gptModel };
  const owners = /* @__PURE__ */ new Set();
  const produced = [];
  const viaGpt = async (rel, brief) => {
    owners.add(gptAgent);
    await runWorker(ctx, {
      agent: gptAgent,
      model: gptModel,
      memberRole: "image-generator",
      role: "image_gen",
      owned: [rel],
      extra: [
        {
          title: "Raster asset to generate",
          body: `Generate one raster image with your image generation tool and save it at \`${rel}\` (relative to the current directory). Write nothing else.
Brief: ${brief}
Do not substitute an SVG, a gradient or a placeholder. If you cannot generate images in this environment, say so and write no file.`
        }
      ]
    });
    return nonEmptyFile((0, import_node_path15.join)(worktree.path, rel));
  };
  const viaGemini = async (rel, brief) => {
    const dest = (0, import_node_path15.join)(worktree.path, rel);
    owners.add("gemini-liaison");
    const hostModel = mission.brief.host_model || mission.members.get("gemini-liaison")?.model || "host-liaison";
    mission.ensureMember("gemini-liaison", "liaison", { board_model: hostModel, provider: "antigravity" });
    const event = mission.mailbox.emit("NEED_IMAGE_GEN", {
      slice_id: slice.id,
      brief,
      output_path: dest,
      relative_path: rel,
      worktree: worktree.path,
      instructions: "Generate the raster image for this brief and save it at output_path, or return the generated file's path in `paths`."
    });
    mission.post("fable-master", `@gemini-liaison Raster asset needed for slice \`${slice.id}\`: ${truncate(brief, 200)} (event \`${event.event_id}\`).`);
    const reply = await mission.mailbox.awaitResponse(event.event_id, {
      timeoutMs: cfg.models.timeouts.event_reply_ms.NEED_IMAGE_GEN,
      check: () => mission.control.check()
    });
    if (!reply) return false;
    if (nonEmptyFile(dest)) return true;
    for (const candidate of replyPaths(reply)) {
      const source = (0, import_node_path15.isAbsolute)(candidate) ? candidate : (0, import_node_path15.resolve)(mission.workspace, candidate);
      if (nonEmptyFile(source)) {
        ensureDir((0, import_node_path15.dirname)(dest));
        (0, import_node_fs15.copyFileSync)(source, dest);
        return true;
      }
    }
    return false;
  };
  for (const asset of assets) {
    const rel = asset.path.replace(/^\.\//, "");
    if (!matchesAny(rel, slice.owned_paths)) {
      return { ok: false, error: `Raster asset ${rel} is outside the slice's owned paths.`, summary: "", owners: [...owners], repairer };
    }
    const target = (0, import_node_path15.join)(worktree.path, rel);
    ensureDir((0, import_node_path15.dirname)(target));
    let ok = false;
    if (asset.engine === "gpt") {
      ok = await viaGpt(rel, asset.brief);
    } else if (asset.engine === "gemini") {
      ok = await viaGemini(rel, asset.brief);
    } else {
      const ext = (0, import_node_path15.extname)(rel);
      const stem = ext ? rel.slice(0, -ext.length) : rel;
      const swap = (0, import_node_crypto.createHash)("sha1").update(`${mission.missionId}:${rel}`).digest()[0] % 2 === 1;
      const files = { A: `${stem}.cand-a${ext}`, B: `${stem}.cand-b${ext}` };
      const engines = swap ? { A: "gemini", B: "gpt" } : { A: "gpt", B: "gemini" };
      const make = (label) => engines[label] === "gpt" ? viaGpt(files[label], asset.brief) : viaGemini(files[label], asset.brief);
      const [hasA, hasB] = await Promise.all([make("A"), make("B")]);
      let winner = hasA ? "A" : hasB ? "B" : null;
      if (hasA && hasB) {
        try {
          const pick = await mission.ask({
            agent: "fable-master",
            role: "asset_pick",
            model: cfg.models.routing.judge,
            cwd: worktree.path,
            schemaName: "arena_pick",
            sections: [
              { body: roleTag("asset_pick", { mission: mission.missionId, slice: slice.id }) },
              {
                body: `Two candidate images were generated for the same brief. Open both files, compare them against the brief, and pick the better one. Judge only the images.
Brief: ${asset.brief}
Candidate A: ${files.A}
Candidate B: ${files.B}`
              }
            ],
            timeoutMs: cfg.models.timeouts.judge_ms
          });
          winner = pick.winner;
          mission.post("fable-master", `Image arena for \`${rel}\`: the ${engines[pick.winner]} candidate wins. ${truncate(pick.reason, 240)}`);
        } catch (err) {
          if (err instanceof MissionAborted) throw err;
          mission.log(`Image arena judge failed for ${rel}: ${err.message}`);
        }
      }
      if (winner) {
        (0, import_node_fs15.renameSync)((0, import_node_path15.join)(worktree.path, files[winner]), target);
        ok = true;
      }
      for (const label of ["A", "B"]) (0, import_node_fs15.rmSync)((0, import_node_path15.join)(worktree.path, files[label]), { force: true });
    }
    if (!ok) {
      return { ok: false, error: `No image was produced for ${rel} (engine: ${asset.engine}).`, summary: "", owners: [...owners], repairer };
    }
    produced.push(rel);
  }
  return { ok: true, summary: `Generated ${produced.length} raster asset(s): ${produced.join(", ")}`, owners: [...owners], repairer };
}
function multimodal(ctx) {
  return generateAssets(ctx, ctx.slice.raster_assets ?? []);
}
function pipelineFor(ctx) {
  const routing = ctx.mission.cfg.models.routing.squads;
  if (ctx.override) return solo(ctx, ctx.override, "fast-track");
  switch (ctx.slice.squad) {
    case "frontend":
      return frontend(ctx);
    case "backend":
      return backend(ctx);
    case "hardest":
      return hardest(ctx);
    case "medium":
      return solo(ctx, routing.medium.worker, "engineer");
    case "trivial":
      return solo(ctx, routing.trivial.worker, "engineer");
    case "multimodal":
      return multimodal(ctx);
  }
}
function allowedCommands(dag, slice) {
  return [...gateList(dag.gates), slice.repro_cmd, slice.benchmark_cmd].filter((c) => Boolean(c));
}
function failed(ctx, owners, error, summary = "") {
  const { mission, slice, worktree } = ctx;
  mission.view.upsertWorkstream({ id: slice.id, status: "failed", summary: truncate(error, 300), owners, owner: owners[0] });
  mission.log(`Slice ${slice.id} failed: ${error}`);
  return {
    slice,
    ok: false,
    worktreeId: worktree.id,
    branch: worktree.branch,
    baseSha: worktree.baseSha,
    commit: null,
    files: [],
    owners,
    summary,
    proof: "",
    error
  };
}
async function runSetup(ctx) {
  const setup = ctx.dag.gates.setup;
  if (!setup) return null;
  await ctx.mission.control.gate();
  const result = await runCommand(setup, ctx.worktree.path, ctx.mission.cfg.models.timeouts.gate_command_ms);
  ctx.mission.control.check();
  return result.ok ? null : `Setup command failed:
${renderRun(result, 1500)}`;
}
async function finishSlice(ctx, pipe) {
  const { mission, dag, slice, worktree } = ctx;
  const { git } = mission;
  mission.view.upsertWorkstream({ id: slice.id, status: "review", summary: "Local anti-cheat gate", owners: pipe.owners, owner: pipe.owners[0] });
  const gated = await gateAndRepair(mission, {
    worktree,
    ownedPaths: slice.owned_paths,
    gates: dag.gates,
    repairer: pipe.repairer,
    allowCommands: ctx.allowCommands,
    sections: (failure) => sliceSections(ctx, "repair", [
      {
        title: "The local gate rejected your change. Fix exactly this",
        body: failure,
        priority: 4,
        keepTail: true,
        minBytes: 3e3
      }
    ])
  });
  if (!gated.ok) {
    const max = mission.cfg.models.review.max_gate_repair_attempts;
    mission.writeArtifact(`slices/${slice.id}/gate_failure.json`, { stage: gated.gate.stage, failure: gated.gate.failure, notes: gated.notes });
    return failed(ctx, pipe.owners, `Local gate (${gated.gate.stage}) still failing after ${max} repair attempt(s): ${truncate(firstLine(gated.gate.failure), 240)}`, pipe.summary);
  }
  const files = git.changedFiles(worktree.path, worktree.baseSha);
  git.commitAll(worktree.path, `triad(${slice.id}): ${truncate(slice.title, 60)}`);
  const head = git.head(worktree.path);
  const proof = [gated.gate.proof, pipe.proofExtra].filter(Boolean).join("\n\n");
  mission.view.upsertWorkstream({
    id: slice.id,
    status: "review",
    summary: truncate(firstLine(pipe.summary), 300),
    files,
    owners: pipe.owners,
    owner: pipe.owners[0],
    progress: 0.9
  });
  return {
    slice,
    ok: true,
    worktreeId: worktree.id,
    branch: worktree.branch,
    baseSha: worktree.baseSha,
    commit: head === worktree.baseSha ? null : head,
    files,
    owners: pipe.owners,
    summary: pipe.summary,
    proof
  };
}
async function arenaSlice(mission, dag, slice) {
  const { git, cfg } = mission;
  const squad = cfg.models.routing.squads.hardest;
  const contenders = Array.from(/* @__PURE__ */ new Set([squad.primary, squad.challenger]));
  const allowCommands = allowedCommands(dag, slice);
  const entries = await Promise.all(
    contenders.map(async (model) => {
      const id = `${slice.id}--${model}`;
      git.removeWorktree(id);
      const ctx = { mission, dag, slice, worktree: git.provisionWorktree(id), allowCommands };
      const agent = memberName(dag, slice, model);
      const none = { bench: null, churn: Number.MAX_SAFE_INTEGER };
      try {
        const setupError = await runSetup(ctx);
        if (setupError) return { model, ctx, outcome: failed(ctx, [agent], setupError), ...none };
        const work = await runWorker(ctx, {
          agent,
          model,
          memberRole: "arena-contender",
          role: "arena",
          extra: [
            {
              title: "Arena",
              body: "Another engineer is implementing this same slice independently. The result that passes the gates and measures better is the one that ships, so correctness first, then performance, then simplicity."
            }
          ]
        });
        if (!work.ok) return { model, ctx, outcome: failed(ctx, [agent], work.error ?? "agent failed", summarise(work)), ...none };
        const outcome = await finishSlice(ctx, { ok: true, summary: summarise(work), owners: [agent], repairer: { agent, model } });
        if (!outcome.ok) return { model, ctx, outcome, ...none };
        let bench = null;
        if (slice.benchmark_cmd) {
          await mission.control.gate();
          bench = await runCommand(slice.benchmark_cmd, ctx.worktree.path, cfg.models.timeouts.gate_command_ms);
          mission.control.check();
        }
        const stat = outcome.commit ? git.git(["diff", "--shortstat", `${outcome.baseSha}..${outcome.commit}`]) : "";
        const churn = Array.from(stat.matchAll(/(\d+) (?:insertion|deletion)/g)).reduce((sum, m) => sum + Number(m[1]), 0);
        return { model, ctx, outcome, bench, churn };
      } catch (err) {
        if (err instanceof MissionAborted) throw err;
        return { model, ctx, outcome: failed(ctx, [agent], err.message), ...none };
      }
    })
  );
  const viable = entries.filter((e) => e.outcome.ok);
  const owners = entries.flatMap((e) => e.outcome.owners);
  if (viable.length === 0) {
    const error = `Arena: no contender passed the gate. ${entries.map((e) => `${e.model}: ${e.outcome.error}`).join(" | ")}`;
    mission.view.upsertWorkstream({ id: slice.id, status: "failed", summary: truncate(error, 300), owners });
    return { ...entries[0].outcome, owners, error };
  }
  const benchOk = (e) => e.bench ? e.bench.ok ? 0 : 1 : 0;
  const benchMs = (e) => e.bench?.ok ? e.bench.durationMs : 0;
  const ranked = [...viable].sort((a, b) => benchOk(a) - benchOk(b) || benchMs(a) - benchMs(b) || a.churn - b.churn);
  const winner = ranked[0];
  const basis = viable.length === 1 ? "the only contender to pass the local gate" : slice.benchmark_cmd && benchOk(ranked[0]) + benchMs(ranked[0]) !== benchOk(ranked[1]) + benchMs(ranked[1]) ? `benchmark \`${slice.benchmark_cmd}\`: ${ranked.map((e) => `${e.model} ${e.bench?.ok ? `${e.bench.durationMs}ms` : "failed"}`).join(" vs ")}` : `both passed; smaller change (${ranked.map((e) => `${e.model} ${e.churn} lines`).join(" vs ")})`;
  mission.writeArtifact(`slices/${slice.id}/arena.json`, {
    winner: winner.model,
    basis,
    contenders: entries.map((e) => ({
      model: e.model,
      passed_gate: e.outcome.ok,
      error: e.outcome.error ?? null,
      benchmark_ms: e.bench?.ok ? e.bench.durationMs : null,
      changed_lines: e.outcome.ok ? e.churn : null
    }))
  });
  mission.post("fable-master", `Arena result for slice \`${slice.id}\`: **${modelSpec(cfg, winner.model).display_name}** wins (${basis}).`);
  for (const entry of entries) if (entry !== winner) git.removeWorktree(entry.ctx.worktree.id);
  return { ...winner.outcome, owners, proof: `${winner.outcome.proof}

Arena: ${basis}` };
}
async function runSlice(mission, dag, slice, override) {
  const { git } = mission;
  mission.view.upsertWorkstream({ id: slice.id, title: slice.title, squad: slice.squad, status: "running", progress: 0.1 });
  if (slice.squad === "hardest" && slice.mode === "arena" && !override) return arenaSlice(mission, dag, slice);
  git.removeWorktree(slice.id);
  const ctx = { mission, dag, slice, worktree: git.provisionWorktree(slice.id), allowCommands: allowedCommands(dag, slice), override };
  mission.view.upsertWorkstream({ id: slice.id, worktree: ctx.worktree.path });
  try {
    const setupError = await runSetup(ctx);
    if (setupError) return failed(ctx, [], setupError);
    let pipe = await pipelineFor(ctx);
    if (pipe.ok && slice.squad !== "multimodal" && slice.raster_assets?.length) {
      const assets = await generateAssets(ctx, slice.raster_assets);
      pipe = { ...pipe, ok: assets.ok, error: assets.error, owners: Array.from(/* @__PURE__ */ new Set([...pipe.owners, ...assets.owners])), summary: `${pipe.summary}
${assets.summary}`.trim() };
    }
    if (!pipe.ok) return failed(ctx, pipe.owners, pipe.error ?? "agent failed", pipe.summary);
    return await finishSlice(ctx, pipe);
  } catch (err) {
    if (err instanceof MissionAborted) throw err;
    return failed(ctx, [], err.message);
  }
}
async function freezeWave0(mission, dag) {
  const { git, cfg } = mission;
  const contracts = dag.wave0.contracts;
  const frozen = contracts.length > 0 ? contracts.map((c) => `${c.id} ${c.title}`) : mission.state.frozen_contracts;
  if (contracts.length === 0 && dag.wave0.files.length === 0) {
    mission.post("fable-master", "Wave 0: the slices share no contract, so there is nothing to freeze.");
    return { sha: git.integrationTip(), frozen };
  }
  mission.setPhase(1, "Wave 0 Contract Freeze");
  git.removeWorktree("_wave0");
  const worktree = git.provisionWorktree("_wave0");
  const owned = dag.wave0.files.length > 0 ? dag.wave0.files : ["**"];
  const gates = { typecheck: dag.gates.typecheck, build: dag.gates.typecheck ? null : dag.gates.build, lint: null, test: null };
  const allowCommands = gateList(gates);
  const model = cfg.models.routing.wave0;
  const sections = (extra) => [
    { body: roleTag("wave0", { mission: mission.missionId }) },
    {
      body: `Freeze the Wave 0 contracts in this Git worktree (your current directory). Parallel slices will be built against exactly what you write here, by engineers who cannot talk to each other.
- Write only shared type definitions, interface declarations and function or class stubs with their final signatures. Stub bodies throw a clear "not implemented" error or return the simplest valid value.
- No business logic, no tests, no behaviour.
- Write only the files listed. Do not run git; the harness commits.
- The result must pass the gate command(s) below.
- End with a one-paragraph summary.`
    },
    {
      title: "Contracts to freeze",
      priority: 2,
      minBytes: 3e3,
      body: contracts.map((c) => `- ${c.id} ${c.title}: ${c.description}${c.files?.length ? ` (files: ${c.files.join(", ")})` : ""}`).join("\n")
    },
    { title: "Files you may write", body: owned.map((f) => `- ${f}`).join("\n") },
    { title: "Gate commands", body: allowCommands.map((g) => `- ${g}`).join("\n") },
    ...mission.briefSections(),
    ...extra
  ];
  mission.post("fable-master", `Wave 0: freezing ${contracts.length} shared contract(s) before parallel work starts.`);
  const outcome = await mission.work({ agent: "fable-master", model, cwd: worktree.path, timeoutMs: cfg.models.timeouts.worker_ms, allowCommands, sections: sections([]) });
  if (!outcome.ok) throw new StepFailure("wave0_freeze", `Wave 0 freeze failed: ${outcome.error}`);
  const gated = await gateAndRepair(mission, {
    worktree,
    ownedPaths: owned,
    gates,
    repairer: { agent: "fable-master", model },
    allowCommands,
    sections: (failure) => sections([{ title: "The gate rejected the stubs. Fix exactly this", body: failure, priority: 4, keepTail: true, minBytes: 3e3 }])
  });
  if (!gated.ok) throw new StepFailure("wave0_freeze", `Wave 0 stubs do not pass the gate: ${truncate(firstLine(gated.gate.failure), 300)}`);
  const sha = git.commitAll(worktree.path, "triad(wave0): freeze shared contracts");
  if (sha) git.fastForwardIntegration(sha);
  git.removeWorktree("_wave0");
  mission.post("fable-master", `Wave 0 frozen${sha ? ` at \`${sha.slice(0, 10)}\`` : " (no file changes were needed)"}: ${frozen.join("; ") || "no contracts"}.`);
  return { sha: git.integrationTip(), frozen };
}
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (; ; ) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
async function integrateWave(mission, dag, waveNo, good, failures) {
  const { git, cfg } = mission;
  const unchanged = good.filter((o) => !o.commit);
  let candidates = good.filter((o) => o.commit);
  if (candidates.length === 0) return { landed: unchanged, proof: null };
  if (candidates.length === 1 && candidates[0].baseSha === git.integrationTip()) {
    git.fastForwardIntegration(candidates[0].commit);
    return { landed: good, proof: candidates[0].proof };
  }
  for (; ; ) {
    if (candidates.length === 0) return { landed: unchanged, proof: null };
    const recon = git.reconcile("_recon", candidates.map((o) => ({ id: o.slice.id, branch: o.branch })));
    if (!recon.ok && recon.conflict) {
      const conflict = recon.conflict;
      git.abortMerge(recon.worktree.path);
      const message = `${conflict.sliceId}: merge conflict in ${conflict.files.join(", ") || "unknown files"}`;
      failures.push(message);
      mission.view.upsertWorkstream({ id: conflict.sliceId, status: "failed", summary: message });
      candidates = candidates.filter((o) => o.slice.id !== conflict.sliceId);
      continue;
    }
    const ids = candidates.map((o) => o.slice.id);
    mission.members.upsert("fable-master", { status: "working", activity: `Verifying the merged tree for wave ${waveNo}` });
    const gated = await gateAndRepair(mission, {
      worktree: recon.worktree,
      ownedPaths: null,
      gates: dag.gates,
      repairer: { agent: "fable-master", model: cfg.models.routing.master },
      allowCommands: gateList(dag.gates),
      sections: (failure) => [
        { body: roleTag("reconcile", { mission: mission.missionId, wave: waveNo }) },
        {
          body: `Slices ${ids.join(", ")} each passed the local gate on their own, but the merged tree in this worktree (your current directory) fails it. Fix the integration problem with the smallest change that makes the gate pass. Do not rewrite a slice, do not change a frozen contract, do not skip or delete tests, and do not run git.`
        },
        ...contractsSection(mission, dag),
        { title: "Gate failure on the merged tree", body: failure, priority: 4, keepTail: true, minBytes: 3e3 }
      ]
    });
    if (!gated.ok) {
      failures.push(`wave ${waveNo} reconciliation (${ids.join(", ")}): ${truncate(firstLine(gated.gate.failure), 240)}`);
      for (const id of ids) mission.view.upsertWorkstream({ id, status: "blocked", summary: "Merged tree fails the local gate" });
      return { landed: unchanged, proof: null };
    }
    git.commitAll(recon.worktree.path, `triad: reconcile wave ${waveNo}`);
    git.fastForwardIntegration(git.head(recon.worktree.path));
    git.removeWorktree("_recon");
    return { landed: [...unchanged, ...candidates], proof: gated.gate.proof };
  }
}
async function runWaves(mission, dag, override) {
  const { git, cfg } = mission;
  const waves = computeWaves(dag.slices);
  const done = new Set(mission.state.completed_slices);
  let proof = mission.readArtifact("gate_proof.json")?.proof ?? "";
  for (const slice of dag.slices) {
    mission.view.upsertWorkstream({ id: slice.id, title: slice.title, squad: slice.squad, ...done.has(slice.id) ? { status: "done", progress: 1 } : {} });
  }
  for (let w = 0; w < waves.length; w += 1) {
    const pending = waves[w].filter((s) => !done.has(s.id));
    if (pending.length === 0) continue;
    const waveNo = w + 1;
    if (mission.tier === "S") mission.setPhase(1, "Fast-Track Slice");
    else mission.setPhase(2, `Parallel Worktree Execution \xB7 wave ${waveNo}/${waves.length}`);
    mission.post(
      "fable-master",
      `Dispatching wave ${waveNo}/${waves.length}: ${pending.map((s) => `\`${s.id}\` (${override ? "fast-track" : s.squad})`).join(", ")}.`
    );
    const outcomes = await pool(pending, cfg.models.concurrency.max_parallel_slices, (slice) => runSlice(mission, dag, slice, override));
    const failures = outcomes.filter((o) => !o.ok).map((o) => `${o.slice.id}: ${truncate(o.error ?? "failed", 400)}`);
    const { landed, proof: waveProof } = await integrateWave(mission, dag, waveNo, outcomes.filter((o) => o.ok), failures);
    if (waveProof) proof = waveProof;
    const tip = git.syncToIntegration("_scout");
    for (const outcome of landed) {
      done.add(outcome.slice.id);
      git.removeWorktree(outcome.worktreeId);
      mission.view.upsertWorkstream({
        id: outcome.slice.id,
        status: "done",
        progress: 1,
        files: outcome.files,
        owners: outcome.owners,
        owner: outcome.owners[0],
        worktree: tip.path,
        summary: truncate(firstLine(outcome.summary), 300)
      });
      if (outcome.owners[0]) {
        mission.post(outcome.owners[0], `Slice \`${outcome.slice.id}\` landed on \`${git.integrationBranch}\` (${outcome.files.length} file(s)). ${truncate(firstLine(outcome.summary), 300)}`);
      }
    }
    mission.writeArtifact("gate_proof.json", { proof, head: tip.baseSha });
    mission.saveState({ completed_slices: Array.from(done), active_failures: failures }, `wave_${waveNo}`);
    if (failures.length > 0) return { ok: false, failures, proof, head: tip.baseSha };
  }
  return { ok: true, failures: [], proof, head: git.integrationTip() };
}

// src/triage_arena.ts
var import_node_crypto2 = require("node:crypto");

// src/types.ts
var TIERS = ["S", "M", "L", "XL"];

// src/triage_arena.ts
var rank = (tier) => TIERS.indexOf(tier);
var higher = (a, b) => rank(a) >= rank(b) ? a : b;
function countTouchedFiles(contextPack) {
  const files = /* @__PURE__ */ new Set();
  for (const line of contextPack.split("\n")) {
    if (!/^\s*[-*]\s/.test(line)) continue;
    for (const match of line.matchAll(/`([^`\s]+)`/g)) {
      const token = match[1];
      if (/^<.*>$/.test(token)) continue;
      if (token.includes("/") || /\.[A-Za-z0-9]{1,6}$/.test(token)) files.add(token);
    }
  }
  return files.size;
}
function keywordHits(text, keywords) {
  return keywords.filter((k) => new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i").test(text));
}
function classifyTier(brief, contextPack, tiers) {
  const text = `${brief.title}
${brief.objective}`;
  const touched = countTouchedFiles(contextPack);
  const escalate2 = keywordHits(text, tiers.escalate_keywords);
  const trivial = keywordHits(text, tiers.trivial_keywords);
  const reasons = [];
  let byFiles = "S";
  if (touched > (tiers.S.max_files ?? 1)) byFiles = "M";
  if (touched > (tiers.M.max_files ?? 5)) byFiles = "L";
  if (touched > (tiers.L.max_files ?? 20)) byFiles = "XL";
  const hint = brief.tier ?? null;
  let tier;
  if (hint) {
    tier = higher(hint, byFiles);
    reasons.push(`Carbon hinted Tier ${hint}`);
    if (tier !== hint) reasons.push(`raised to ${tier}: context pack names ${touched} files`);
  } else {
    tier = byFiles;
    if (escalate2.length > 0) {
      tier = higher(tier, "L");
      reasons.push(`architecture-scale wording (${escalate2.join(", ")})`);
    }
    if (tier === "S" && trivial.length === 0) {
      tier = "M";
      reasons.push("no hint and no sign of a trivial edit: defaulting to M");
    } else {
      reasons.push(`context pack names ${touched} file(s)`);
    }
  }
  return { tier, hint, reasons, signals: { touched_files: touched, escalate_hits: escalate2, trivial_hits: trivial } };
}
function fastTrackDag(mission) {
  const { cfg, brief } = mission;
  const trivial = keywordHits(`${brief.title}
${brief.objective}`, cfg.models.tiers.trivial_keywords).length > 0;
  const model = trivial ? cfg.models.routing.fast_track.default : cfg.models.routing.fast_track.logic;
  const dag = {
    mission_id: mission.missionId,
    tier: "S",
    summary: `Fast-track single slice: ${brief.title}`,
    gates: detectGates(brief, mission.contextPack, mission.workspace),
    wave0: { contracts: [], files: [] },
    slices: [
      {
        id: "fast-1",
        title: truncate(brief.title, 120),
        squad: trivial ? "trivial" : "medium",
        mode: "standard",
        depends_on: [],
        owned_paths: ["**"],
        spec: brief.objective,
        acceptance_criteria: brief.acceptance_criteria ?? []
      }
    ],
    browser_qa: null
  };
  return { dag: cfg.schemas.assert("dag_plan", dag), model };
}
var SOURCES = ["gemini", "claude", "gpt"];
function resolveAuthors(mission) {
  const { cfg } = mission;
  const claudeSpec = modelSpec(cfg, cfg.models.routing.rfc.claude);
  const gptSpec = modelSpec(cfg, cfg.models.routing.rfc.gpt);
  const hostModel = mission.brief.host_model || mission.members.get("gemini-liaison")?.model || "host-liaison";
  return {
    gemini: { author: hostModel, model: hostModel, member: "gemini-liaison" },
    claude: { author: claudeSpec.display_name, model: claudeSpec.board_model, member: "rfc-fable" },
    gpt: { author: gptSpec.display_name, model: gptSpec.board_model, member: "rfc-astra" }
  };
}
var PROPOSAL_RULES = `You are one of three architects answering the same brief independently. You cannot see the other proposals; do not ask for them.

Design the smallest architecture that fully meets the brief:
- Prefer extending what the repository already has over new abstractions, layers, or dependencies.
- Name the real files and modules you would touch. Inspect the repository (read-only) before answering.
- Call out the shared types or interfaces that must be frozen before parallel work starts (wave0_contracts).
- List concrete risks with their mitigations, not generic caveats.
- estimated_slices is the number of independently mergeable work slices.`;
function anonymise(missionId, sources) {
  const ordered = [...sources].sort((a, b) => {
    const ha = (0, import_node_crypto2.createHash)("sha1").update(`${missionId}:${a}`).digest("hex");
    const hb = (0, import_node_crypto2.createHash)("sha1").update(`${missionId}:${b}`).digest("hex");
    return ha.localeCompare(hb);
  });
  const labels = ["X", "Y", "Z"];
  const map = {};
  ordered.forEach((source, i) => {
    map[labels[i]] = source;
  });
  return map;
}
function coerceProposal(raw) {
  if (!raw || typeof raw !== "object") return null;
  const r = raw;
  const list = (value) => Array.isArray(value) ? value.filter((v) => v !== null && v !== void 0).map(String) : [];
  const summary = typeof r.summary === "string" ? r.summary : typeof r.overview === "string" ? r.overview : "";
  const architecture = typeof r.architecture === "string" ? r.architecture : summary;
  const decisions = list(r.key_decisions ?? r.decisions);
  if (!summary.trim() || decisions.length === 0) return null;
  const slices = Number(r.estimated_slices);
  const proposal = {
    summary,
    architecture,
    key_decisions: decisions,
    touched_files: list(r.touched_files ?? r.files),
    risks: list(r.risks),
    estimated_slices: Number.isInteger(slices) && slices >= 1 ? Math.min(slices, 24) : Math.max(1, Math.min(decisions.length, 24))
  };
  const contracts = list(r.wave0_contracts);
  if (contracts.length) proposal.wave0_contracts = contracts;
  if (typeof r.test_strategy === "string") proposal.test_strategy = r.test_strategy;
  return proposal;
}
function card(meta, proposal) {
  return {
    author: meta.author,
    model: meta.model,
    summary: proposal.summary,
    architecture: proposal.architecture,
    key_decisions: proposal.key_decisions,
    touched_files: proposal.touched_files,
    risks: proposal.risks,
    estimated_slices: proposal.estimated_slices,
    is_base_winner: false
  };
}
function renderProposals(labels, proposals) {
  return Object.entries(labels).map(([label, source]) => {
    const p = proposals[source];
    return {
      title: `Proposal ${label}`,
      priority: 4,
      minBytes: 1500,
      body: [
        `Summary: ${p.summary}`,
        `Architecture: ${p.architecture}`,
        `Key decisions:
${p.key_decisions.map((d) => `- ${d}`).join("\n")}`,
        `Touched files: ${p.touched_files.join(", ") || "(none listed)"}`,
        `Risks:
${p.risks.map((d) => `- ${d}`).join("\n") || "- (none listed)"}`,
        `Wave 0 contracts: ${(p.wave0_contracts ?? []).join("; ") || "(none listed)"}`,
        `Estimated slices: ${p.estimated_slices}`
      ].join("\n")
    };
  });
}
function restrict(schema, path, labels) {
  let node = schema;
  for (const key of path) {
    const next = node[key];
    if (!next || typeof next !== "object") return;
    node = next;
  }
  delete node.type;
  node.enum = labels;
}
function patchView(mission, patch) {
  mission.view.mutate((view) => {
    view.proposals = { gemini: null, claude: null, gpt: null, stress_test: null, synthesis: null, ...view.proposals ?? {}, ...patch };
  });
}
async function runRfcArena(mission, scoutDir) {
  const { cfg } = mission;
  const routing = cfg.models.routing;
  const authors = resolveAuthors(mission);
  mission.setPhase(1, "Tri-Model Parallel RFC Arena");
  mission.ensureMember("gemini-liaison", "liaison", { board_model: authors.gemini.model, provider: "antigravity" });
  mission.ensureMember("rfc-fable", "architect", routing.rfc.claude);
  mission.ensureMember("rfc-astra", "architect", routing.rfc.gpt);
  const dispatch2 = mission.post(
    "fable-master",
    "@gemini-liaison @rfc-fable @rfc-astra Blind parallel RFC: each of you submits an independent proposal for this mission. Do not read each other's work."
  );
  const proposals = {};
  const accept = (source, proposal) => {
    const stamped = { ...proposal, author: authors[source].author, model: authors[source].model };
    proposals[source] = cfg.schemas.assert("proposal", stamped);
    mission.writeArtifact(`proposal_${source}.json`, stamped);
    patchView(mission, { [source]: card(authors[source], stamped) });
    mission.post(authors[source].member, `Proposal submitted (#${dispatch2.seq}): ${truncate(stamped.summary, 500)}`, { refs: [dispatch2.seq] });
  };
  for (const source of SOURCES) {
    const saved = mission.readArtifact(`proposal_${source}.json`);
    if (saved && cfg.schemas.issues("proposal", saved).length === 0) {
      proposals[source] = saved;
      patchView(mission, { [source]: card(authors[source], saved) });
    }
  }
  const authorSections = () => [
    { body: roleTag("proposal", { mission: mission.missionId }) },
    { body: PROPOSAL_RULES },
    ...mission.briefSections()
  ];
  const viaGemini = async () => {
    if (proposals.gemini) return;
    const pending = mission.mailbox.list().find((e) => e.type === "NEED_GEMINI_PROPOSAL");
    const event = pending ?? mission.mailbox.emit("NEED_GEMINI_PROPOSAL", {
      title: mission.brief.title,
      objective: mission.brief.objective,
      acceptance_criteria: mission.brief.acceptance_criteria ?? [],
      constraints: mission.brief.constraints ?? [],
      context_pack: mission.contextPack,
      instructions: PROPOSAL_RULES,
      response_schema: cfg.schemas.providerSchema("proposal", ["author", "model"])
    });
    mission.members.upsert("gemini-liaison", { status: "working", activity: "Authoring Proposal A (blind)" });
    const timeoutMs = cfg.models.timeouts.event_reply_ms.NEED_GEMINI_PROPOSAL;
    const reply = await mission.mailbox.awaitResponse(event.event_id, { timeoutMs, check: () => mission.control.check() });
    const proposal = reply ? coerceProposal(reply) : null;
    if (proposal) {
      accept("gemini", proposal);
      mission.members.upsert("gemini-liaison", { status: "waiting", activity: "Proposal A delivered" });
    } else {
      mission.members.upsert("gemini-liaison", { status: "waiting", activity: "No usable proposal" });
      mission.view.raise({
        id: "rfc-gemini-missing",
        kind: "warning",
        title: reply ? "Gemini's proposal was not usable" : "Gemini's proposal did not arrive in time",
        detail: "The arena continues with the proposals that were submitted.",
        agent: "gemini-liaison"
      });
    }
  };
  const viaAgent = async (source, model) => {
    if (proposals[source]) return;
    try {
      const proposal = await mission.ask({
        agent: authors[source].member,
        role: "proposal",
        model,
        cwd: scoutDir,
        schemaName: "proposal",
        omit: ["author", "model"],
        sections: authorSections(),
        timeoutMs: cfg.models.timeouts.planner_ms
      });
      accept(source, proposal);
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`RFC proposal from ${source} failed: ${err.message}`);
      mission.view.raise({
        id: `rfc-${source}-missing`,
        kind: "warning",
        title: `${authors[source].author} did not produce a proposal`,
        detail: truncate(err.message, 300),
        agent: authors[source].member
      });
    }
  };
  await Promise.all([viaGemini(), viaAgent("claude", routing.rfc.claude), viaAgent("gpt", routing.rfc.gpt)]);
  const submitted = SOURCES.filter((s) => proposals[s]);
  if (submitted.length === 0) throw new StepFailure("rfc_arena", "No architect produced a usable proposal.");
  const labels = anonymise(mission.missionId, submitted);
  const labelOf = (source) => Object.keys(labels).find((l) => labels[l] === source);
  const labelNames = Object.keys(labels);
  const toSource = (label) => typeof label === "string" && labels[label] ? labels[label] : label;
  mission.setPhase(1, "Anti-Overengineering Stress Test");
  mission.ensureMember("astra-stress", "stress-tester", routing.stress_test);
  let stress = mission.readArtifact("stress_test.json");
  if (!stress) {
    const schema2 = cfg.schemas.providerSchema("stress_test", ["reviewer"]);
    restrict(schema2, ["properties", "recommended_base"], labelNames);
    restrict(schema2, ["properties", "critiques", "items", "properties", "target"], labelNames);
    try {
      stress = await mission.ask({
        agent: "astra-stress",
        role: "stress_test",
        model: routing.stress_test,
        cwd: scoutDir,
        schemaName: "stress_test",
        providerSchema: schema2,
        sections: [
          { body: roleTag("stress_test", { mission: mission.missionId }) },
          {
            body: `Stress-test these anonymous architecture proposals for over-engineering. For each, find the speculative scope: abstractions with one implementation, configurability nobody asked for, new dependencies or services the brief does not need, premature generality. Also flag anything that would not actually meet the brief. Then name the proposal that is the best base to build on (labels: ${labelNames.join(", ")}) and list the complexity that should be pruned from it.`
          },
          ...mission.briefSections(),
          ...renderProposals(labels, proposals)
        ],
        timeoutMs: cfg.models.timeouts.planner_ms,
        postprocess: (raw) => ({
          ...raw,
          recommended_base: toSource(raw.recommended_base),
          critiques: Array.isArray(raw.critiques) ? raw.critiques.map((c) => c && typeof c === "object" ? { ...c, target: toSource(c.target) } : c) : raw.critiques
        })
      });
      const stressDisplay = `${modelSpec(cfg, routing.stress_test).display_name} (-s read-only)`;
      stress.reviewer = stressDisplay;
      mission.writeArtifact("stress_test.json", stress);
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`Stress test failed: ${err.message}`);
      stress = null;
    }
  }
  if (stress) {
    const stressDisplay = `${modelSpec(cfg, routing.stress_test).display_name} (-s read-only)`;
    patchView(mission, {
      stress_test: {
        reviewer: stress.reviewer ?? stressDisplay,
        critiques: stress.critiques.map((c) => `[${c.target}] ${c.issue}`),
        pruned_complexity: stress.pruned_complexity,
        recommended_base: stress.recommended_base
      }
    });
    mission.post("astra-stress", `Stress test: ${truncate(stress.summary, 500)} Recommended base: **${stress.recommended_base}**.`, { refs: [dispatch2.seq] });
  }
  mission.setPhase(1, "Base-Winner Synthesis");
  const schema = cfg.schemas.providerSchema("master_plan", ["mission_id", "synthesizer"]);
  restrict(schema, ["properties", "base_winner"], labelNames);
  restrict(schema, ["properties", "adopted_from_others", "items", "properties", "source"], labelNames);
  restrict(schema, ["properties", "rejected_ideas", "items", "properties", "source"], labelNames);
  const mapSources = (list) => Array.isArray(list) ? list.map((e) => e && typeof e === "object" ? { ...e, source: toSource(e.source) } : e) : list;
  const stressSection = stress ? [
    {
      title: "Stress-test findings",
      priority: 2,
      body: [
        stress.summary,
        ...stress.critiques.map((c) => `- [${labelOf(c.target) ?? c.target}] ${c.issue}`),
        `Prune: ${stress.pruned_complexity.join("; ") || "(nothing)"}`,
        `Recommended base: ${labelOf(stress.recommended_base) ?? stress.recommended_base}`
      ].join("\n")
    }
  ] : [];
  const plan = await mission.ask({
    agent: "fable-master",
    role: "synthesis",
    model: routing.synthesis,
    cwd: scoutDir,
    schemaName: "master_plan",
    providerSchema: schema,
    sections: [
      { body: roleTag("synthesis", { mission: mission.missionId }) },
      {
        body: `Synthesise the master plan. Choose exactly one proposal as the Base Winner (labels: ${labelNames.join(", ")}) and build on its structure. Adopt specific strengths from the other proposals where they improve the base (adopted_from_others, citing the label each came from), and drop what the stress test showed to be speculative. Define the frozen contracts (ids C1, C2, \u2026): the shared types and interfaces that parallel slices will depend on and may not change. Keep the plan as small as the brief allows.`
      },
      ...mission.briefSections(),
      ...stressSection,
      ...renderProposals(labels, proposals)
    ],
    timeoutMs: cfg.models.timeouts.planner_ms,
    postprocess: (raw) => ({
      ...raw,
      base_winner: toSource(raw.base_winner),
      adopted_from_others: mapSources(raw.adopted_from_others),
      ...raw.rejected_ideas !== void 0 ? { rejected_ideas: mapSources(raw.rejected_ideas) } : {}
    }),
    validate: (value) => submitted.includes(value.base_winner) ? [] : [`base_winner must be one of the submitted proposals (${labelNames.join(", ")})`]
  });
  const masterSynthesizer = `${modelSpec(cfg, cfg.models.routing.master).display_name} Master`;
  plan.mission_id = mission.missionId;
  plan.synthesizer = masterSynthesizer;
  mission.writeArtifact("master_plan.json", plan);
  mission.view.mutate((view) => {
    const p = view.proposals;
    if (!p) return;
    for (const source of SOURCES) {
      const entry = p[source];
      if (entry) entry.is_base_winner = source === plan.base_winner;
    }
    p.synthesis = {
      synthesizer: masterSynthesizer,
      base_winner: plan.base_winner,
      adopted_from_others: plan.adopted_from_others,
      frozen_contracts: plan.frozen_contracts.map((c) => `${c.id} ${c.title}`),
      summary: plan.summary
    };
  });
  mission.post(
    "fable-master",
    `Synthesis complete. Base Winner: **${authors[plan.base_winner].author}**. ${truncate(plan.summary, 400)}` + (plan.adopted_from_others.length ? ` Adopted ${plan.adopted_from_others.length} idea(s) from the other proposals.` : ""),
    { refs: [dispatch2.seq] }
  );
  return plan;
}
var DAG_RULES = `Plan the work as a dependency DAG of slices. Inspect the repository (read-only) so that paths and commands are real.

Squads (pick by the nature of the work):
- frontend: UI components, layout, styles. Vector graphics are written as SVG/CSS code.
- backend: server logic, data access, SQL, concurrency. A second model wires cross-module integration; list those wiring files in integration_paths.
- hardest: a bug with a failing reproduction (mode "red_to_green", set repro_cmd to a command that exits non-zero while the bug exists) or a genuinely hard algorithm or design (mode "arena": two models implement it in parallel and the empirically better one is merged; benchmark_cmd is an optional tie-breaker).
- medium: standard modules, refactors, unit tests.
- trivial: configuration, type annotations, scaffolding, documentation.
- multimodal: photorealistic or textured raster images only (raster_assets). Icons, logos, diagrams and illustrations are code, not raster.

Rules:
- owned_paths are the only files a slice may write. Slices that can run in the same wave must own disjoint paths. Tests belong to the slice that owns the code they test.
- depends_on expresses real ordering only; independent slices run in parallel.
- spec must be tight and self-contained: the implementer sees the spec, the acceptance criteria and the frozen contracts, not this conversation.
- wave0 holds shared types and interface stubs that two or more slices depend on. List the files it may create in wave0.files. Leave contracts empty if slices share nothing.
- gates are shell commands run from the repository root. Use the repository's real commands; use null where none exists. Never invent a command.
- Set browser_qa only when the mission changes a user-visible web UI that can be served on localhost; otherwise null.
- Use as few slices as the work honestly needs.`;
async function planDag(mission, scoutDir, plan) {
  const { cfg } = mission;
  const planSections = plan ? [
    {
      title: "Master plan to implement",
      priority: 2,
      minBytes: 2e3,
      body: [
        plan.summary,
        `Architecture: ${plan.architecture}`,
        `Key decisions:
${plan.key_decisions.map((d) => `- ${d}`).join("\n")}`,
        `Frozen contracts:
${plan.frozen_contracts.map((c) => `- ${c.id} ${c.title}: ${c.description}${c.files?.length ? ` (files: ${c.files.join(", ")})` : ""}`).join("\n") || "- (none)"}`,
        `Risks:
${plan.risks.map((d) => `- ${d}`).join("\n") || "- (none)"}`
      ].join("\n")
    }
  ] : [];
  const dag = await mission.ask({
    agent: "fable-master",
    role: "dag_plan",
    model: cfg.models.routing.master,
    cwd: scoutDir,
    schemaName: "dag_plan",
    omit: ["mission_id", "tier"],
    sections: [
      { body: roleTag("dag_plan", { mission: mission.missionId, tier: mission.tier }) },
      { body: DAG_RULES },
      ...mission.briefSections(),
      ...planSections
    ],
    timeoutMs: cfg.models.timeouts.planner_ms,
    validate: (value) => validateDag(value)
  });
  dag.mission_id = mission.missionId;
  dag.tier = mission.tier;
  const detected = detectGates(mission.brief, mission.contextPack, scoutDir);
  for (const key of ["setup", "typecheck", "build", "lint", "test"]) {
    const explicit = mission.brief.gates?.[key];
    if (explicit !== void 0) dag.gates[key] = explicit;
    else if (dag.gates[key] === void 0 || dag.gates[key] === null) dag.gates[key] = detected[key] ?? null;
  }
  return cfg.schemas.assert("dag_plan", dag);
}

// src/supervisor.ts
var STEP_LABELS = {
  triage_and_dispatch: "Adaptive triage",
  rfc_arena: "Running the tri-model RFC arena",
  plan_dag: "Compiling the wave DAG",
  fast_track: "Fast-tracking a single slice",
  wave0_freeze: "Freezing Wave 0 contracts",
  dispatch_waves: "Dispatching DAG waves",
  blind_review: "Coordinating blind review",
  master_judge: "Judging blind-review findings",
  delta_fix: "Directing the delta fix",
  await_user_decision: "Waiting for a human decision",
  ratchet_and_report: "Extracting the ratchet and writing the report"
};
function loadDag(mission) {
  const dag = mission.readArtifact("dag_plan.json");
  if (!dag) throw new StepFailure("dispatch_waves", "dag_plan.json is missing from the run's artifacts.");
  return mission.cfg.schemas.assert("dag_plan", dag);
}
var openIssues = (state) => state.locked_r1_issues.filter((i) => (i.status ?? "open") === "open");
function escalate(mission, input) {
  const unresolved = openIssues(mission.state);
  const event = mission.mailbox.emit("USER_ESCALATION", {
    kind: input.kind,
    title: input.title,
    reason: input.reason,
    unresolved_issues: unresolved,
    active_failures: mission.state.active_failures,
    integration_branch: mission.state.integration_branch ?? null,
    options: [
      { decision: "approve", effect: "Accept the work as it stands and finish the mission." },
      { decision: "retry", effect: "Try again from the failed step. Put any guidance for the swarm in `note`." },
      { decision: "abort", effect: "Stop the mission. Nothing is merged into the user's branch." }
    ],
    response_shape: { decision: "approve | retry | abort", note: "optional guidance" }
  });
  const post = mission.post(
    "fable-master",
    `@gemini-liaison Human decision needed: ${input.title}. ${truncate(input.reason, 600)} (event \`${event.event_id}\`; reply approve, retry or abort.)`
  );
  mission.view.raise({ id: "escalation", kind: "escalation", title: input.title, detail: truncate(input.reason, 600), agent: "fable-master", seq: post.seq });
  mission.view.mutate((view) => {
    if (view.reviews && input.kind === "circuit_breaker") view.reviews.status = "USER_ESCALATION";
  });
  mission.members.upsert("fable-master", { status: "paused", activity: `Escalated to the user: ${input.title}` });
  mission.saveState(
    { status: "awaiting_user", pending_event_id: event.event_id, resume_step: input.resumeStep, next_decision_required: "await_user_decision" },
    "escalation"
  );
}
function parseDecision(reply) {
  const raw = [reply.decision, reply.action, reply.choice, reply.answer].find((v) => typeof v === "string");
  const note = [reply.note, reply.guidance, reply.message, reply.comment].find((v) => typeof v === "string" && v.trim());
  const text = (raw ?? "").toLowerCase();
  let decision = null;
  if (/\b(abort|stop|cancel|halt)\b/.test(text)) decision = "abort";
  else if (/\b(approve|approved|accept|ship|merge|ok|okay|lgtm)\b/.test(text)) decision = "approve";
  else if (/\b(retry|fix|continue|again|proceed|resume)\b/.test(text)) decision = "retry";
  else if (!raw && note) decision = "retry";
  return { decision, note: (note ?? "").trim() };
}
var triage = async (mission) => {
  const { git, cfg, brief } = mission;
  git.assertRepo();
  git.ensureExcluded();
  const baseRef = brief.base_ref ?? "HEAD";
  const branch = git.createIntegrationBranch(baseRef);
  const baseSha = mission.state.base_sha ?? (branch.created ? branch.baseSha : git.mergeBase(baseRef) || branch.baseSha);
  const result = classifyTier(brief, mission.contextPack, cfg.models.tiers);
  mission.tier = result.tier;
  mission.setPhase(1, "Adaptive Triage");
  mission.writeArtifact("triage.json", result);
  const pipeline = cfg.models.tiers[result.tier].pipeline;
  const next = pipeline === "fast_track" ? "fast_track" : pipeline === "rfc_arena" ? "rfc_arena" : "plan_dag";
  const route = pipeline === "fast_track" ? "fast-track single slice + local gate" : pipeline === "rfc_arena" ? "tri-model RFC arena, then Wave 0 and the DAG" : "straight to Wave 0 and the DAG (no RFC committee)";
  mission.post("fable-master", `Triage: **Tier ${result.tier}** (${result.reasons.join("; ")}). Route: ${route}. Work lands on \`${git.integrationBranch}\`.`);
  mission.saveState(
    {
      status: "running",
      integration_branch: git.integrationBranch,
      base_sha: baseSha,
      started_at: mission.state.started_at ?? nowIso(),
      next_decision_required: next
    },
    "triage"
  );
  return "continue";
};
var rfcArena = async (mission) => {
  const scout = mission.git.syncToIntegration("_scout");
  const plan = await runRfcArena(mission, scout.path);
  mission.saveState(
    { frozen_contracts: plan.frozen_contracts.map((c) => `${c.id} ${c.title}`), next_decision_required: "plan_dag" },
    "rfc_arena"
  );
  return "continue";
};
var planStep = async (mission) => {
  const scout = mission.git.syncToIntegration("_scout");
  mission.setPhase(1, "DAG Planning");
  const plan = mission.readArtifact("master_plan.json");
  const dag = await planDag(mission, scout.path, plan);
  mission.writeArtifact("dag_plan.json", dag);
  for (const slice of dag.slices) mission.view.upsertWorkstream({ id: slice.id, title: slice.title, squad: slice.squad, status: "queued" });
  mission.post("fable-master", `DAG compiled: ${dag.slices.length} slice(s), ${dag.wave0.contracts.length} Wave 0 contract(s). ${truncate(dag.summary, 400)}`);
  mission.saveState({ next_decision_required: "wave0_freeze" }, "plan_dag");
  return "continue";
};
var fastTrack = async (mission) => {
  const { dag, model } = fastTrackDag(mission);
  mission.writeArtifact("dag_plan.json", dag);
  mission.writeArtifact("fast_track.json", { model });
  mission.setPhase(1, "Fast-Track Slice");
  mission.saveState({ next_decision_required: "dispatch_waves" }, "fast_track");
  return "continue";
};
var wave0 = async (mission) => {
  const dag = loadDag(mission);
  const { frozen } = await freezeWave0(mission, dag);
  mission.saveState({ frozen_contracts: frozen, next_decision_required: "dispatch_waves" }, "wave0_freeze");
  return "continue";
};
var dispatch = async (mission) => {
  const dag = loadDag(mission);
  const override = mission.tier === "S" ? mission.readArtifact("fast_track.json")?.model : void 0;
  const result = await runWaves(mission, dag, override);
  if (!result.ok) {
    escalate(mission, {
      kind: "slice_failure",
      title: `${result.failures.length} slice(s) could not be landed`,
      reason: result.failures.join(" | "),
      resumeStep: "dispatch_waves"
    });
    return "continue";
  }
  if (mission.tier === "S") {
    mission.saveState({ active_failures: [], next_decision_required: "ratchet_and_report" }, "dispatch_waves");
  } else {
    mission.saveState({ active_failures: [], review_round: 1, review_base_sha: null, next_decision_required: "blind_review" }, "dispatch_waves");
  }
  return "continue";
};
var blindReview = async (mission) => {
  const { git, state } = mission;
  const dag = loadDag(mission);
  const pass = Math.max(1, state.review_round);
  const delta = pass > 1;
  mission.setPhase(3, delta ? "Delta-Only Review" : "Holistic Blind Review");
  const tree = git.syncToIntegration("_review");
  const fromSha = delta ? state.review_base_sha ?? state.base_sha : state.base_sha;
  if (!fromSha) throw new StepFailure("blind_review", "The mission base commit is not recorded; cannot build the review diff.");
  const proof = mission.readArtifact("gate_proof.json")?.proof ?? "No gate output was recorded.";
  const underReview = openIssues(state);
  if (delta && underReview.length === 0) {
    mission.saveState({ review_outcome: "APPROVED_WITH_NOTES", next_decision_required: "ratchet_and_report" }, `blind_review_r${pass}`);
    return "continue";
  }
  mission.post(
    "fable-master",
    delta ? `Delta review (pass ${pass}): reviewers may only verify the ${underReview.length} locked issue(s) and regressions on lines the fix touched.` : "Holistic blind review: reviewers get the contract, the raw diff and the test proof. No author names, no rationale."
  );
  const round = await runBlindReview(mission, dag, { round: pass, fromSha, toSha: tree.baseSha, proof, cwd: tree.path, locked: underReview });
  let locked;
  if (!delta) {
    locked = round.blocking;
  } else {
    const stillOpen = new Set(round.blocking.map((i) => i.id));
    const known = new Set(state.locked_r1_issues.map((i) => i.id));
    locked = [
      ...state.locked_r1_issues.map((i) => (i.status ?? "open") === "open" && !stillOpen.has(i.id) ? { ...i, status: "fixed" } : i),
      ...round.blocking.filter((i) => !known.has(i.id))
    ];
  }
  for (const verdict of round.verdicts) {
    const blocking = verdict.findings.filter((f) => f.severity === "P0_CRITICAL" || f.severity === "P1_BLOCKING").length;
    const reviewer = verdict.reviewer ?? "reviewer";
    if (mission.members.has(reviewer)) {
      mission.post(reviewer, `Verdict **${verdict.verdict}**: ${truncate(verdict.summary, 400)} (${blocking} P0/P1, ${verdict.findings.length - blocking} advisory).`);
    }
  }
  if (round.demoted > 0 || round.discarded > 0) {
    mission.post(
      "system",
      `Convergence lock: ${round.demoted} P0/P1 finding(s) without a concrete repro were demoted to advisory; ${round.discarded} out-of-scope finding(s) were discarded.`,
      { kind: "system" }
    );
  }
  const approved = round.blocking.length === 0;
  projectReviews(mission, round, locked, approved ? round.status : "CHANGES_REQUESTED");
  mission.writeArtifact(`review/r${pass}/round.json`, {
    round: pass,
    status: round.status,
    blocking: round.blocking,
    notes: round.notes,
    demoted: round.demoted,
    discarded: round.discarded
  });
  mission.saveState(
    approved ? { locked_r1_issues: locked, review_outcome: round.status === "APPROVED" ? "APPROVED" : "APPROVED_WITH_NOTES", next_decision_required: "ratchet_and_report" } : { locked_r1_issues: locked, next_decision_required: "master_judge" },
    `blind_review_r${pass}`
  );
  return "continue";
};
var masterJudge = async (mission) => {
  const { state, cfg } = mission;
  const blocking = openIssues(state);
  if (blocking.length === 0) {
    mission.saveState({ review_outcome: "APPROVED_WITH_NOTES", next_decision_required: "ratchet_and_report" }, "master_judge");
    return "continue";
  }
  const pass = Math.max(1, state.review_round);
  const used = state.repair_rounds_used ?? 0;
  const tree = mission.git.syncToIntegration("_review");
  mission.setPhase(3, "Master Judgment");
  const judgment = await runMasterJudge(mission, { blocking, round: pass, repairsUsed: used, cwd: tree.path });
  mission.writeArtifact(`review/r${pass}/judgment.json`, judgment);
  const rulings = new Map(judgment.rulings.map((r) => [r.issue_id, r]));
  const locked = state.locked_r1_issues.map(
    (issue) => (issue.status ?? "open") === "open" && rulings.get(issue.id)?.ruling === "OVERRULED" ? { ...issue, status: "overruled" } : issue
  );
  const overruled = judgment.rulings.filter((r) => r.ruling === "OVERRULED").length;
  const reason = [state.overrule_reason, judgment.overrule_reason].filter(Boolean).join(" | ") || null;
  if (judgment.decision === "USER_ESCALATION") {
    mission.state.locked_r1_issues = locked;
    const breaker = used >= cfg.models.review.max_repair_rounds;
    escalate(mission, {
      kind: breaker ? "circuit_breaker" : "spec_ambiguity",
      title: breaker ? `Circuit breaker: P0/P1 issues remain after ${used} repair round(s)` : "The Master needs a human decision on the contract",
      reason: judgment.escalation_reason ?? judgment.summary,
      resumeStep: "delta_fix"
    });
    return "continue";
  }
  if (judgment.decision === "OVERRULE_AND_APPROVE") {
    mission.view.mutate((view) => {
      if (!view.reviews) return;
      view.reviews.status = "OVERRULE_AND_APPROVE";
      view.reviews.overrule_reason = reason ?? void 0;
      view.reviews.locked_r1_issues = locked.map((i) => ({ ...i, locked_r1: true }));
    });
    mission.post("fable-master", `Master veto: **OVERRULE_AND_APPROVE**. ${overruled} finding(s) overruled as out of scope. Reason: ${truncate(reason ?? judgment.summary, 500)}`);
    mission.saveState(
      { locked_r1_issues: locked, review_outcome: "OVERRULE_AND_APPROVE", overrule_reason: reason, next_decision_required: "ratchet_and_report" },
      "master_judge"
    );
    return "continue";
  }
  mission.view.mutate((view) => {
    if (!view.reviews) return;
    view.reviews.status = "DELTA_FIX";
    if (reason) view.reviews.overrule_reason = reason;
    view.reviews.locked_r1_issues = locked.map((i) => ({ ...i, locked_r1: true }));
  });
  const valid = locked.filter((i) => (i.status ?? "open") === "open").length;
  mission.post(
    "fable-master",
    `Judgment: **DELTA_FIX**. ${valid} finding(s) upheld${overruled ? `, ${overruled} overruled` : ""}. Repair round ${used + 1}/${cfg.models.review.max_repair_rounds} starts.`
  );
  mission.saveState({ locked_r1_issues: locked, overrule_reason: reason, next_decision_required: "delta_fix" }, "master_judge");
  return "continue";
};
var deltaFix = async (mission) => {
  const { git, cfg, state } = mission;
  const dag = loadDag(mission);
  const issues = openIssues(state);
  const used = state.repair_rounds_used ?? 0;
  if (issues.length === 0) {
    mission.saveState({ next_decision_required: "ratchet_and_report", review_outcome: state.review_outcome ?? "APPROVED_WITH_NOTES" }, "delta_fix");
    return "continue";
  }
  const pass = Math.max(1, state.review_round);
  const judgment = mission.readArtifact(`review/r${pass}/judgment.json`);
  const before = git.integrationTip();
  const model = cfg.models.routing.squads.hardest.primary;
  const agent = "fix-fable";
  mission.ensureMember(agent, "delta-fixer", model, "working");
  mission.setPhase(3, `Delta Fix \xB7 repair round ${used + 1}`);
  git.removeWorktree("_fix");
  const worktree = git.provisionWorktree("_fix");
  const gates = ["typecheck", "build", "lint", "test"].map((k) => dag.gates[k]).filter((c) => Boolean(c));
  const sections = (failure2) => [
    { body: roleTag("delta_fix", { mission: mission.missionId, round: used + 1 }) },
    {
      body: `Blind review found the blocking issues below in this Git worktree (your current directory). Fix exactly these issues with the smallest change that resolves each one.
- Touch nothing unrelated: the next review only looks at the lines you change, and a regression there blocks the mission.
- Add or adjust a test that would have caught each issue where the repository has tests.
- Do not skip, focus or delete tests. Do not run git; the harness commits.
- End with a short summary mapping each issue id to what you changed.`
    },
    {
      title: "Issues to fix",
      priority: 1,
      body: issues.map((i) => `- ${i.id} [${i.severity}] ${i.title}${i.file ? ` (${i.file}${i.line ? `:${i.line}` : ""})` : ""}
  Repro: ${i.repro_scenario ?? "(none)"}
  Suggested fix: ${i.suggestion ?? "(none)"}`).join("\n")
    },
    { title: "Master's fix directives", body: (judgment?.fix_directives ?? []).map((d) => `- ${d}`).join("\n") },
    { title: "Gate commands", body: gates.map((g) => `- ${g}`).join("\n") },
    ...mission.briefSections(),
    ...failure2 ? [{ title: "The local gate rejected your fix. Repair exactly this", body: failure2, priority: 4, keepTail: true, minBytes: 3e3 }] : []
  ];
  mission.post("fable-master", `@${agent} Delta fix, repair round ${used + 1}: resolve ${issues.map((i) => i.id).join(", ")} and nothing else.`);
  const max = cfg.models.review.max_gate_repair_attempts;
  let failure;
  let proof = "";
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await mission.work({ agent, model, cwd: worktree.path, timeoutMs: cfg.models.timeouts.worker_ms, allowCommands: gates, sections: sections(failure) });
    if (!outcome.ok && attempt >= max) throw new StepFailure("delta_fix", `The delta fix agent failed: ${outcome.error}`);
    const gate = await runLocalGate(mission, { worktree: worktree.path, baseSha: worktree.baseSha, ownedPaths: null, gates: dag.gates });
    if (gate.ok) {
      proof = gate.proof;
      break;
    }
    if (attempt >= max) throw new StepFailure("delta_fix", `The delta fix does not pass the local gate: ${truncate(gate.failure, 400)}`);
    failure = gate.failure;
  }
  const sha = git.commitAll(worktree.path, `triad(fix): repair round ${used + 1} (${issues.map((i) => i.id).join(", ")})`);
  if (!sha) throw new StepFailure("delta_fix", "The delta fix agent changed nothing, so the blocking issues are still present.");
  git.fastForwardIntegration(sha);
  git.removeWorktree("_fix");
  mission.writeArtifact("gate_proof.json", { proof, head: sha });
  mission.post(agent, `Delta fix committed at \`${sha.slice(0, 10)}\` (${git.filesBetween(before, sha).length} file(s)). Ready for delta-only review.`);
  mission.saveState(
    { review_base_sha: before, repair_rounds_used: used + 1, review_round: pass + 1, next_decision_required: "blind_review" },
    `delta_fix_${used + 1}`
  );
  return "continue";
};
var awaitUser = async (mission) => {
  const { state } = mission;
  const eventId = state.pending_event_id;
  const reply = eventId ? mission.mailbox.response(eventId) : null;
  if (!eventId) {
    escalate(mission, {
      kind: "step_failure",
      title: "The mission is waiting for a decision",
      reason: state.active_failures.join(" | ") || "The previous step could not finish.",
      resumeStep: state.resume_step ?? "dispatch_waves"
    });
    return "continue";
  }
  if (!reply) return "park";
  const { decision, note } = parseDecision(reply);
  mission.view.clear("escalation");
  if (note) state.steering_notes = [...state.steering_notes ?? [], truncate(note, 1e3)].slice(-8);
  if (decision === "abort") {
    mission.post("system", `The user chose to abort the mission${note ? `: ${truncate(note, 300)}` : "."}`, { kind: "control" });
    mission.control.write({ status: "aborted", last_action: "abort", last_note: note || null });
    throw new MissionAborted("Mission aborted by the user's escalation decision");
  }
  if (decision === "approve") {
    const locked = state.locked_r1_issues.map((i) => (i.status ?? "open") === "open" ? { ...i, status: "overruled" } : i);
    const reason = [state.overrule_reason, `User accepted the work as it stands${note ? `: ${note}` : ""}`].filter(Boolean).join(" | ");
    mission.view.mutate((view) => {
      if (!view.reviews) return;
      view.reviews.status = "USER_APPROVED";
      view.reviews.overrule_reason = reason;
      view.reviews.locked_r1_issues = locked.map((i) => ({ ...i, locked_r1: true }));
    });
    mission.post("system", `The user approved the work as it stands${note ? `: ${truncate(note, 300)}` : "."}`, { kind: "control" });
    mission.saveState(
      {
        status: "running",
        pending_event_id: null,
        resume_step: null,
        locked_r1_issues: locked,
        review_outcome: "USER_APPROVED",
        overrule_reason: reason,
        next_decision_required: "ratchet_and_report"
      },
      "user_decision"
    );
    return "continue";
  }
  if (decision === "retry") {
    const resume = state.resume_step && state.resume_step !== "await_user_decision" ? state.resume_step : "dispatch_waves";
    mission.post("system", `The user asked the swarm to retry from \`${resume}\`${note ? `: ${truncate(note, 300)}` : "."}`, { kind: "control" });
    mission.saveState({ status: "running", pending_event_id: null, resume_step: null, active_failures: [], next_decision_required: resume }, "user_decision");
    return "continue";
  }
  escalate(mission, {
    kind: "step_failure",
    title: "The escalation reply was not understood",
    reason: `Expected a decision of approve, retry or abort but received: ${truncate(JSON.stringify(reply), 300)}`,
    resumeStep: state.resume_step ?? "dispatch_waves"
  });
  return "continue";
};
var ratchetAndReport = async (mission) => {
  const { git, state } = mission;
  mission.setPhase(mission.tier === "S" ? 2 : 4, mission.tier === "S" ? "Local Gate & Report" : "Harness Ratchet & Report");
  const tip = git.syncToIntegration("_scout");
  const fixed = state.locked_r1_issues.filter((i) => i.status === "fixed");
  let ratchet = mission.readArtifact("ratchet_rule.json");
  if (!ratchet && fixed.length > 0) {
    try {
      ratchet = await extractRatchet(mission, fixed, tip.path);
      mission.writeArtifact("ratchet_rule.json", ratchet);
    } catch (err) {
      if (err instanceof MissionAborted) throw err;
      mission.log(`Ratchet extraction failed: ${err.message}`);
    }
  }
  if (ratchet) {
    const rule = ratchet;
    mission.view.mutate((view) => {
      view.ratchet = { ...rule, adopted: view.ratchet?.adopted ?? false };
    });
    mission.post("fable-master", `Harness Ratchet suggested for \`${rule.target_file}\`: ${truncate(rule.rule, 480)}`);
  }
  for (const id of ["_review", "_recon", "_fix", "_wave0"]) git.removeWorktree(id);
  git.pruneSliceBranches();
  mission.view.clear("escalation");
  mission.members.settleAll("done", "Mission complete");
  mission.saveState({ active_failures: [], pending_event_id: null, resume_step: null });
  mission.flush();
  const report = buildReport(mission.cfg, mission.runDir, { final: true, stats: runStats(mission) });
  atomicWriteJson((0, import_node_path16.join)(mission.runDir, "report.json"), report);
  const announced = mission.mailbox.list().find((e) => e.type === "MISSION_COMPLETE");
  if (!announced) {
    const event = mission.mailbox.emit(
      "MISSION_COMPLETE",
      {
        summary: report.summary,
        outcome: report.outcome,
        integration_branch: report.integration_branch,
        head_sha: report.head_sha,
        merge_hint: report.merge_hint,
        changed_files: report.changed_files.slice(0, 60),
        review_outcome: report.review.outcome,
        overrule_reason: report.review.overrule_reason,
        ratchet: report.ratchet,
        report_path: (0, import_node_path16.join)(mission.runDir, "report.json")
      },
      false
    );
    mission.post(
      "fable-master",
      `@gemini-liaison Mission complete. ${report.summary} The user's own branch was not touched. (event \`${event.event_id}\`)`
    );
  }
  mission.saveState({ status: "completed", next_decision_required: "done" }, "complete");
  mission.control.write({ status: "completed", last_action: "complete" });
  const finalSeq = mission.board.headSeq();
  for (const [memberName2, rec] of Object.entries(mission.members.snapshot().members)) {
    if (rec.provider === "antigravity" || memberName2 === "gemini-liaison") continue;
    if ((rec.last_read_seq ?? 0) < finalSeq) {
      mission.members.upsert(memberName2, { last_read_seq: finalSeq });
      mission.cursors.markRead(memberName2, finalSeq);
    }
  }
  mission.flush();
  return "continue";
};
var STEPS = {
  triage_and_dispatch: triage,
  rfc_arena: rfcArena,
  plan_dag: planStep,
  fast_track: fastTrack,
  wave0_freeze: wave0,
  dispatch_waves: dispatch,
  blind_review: blindReview,
  master_judge: masterJudge,
  delta_fix: deltaFix,
  await_user_decision: awaitUser,
  ratchet_and_report: ratchetAndReport
};
function runStats(mission) {
  const carried = readJson((0, import_node_path16.join)(mission.runDir, "supervisor.json"))?.stats ?? {};
  return {
    agent_invocations: (carried.agent_invocations ?? 0) + mission.runner.invocations,
    peak_context_utilization: Number(Math.max(carried.peak_context_utilization ?? 0, mission.runner.peakUtilization).toFixed(4)),
    quota_pauses: (carried.quota_pauses ?? 0) + mission.quotaPauses
  };
}
async function runSupervisor(runDir, workspace) {
  const cfg = loadConfig();
  const mission = new Mission(cfg, runDir, workspace);
  const supervisorFile = (0, import_node_path16.join)(mission.runDir, "supervisor.json");
  const carried = readJson(supervisorFile)?.stats ?? {};
  const record = (extra) => {
    atomicWriteJson(supervisorFile, {
      pid: process.pid,
      mission_id: mission.missionId,
      workspace: mission.workspace,
      engine_version: ENGINE_VERSION,
      started_at: new Date(mission.startedAt).toISOString(),
      ...extra
    });
  };
  record({ state: "running", stats: carried });
  const initial = mission.control.read().status;
  const postCompleteWake = initial === "completed" && mission.state.next_decision_required === "done";
  if (initial === "aborted" || initial === "completed" && !postCompleteWake) {
    record({ state: "exited", exit_reason: initial, exited_at: nowIso(), stats: carried });
    return 0;
  }
  if (!postCompleteWake && initial !== "paused") {
    mission.control.write({ status: "running", mission_id: mission.missionId, pid: process.pid });
  } else {
    mission.control.write({ mission_id: mission.missionId, pid: process.pid });
  }
  mission.ensureMember("fable-master", "coordinator", cfg.models.routing.master, postCompleteWake ? "done" : "working");
  mission.control.onChange((status) => {
    if (status === "paused" && mission.state.status === "running") {
      mission.members.upsert("fable-master", { status: "paused", activity: "Paused by the operator \xB7 in-flight work is finishing" });
      mission.saveState({ status: "paused" });
    } else if (status === "running" && mission.state.status === "paused") {
      mission.members.upsert("fable-master", { status: "working", activity: "Resumed by the operator" });
      mission.saveState({ status: "running" });
    }
  });
  mission.control.startPolling();
  const reactive = new ReactiveSwarm(mission);
  reactive.start();
  let exitReason = "completed";
  let finished = false;
  const finish = (code) => {
    if (finished) return code;
    finished = true;
    reactive.stop();
    mission.control.stopPolling();
    try {
      mission.flush();
    } catch (err) {
      mission.log(`Final flush failed: ${err.message}`);
    }
    record({ state: "exited", exit_reason: exitReason, exited_at: nowIso(), stats: runStats(mission) });
    return code;
  };
  let signalCode = null;
  const onSignal = (signal) => {
    if (signalCode !== null) return;
    signalCode = signal === "SIGINT" ? 130 : 143;
    mission.log(`Received ${signal}; stopping agents. The mission can be resumed from its last handoff card.`);
    exitReason = `signal:${signal}`;
    mission.runner.shutdown();
    const code = finish(signalCode);
    setTimeout(() => process.exit(code), 3500);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  mission.log(`Supervisor ${process.pid} started (engine ${ENGINE_VERSION}) at step ${mission.state.next_decision_required}`);
  try {
    for (; ; ) {
      await mission.control.gate();
      mission.ingestBoard();
      const step = mission.state.next_decision_required;
      if (step === "done") {
        await reactive.drainUntilSettled();
        break;
      }
      if (step === "await_user_decision" || step === "ratchet_and_report") {
        await reactive.drainUntilSettled();
      }
      const handler = STEPS[step];
      if (!handler) {
        throw new Error(`Unknown step "${step}" in beads/mission_state.json`);
      }
      if (step !== "await_user_decision") {
        if (mission.state.status !== "running") mission.saveState({ status: "running" });
        mission.members.upsert("fable-master", { status: "working", activity: STEP_LABELS[step] ?? step });
      }
      mission.log(`Step ${step}`);
      try {
        if (await handler(mission) === "park") {
          record({ state: "parking", stats: carried });
          const eventId = mission.state.pending_event_id;
          if (eventId && mission.mailbox.response(eventId)) {
            record({ state: "running", stats: carried });
            continue;
          }
          exitReason = "awaiting_user";
          mission.flush();
          mission.log("Parked: waiting for the user's decision. reply-event restarts the supervisor.");
          return finish(0);
        }
      } catch (err) {
        if (err instanceof MissionAborted || signalCode !== null) throw err;
        const message = err instanceof Error ? err.message : String(err);
        mission.log(`Step ${step} failed: ${message}`);
        if (step === "await_user_decision") throw err;
        escalate(mission, {
          kind: "step_failure",
          title: `Step "${STEP_LABELS[step] ?? step}" failed`,
          reason: truncate(message, 800),
          resumeStep: step
        });
      }
    }
    return finish(0);
  } catch (err) {
    if (signalCode !== null) return finish(signalCode);
    if (err instanceof MissionAborted) {
      exitReason = "aborted";
      mission.runner.killAll();
      mission.members.settleAll("killed", "Aborted by the operator");
      try {
        mission.saveState({ status: "aborted" });
      } catch (saveErr) {
        mission.log(`Could not persist the aborted state: ${saveErr.message}`);
      }
      mission.log("Mission aborted; all agent processes were stopped.");
      return finish(0);
    }
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    exitReason = "crashed";
    mission.log(`Supervisor crashed: ${message}`);
    mission.view.raise({ id: "supervisor-crash", kind: "error", title: "The supervisor stopped on an internal error", detail: truncate(message, 600) });
    try {
      mission.saveState({ status: "failed" });
    } catch {
    }
    return finish(1);
  }
}

// src/swarm_mcp.ts
var TOOLS = [
  {
    name: "swarm_post",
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
    name: "swarm_read",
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
    name: "swarm_wait",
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
    description: "Inspect or manage the swarm roster and channels: `status` lists every member and channel; `models` lists configured models; `add` spawns helper worker(s) with a public brief; `model` switches a waiting worker's model; `kill` permanently ends a helper you added; `title` sets the swarm title (coordinator only); `channel` creates, archives, subscribes, or unsubscribes channels.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "title", "channel"],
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
        title: { type: "string", description: "New swarm title (coordinator only)." },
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
  let useContentLength = false;
  const send = (payload) => {
    const body = JSON.stringify(payload);
    if (useContentLength) {
      const len = Buffer.byteLength(body, "utf8");
      process.stdout.write(`Content-Length: ${len}\r
\r
${body}`);
    } else {
      process.stdout.write(`${body}
`);
    }
  };
  const handleCallTool = async (name, args) => {
    if (name === "swarm_post") {
      const res = swarmPost({
        runDir: opts.runDir,
        agent: opts.agent,
        text: String(args.text ?? ""),
        channel: typeof args.channel === "string" ? args.channel : void 0
      });
      if (res.woke_members.length > 0 && opts.onWakeNeeded) {
        await opts.onWakeNeeded().catch(() => void 0);
      }
      return res;
    }
    if (name === "swarm_read") {
      return swarmRead({
        runDir: opts.runDir,
        agent: opts.agent,
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : void 0,
        channel: typeof args.channel === "string" ? args.channel : void 0,
        unreadOnly: typeof args.unread_only === "boolean" ? args.unread_only : void 0,
        limit: typeof args.limit === "number" ? args.limit : void 0
      });
    }
    if (name === "swarm_wait") {
      return swarmWait({
        runDir: opts.runDir,
        agent: opts.agent,
        wakeMode: args.wake_mode === "anything" ? "anything" : "mentions",
        sinceSeq: typeof args.since_seq === "number" ? args.since_seq : void 0,
        timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : void 0,
        park: typeof args.park === "boolean" ? args.park : void 0
      });
    }
    if (name === "swarm") {
      const action = String(args.action ?? "");
      const res = swarmManage({
        cfg,
        runDir: opts.runDir,
        workspace: opts.workspace,
        caller: opts.agent,
        action,
        name: typeof args.name === "string" ? args.name : void 0,
        brief: typeof args.brief === "string" ? args.brief : void 0,
        model: typeof args.model === "string" ? args.model : void 0,
        n: typeof args.n === "number" ? args.n : void 0,
        tasks: Array.isArray(args.tasks) ? args.tasks.map((t) => String(t)) : void 0,
        workspaceMode: typeof args.workspace === "string" ? args.workspace : void 0,
        fork: typeof args.fork === "string" ? args.fork : void 0,
        title: typeof args.title === "string" ? args.title : void 0,
        channelOp: typeof args.channel_op === "string" ? args.channel_op : void 0,
        channel: typeof args.channel === "string" ? args.channel : void 0,
        topic: typeof args.topic === "string" ? args.topic : void 0,
        members: Array.isArray(args.members) ? args.members.map((m) => String(m)) : void 0
      });
      if ((action === "add" || action === "model") && opts.onWakeNeeded) {
        await opts.onWakeNeeded().catch(() => void 0);
      }
      return res;
    }
    throw new Error(`Unknown tool "${name}"`);
  };
  const handleMessage = async (msg) => {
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
            serverInfo: { name: "triad_board", version: "2.0.0" }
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
  };
  return new Promise((resolveExit) => {
    let rawBuf = Buffer.alloc(0);
    let inflight = Promise.resolve();
    const drainBuffer = () => {
      for (; ; ) {
        if (rawBuf.length === 0) return;
        const head = rawBuf.subarray(0, Math.min(rawBuf.length, 32)).toString("utf8");
        if (/^content-length:/i.test(head)) {
          useContentLength = true;
          const sepIdx = rawBuf.indexOf("\r\n\r\n");
          if (sepIdx < 0) return;
          const headerText = rawBuf.subarray(0, sepIdx).toString("utf8");
          const match = /content-length:\s*(\d+)/i.exec(headerText);
          if (!match) {
            rawBuf = rawBuf.subarray(sepIdx + 4);
            continue;
          }
          const bodyLen = Number(match[1]);
          const totalLen = sepIdx + 4 + bodyLen;
          if (rawBuf.length < totalLen) return;
          const jsonStr = rawBuf.subarray(sepIdx + 4, totalLen).toString("utf8");
          rawBuf = rawBuf.subarray(totalLen);
          try {
            const parsed = JSON.parse(jsonStr);
            inflight = inflight.then(() => handleMessage(parsed));
          } catch {
          }
          continue;
        }
        const nlIdx = rawBuf.indexOf(10);
        if (nlIdx < 0) return;
        const line = rawBuf.subarray(0, nlIdx).toString("utf8").trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          inflight = inflight.then(() => handleMessage(parsed));
        } catch {
        }
      }
    };
    process.stdin.on("data", (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      drainBuffer();
    });
    process.stdin.on("end", () => {
      inflight.finally(() => resolveExit(0));
    });
    process.stdin.on("error", () => {
      inflight.finally(() => resolveExit(0));
    });
  });
}

// src/cli.ts
var USAGE = `triad-engine ${ENGINE_VERSION}

Usage:
  triad-engine doctor [--json] [--no-probe]
  triad-engine start --workspace <path> --mission-file <brief.json> --run-dir <dir>
  triad-engine reply-event --run-dir <dir> --event-id <id> --file <res.json>
  triad-engine intervene --run-dir <dir> --action <pause|resume|abort|inject> [--note <text>]
  triad-engine board --run-dir <dir> --op <post|read|wait|manage> [--agent <name>] [...]
  triad-engine mcp-board --run-dir <dir> [--workspace <path>] --agent <name>
  triad-engine report --run-dir <dir> [--json]

doctor       Verify claude / codex subscription sessions, API key isolation, Git, and model reachability.
start        Spawn the background supervisor for a mission; prints {"mission_id","pid","run_dir"}.
reply-event  Deliver an AGY result (Gemini proposal, browser QA, image, security audit, user decision).
intervene    Pause, resume or abort a mission, or inject a steering note for the Master.
board        Peer-to-peer board post/read/wait and swarm roster/channel management.
mcp-board    Stdio MCP server exposing swarm_post, swarm_read, swarm_wait, and swarm to workers.
report       Print the structured mission digest.`;
var UsageError = class extends Error {
};
var BOOLEAN_FLAGS = /* @__PURE__ */ new Set(["json", "no-probe", "help", "version", "unread-only", "park", "all"]);
function parseArgs(argv) {
  const flags = {};
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h") flags.help = true;
    else if (arg === "-v" || arg === "-V") flags.version = true;
    else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
      if (eq > 0) flags[name] = arg.slice(eq + 1);
      else if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
      else {
        const value = argv[i + 1];
        if (value === void 0) throw new UsageError(`--${name} needs a value`);
        flags[name] = value;
        i += 1;
      }
    } else if (!command) command = arg;
    else throw new UsageError(`Unexpected argument "${arg}"`);
  }
  return { command, flags };
}
function need(flags, name) {
  const value = flags[name];
  if (typeof value !== "string" || !value.trim()) throw new UsageError(`--${name} is required`);
  return value;
}
function print(value, pretty = false) {
  process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : void 0)}
`);
}
function supervisorRecord(runDir) {
  return readJson((0, import_node_path17.join)(runDir, "supervisor.json"));
}
function liveSupervisor(runDir) {
  const record = supervisorRecord(runDir);
  return record && record.state !== "exited" && isPidAlive(record.pid) ? record.pid : null;
}
async function spawnSupervisor(cfg, runDir, workspace) {
  if (!(0, import_node_fs16.existsSync)(cfg.cliBundle)) throw new Error(`Engine bundle not found at ${cfg.cliBundle}; run \`npm run build\` in engine/`);
  const logFile = (0, import_node_path17.join)(ensureDir((0, import_node_path17.join)(runDir, "logs")), "supervisor.out.log");
  const before = (0, import_node_fs16.existsSync)(logFile) ? (0, import_node_fs16.statSync)(logFile).size : 0;
  const out = (0, import_node_fs16.openSync)(logFile, "a");
  let exited;
  let child;
  try {
    child = (0, import_node_child_process5.spawn)(process.execPath, [cfg.cliBundle, "supervise", "--run-dir", runDir, "--workspace", workspace], {
      cwd: workspace,
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env
    });
  } finally {
    (0, import_node_fs16.closeSync)(out);
  }
  const launchError = new Promise((res) => child.once("error", res));
  child.once("exit", (code) => {
    exited = code;
  });
  child.unref();
  const deadline = Date.now() + 8e3;
  for (; ; ) {
    const failed2 = await Promise.race([launchError, sleep(60).then(() => null)]);
    if (failed2) throw new Error(`Could not launch the supervisor: ${failed2.message}`);
    const record = supervisorRecord(runDir);
    if (record?.pid === child.pid) return child.pid;
    if (exited !== void 0) {
      const output = (readText(logFile) ?? "").slice(before);
      throw new Error(`The supervisor exited during startup (code ${exited}): ${truncate(tail(output.trim(), 600), 600) || "no output"}`);
    }
    if (Date.now() > deadline) return child.pid;
  }
}
function isAborted(cfg, runDir, objective) {
  const control = new ControlChannel(runDir).read().status;
  const state = new BeadsStore(runDir, cfg.schemas).load(objective).status;
  return control === "aborted" || state === "aborted";
}
function isTerminal(cfg, runDir, objective) {
  const control = new ControlChannel(runDir).read().status;
  const state = new BeadsStore(runDir, cfg.schemas).load(objective).status;
  return control === "aborted" || control === "completed" || state === "aborted" || state === "completed";
}
async function ensureSupervisor(cfg, runDir, workspace, objective, opts) {
  if (opts?.allowCompleted ? isAborted(cfg, runDir, objective) : isTerminal(cfg, runDir, objective)) {
    return { pid: liveSupervisor(runDir), respawned: false };
  }
  if (!supervisorRecord(runDir)) return { pid: null, respawned: false };
  const deadline = Date.now() + 4e3;
  for (; ; ) {
    const record = supervisorRecord(runDir);
    const alive = isPidAlive(record?.pid);
    if (alive && record?.state !== "exited" && record?.state !== "parking") return { pid: record?.pid ?? null, respawned: false };
    if (!alive || Date.now() > deadline) break;
    await sleep(80);
  }
  return { pid: await spawnSupervisor(cfg, runDir, workspace), respawned: true };
}
function loadRun(cfg, runDirInput) {
  const runDir = (0, import_node_path17.resolve)(runDirInput);
  const brief = readJson((0, import_node_path17.join)(runDir, "brief.json"));
  if (!brief) throw new Error(`No mission found at ${runDir} (brief.json is missing)`);
  cfg.schemas.assert("mission_brief", brief);
  const workspace = workspaceOf(runDir, brief, supervisorRecord(runDir));
  if (!workspace) throw new Error(`Cannot determine the workspace for ${runDir}; brief.json has no "workspace"`);
  return { runDir, brief, missionId: brief.mission_id ?? (0, import_node_path17.basename)(runDir), workspace };
}
async function cmdDoctor(flags) {
  const report = await runDoctor(loadConfig(), { probe: flags["no-probe"] !== true });
  if (flags.json) print(report, true);
  else process.stdout.write(`${renderDoctor(report)}
`);
  return report.ok ? 0 : 1;
}
async function cmdStart(flags) {
  const cfg = loadConfig();
  const workspace = (0, import_node_path17.resolve)(need(flags, "workspace"));
  const missionFile = (0, import_node_path17.resolve)(need(flags, "mission-file"));
  const runDir = (0, import_node_path17.resolve)(need(flags, "run-dir"));
  const raw = readJson(missionFile);
  if (!raw) throw new Error(`Mission file is missing or is not valid JSON: ${missionFile}`);
  const brief = cfg.schemas.assert("mission_brief", raw);
  const missionId = brief.mission_id ?? (0, import_node_path17.basename)(runDir);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(missionId)) throw new Error(`"${missionId}" is not a usable mission id (letters, digits, ".", "_" and "-")`);
  new GitWorkspace(workspace, missionId, cfg.models.worktree.commit_author).assertRepo();
  ensureDir(runDir);
  const running = liveSupervisor(runDir);
  if (running) {
    print({ mission_id: missionId, pid: running, run_dir: runDir, already_running: true });
    return 0;
  }
  const briefFile = (0, import_node_path17.join)(runDir, "brief.json");
  if (missionFile !== briefFile || !brief.mission_id || !brief.workspace) {
    atomicWriteJson(briefFile, { ...brief, mission_id: missionId, workspace });
  }
  if (isTerminal(cfg, runDir, brief.objective)) throw new Error(`Mission ${missionId} has already finished; start a new mission with a fresh --run-dir`);
  const tier = brief.tier ?? "M";
  const phase = { index: 1, total: tier === "S" ? 2 : 4, label: "Adaptive Triage" };
  const beads = new BeadsStore(runDir, cfg.schemas);
  if (!beads.exists()) beads.save({ ...initialMissionState(brief.objective), mission_id: missionId, title: brief.title });
  new Mailbox(runDir, missionId, cfg.schemas);
  if (!(0, import_node_fs16.existsSync)((0, import_node_path17.join)(runDir, "members.json"))) new MembersEmitter(runDir, { title: brief.title, tier, phase }).flushNow();
  if (!(0, import_node_fs16.existsSync)((0, import_node_path17.join)(runDir, "view.json"))) {
    new ViewEmitter(runDir, { headline: brief.title, summary: brief.objective, tier, phase }, cfg.models.context_budget.view_max_bytes).flushNow();
  }
  const board = new BoardStore(runDir);
  if (board.headSeq() === 0) {
    board.append({ agent: "system", role: "system", model: "triad-engine", kind: "system", text: `Mission "${brief.title}" accepted by triad-engine ${ENGINE_VERSION}.` });
  }
  const control = new ControlChannel(runDir);
  if (!control.read().status) control.write({ status: "running", mission_id: missionId });
  const pid = await spawnSupervisor(cfg, runDir, workspace);
  print({ mission_id: missionId, pid, run_dir: runDir });
  return 0;
}
async function cmdReplyEvent(flags) {
  const cfg = loadConfig();
  const runDirArg = need(flags, "run-dir");
  const eventId = need(flags, "event-id");
  const file = need(flags, "file");
  const run = loadRun(cfg, runDirArg);
  const mailbox = new Mailbox(run.runDir, run.missionId, cfg.schemas);
  const delivered = mailbox.deliver(eventId, file);
  const supervisor = delivered.request ? await ensureSupervisor(cfg, run.runDir, run.workspace, run.brief.objective) : { pid: liveSupervisor(run.runDir), respawned: false };
  print({
    ok: true,
    mission_id: run.missionId,
    event_id: eventId,
    type: delivered.request?.type ?? null,
    matched_request: delivered.request !== null,
    inbox_file: delivered.inboxFile,
    supervisor,
    ...delivered.request ? {} : { warning: `No outbox request has the id "${eventId}". The reply was filed, but nothing is waiting for it.` }
  });
  return 0;
}
var ACTIONS = ["pause", "resume", "abort", "inject"];
async function cmdIntervene(flags) {
  const cfg = loadConfig();
  const runDirArg = need(flags, "run-dir");
  const action = need(flags, "action");
  if (!ACTIONS.includes(action)) throw new UsageError(`--action must be one of ${ACTIONS.join(", ")}`);
  const note = typeof flags.note === "string" ? flags.note.trim() : "";
  if (action === "inject" && !note) throw new UsageError("--action inject needs --note <text>");
  const run = loadRun(cfg, runDirArg);
  const control = new ControlChannel(run.runDir);
  const board = new BoardStore(run.runDir);
  const beads = new BeadsStore(run.runDir, cfg.schemas);
  const current = control.read().status ?? "running";
  const finished = isTerminal(cfg, run.runDir, run.brief.objective);
  if (finished && action !== "inject") throw new Error(`Mission ${run.missionId} has already ${current === "aborted" ? "been aborted" : "finished"}; "${action}" has nothing to act on`);
  let seq;
  let supervisor = { pid: liveSupervisor(run.runDir), respawned: false };
  const suffix = note ? `: ${truncate(note, 500)}` : ".";
  if (action === "inject") {
    const hasMention = /(?:^|[^\w@/])@(?:[A-Za-z0-9#][\w-]*)/.test(note);
    const formatted = hasMention ? note : `@fable-master ${note}`;
    const posted = swarmPost({ runDir: run.runDir, agent: "user", role: "operator", model: "human", text: formatted, kind: "post" });
    seq = posted.message.seq;
    control.write({ last_action: "inject", last_note: note });
    if (current !== "aborted" && posted.woke_members.length > 0) {
      supervisor = await ensureSupervisor(cfg, run.runDir, run.workspace, run.brief.objective, { allowCompleted: true });
    }
  } else if (action === "pause") {
    control.write({ status: "paused", last_action: "pause", last_note: note || null });
    seq = board.append({ agent: "system", role: "system", model: "triad-engine", kind: "control", text: `Operator paused the mission${suffix} No new agent or gate starts; in-flight work finishes.` }).seq;
  } else if (action === "resume") {
    control.write({ status: "running", last_action: "resume", last_note: note || null });
    seq = board.append({ agent: "system", role: "system", model: "triad-engine", kind: "control", text: `Operator resumed the mission${suffix}` }).seq;
    supervisor = await ensureSupervisor(cfg, run.runDir, run.workspace, run.brief.objective);
  } else {
    control.write({ status: "aborted", last_action: "abort", last_note: note || null });
    seq = board.append({ agent: "system", role: "system", model: "triad-engine", kind: "control", text: `Operator aborted the mission${suffix} All agent processes are being stopped.` }).seq;
    if (!supervisor.pid) {
      beads.save({ ...beads.load(run.brief.objective), status: "aborted" });
    }
  }
  print({
    ok: true,
    mission_id: run.missionId,
    action,
    status: control.read().status ?? "running",
    note: note || null,
    seq,
    supervisor
  });
  return 0;
}
function cmdReport(flags) {
  const report = buildReport(loadConfig(), need(flags, "run-dir"));
  if (flags.json) {
    print(report, true);
  } else {
    const lines = [
      report.summary,
      `status: ${report.status} \xB7 outcome: ${report.outcome} \xB7 step: ${report.next_decision_required}`,
      report.integration_branch ? `branch: ${report.integration_branch}${report.head_sha ? ` @ ${report.head_sha.slice(0, 10)}` : ""}${report.diff_stat ? ` (${report.diff_stat})` : ""}` : "",
      report.merge_hint ? `merge:  ${report.merge_hint}` : "",
      report.review.overrule_reason ? `overrule reason: ${report.review.overrule_reason}` : "",
      report.ratchet ? `ratchet (${report.ratchet.target_file}): ${report.ratchet.rule}` : "",
      report.active_failures.length ? `failures: ${report.active_failures.join(" | ")}` : ""
    ];
    process.stdout.write(`${lines.filter(Boolean).join("\n")}
`);
  }
  return 0;
}
async function maybeWakeSupervisor(cfg, runDir, explicitWorkspace) {
  const brief = readJson((0, import_node_path17.join)(runDir, "brief.json"));
  if (!brief) return { pid: liveSupervisor(runDir), respawned: false };
  const ws = explicitWorkspace || workspaceOf(runDir, brief, supervisorRecord(runDir));
  if (!ws) return { pid: liveSupervisor(runDir), respawned: false };
  return ensureSupervisor(cfg, runDir, ws, brief.objective, { allowCompleted: true });
}
async function cmdBoard(flags) {
  const cfg = loadConfig();
  const runDir = (0, import_node_path17.resolve)(need(flags, "run-dir"));
  const op = need(flags, "op");
  const agent = typeof flags.agent === "string" && flags.agent.trim() ? flags.agent.trim() : "user";
  const wsFlag = typeof flags.workspace === "string" && flags.workspace.trim() ? (0, import_node_path17.resolve)(flags.workspace) : void 0;
  if (op === "post") {
    const text = need(flags, "text");
    const channel = typeof flags.channel === "string" ? flags.channel : void 0;
    const res = swarmPost({ runDir, agent, text, channel });
    const supervisor = res.woke_members.length > 0 ? await maybeWakeSupervisor(cfg, runDir, wsFlag) : { pid: liveSupervisor(runDir), respawned: false };
    print({ ...res, supervisor });
    return 0;
  }
  if (op === "read") {
    const res = swarmRead({
      runDir,
      agent,
      sinceSeq: typeof flags["since-seq"] === "string" ? Number(flags["since-seq"]) : void 0,
      channel: typeof flags.channel === "string" ? flags.channel : void 0,
      unreadOnly: flags["unread-only"] === true,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : void 0,
      markRead: flags["no-mark-read"] !== "true"
    });
    print(res);
    return 0;
  }
  if (op === "wait") {
    const res = await swarmWait({
      runDir,
      agent,
      wakeMode: flags["wake-mode"] === "anything" ? "anything" : "mentions",
      sinceSeq: typeof flags["since-seq"] === "string" ? Number(flags["since-seq"]) : void 0,
      timeoutMs: typeof flags["timeout-ms"] === "string" ? Number(flags["timeout-ms"]) : void 0,
      park: flags.park === true
    });
    print(res);
    return 0;
  }
  if (op === "manage") {
    let payload = {};
    if (typeof flags["payload-file"] === "string") {
      const loaded = readJson((0, import_node_path17.resolve)(flags["payload-file"]));
      if (!loaded) throw new Error(`Invalid JSON in --payload-file ${flags["payload-file"]}`);
      payload = {
        action: typeof loaded.action === "string" ? loaded.action : void 0,
        name: typeof loaded.name === "string" ? loaded.name : void 0,
        brief: typeof loaded.brief === "string" ? loaded.brief : void 0,
        model: typeof loaded.model === "string" ? loaded.model : void 0,
        n: typeof loaded.n === "number" ? loaded.n : void 0,
        tasks: Array.isArray(loaded.tasks) ? loaded.tasks.map((t) => String(t)) : void 0,
        workspaceMode: typeof loaded.workspace === "string" ? loaded.workspace : typeof loaded.workspaceMode === "string" ? loaded.workspaceMode : void 0,
        fork: typeof loaded.fork === "string" ? loaded.fork : void 0,
        role: typeof loaded.role === "string" ? loaded.role : void 0,
        all: typeof loaded.all === "boolean" ? loaded.all : void 0,
        title: typeof loaded.title === "string" ? loaded.title : void 0,
        channelOp: typeof loaded.channel_op === "string" ? loaded.channel_op : typeof loaded.channelOp === "string" ? loaded.channelOp : void 0,
        channel: typeof loaded.channel === "string" ? loaded.channel : void 0,
        topic: typeof loaded.topic === "string" ? loaded.topic : void 0,
        members: Array.isArray(loaded.members) ? loaded.members.map((m) => String(m)) : void 0
      };
    }
    const brief = readJson((0, import_node_path17.join)(runDir, "brief.json"));
    const workspace = wsFlag || (brief ? workspaceOf(runDir, brief, supervisorRecord(runDir)) ?? void 0 : void 0);
    const action = typeof flags.action === "string" ? flags.action : payload.action;
    if (!action) throw new UsageError("board --op manage requires --action <status|models|add|model|kill|title|channel>");
    const res = swarmManage({
      cfg,
      runDir,
      workspace,
      caller: agent,
      ...payload,
      action,
      ...typeof flags.name === "string" ? { name: flags.name } : {},
      ...typeof flags.brief === "string" ? { brief: flags.brief } : {},
      ...typeof flags.model === "string" ? { model: flags.model } : {},
      ...typeof flags.n === "string" ? { n: Number(flags.n) } : {},
      ...typeof flags["workspace-mode"] === "string" ? { workspaceMode: flags["workspace-mode"] } : {},
      ...typeof flags.fork === "string" ? { fork: flags.fork } : {},
      ...typeof flags.title === "string" ? { title: flags.title } : {},
      ...typeof flags["channel-op"] === "string" ? { channelOp: flags["channel-op"] } : {},
      ...typeof flags.channel === "string" ? { channel: flags.channel } : {},
      ...typeof flags.topic === "string" ? { topic: flags.topic } : {},
      ...flags.all === true ? { all: true } : {}
    });
    const supervisor = action === "add" || action === "model" ? await maybeWakeSupervisor(cfg, runDir, workspace) : { pid: liveSupervisor(runDir), respawned: false };
    print({ ...res, supervisor });
    return 0;
  }
  throw new UsageError(`Unknown board --op "${op}" (expected post, read, wait, or manage)`);
}
async function cmdMcpBoard(flags) {
  const cfg = loadConfig();
  const runDir = (0, import_node_path17.resolve)(need(flags, "run-dir"));
  const agent = need(flags, "agent");
  const wsFlag = typeof flags.workspace === "string" && flags.workspace.trim() ? (0, import_node_path17.resolve)(flags.workspace) : void 0;
  const brief = readJson((0, import_node_path17.join)(runDir, "brief.json"));
  const workspace = wsFlag || (brief ? workspaceOf(runDir, brief, supervisorRecord(runDir)) ?? void 0 : void 0);
  return runSwarmMcpStdio({
    runDir,
    workspace,
    agent,
    onWakeNeeded: async () => {
      await maybeWakeSupervisor(cfg, runDir, workspace);
    }
  });
}
async function cmdSupervise(flags) {
  const code = await runSupervisor((0, import_node_path17.resolve)(need(flags, "run-dir")), (0, import_node_path17.resolve)(need(flags, "workspace")));
  setTimeout(() => process.exit(code), 100);
  return code;
}
async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    print({ ok: false, error: err.message });
    process.stderr.write(`${err.message}

${USAGE}
`);
    return 2;
  }
  const { command, flags } = parsed;
  if (flags.version) {
    process.stdout.write(`${ENGINE_VERSION}
`);
    return 0;
  }
  if (flags.help || !command || command === "help") {
    process.stdout.write(`${USAGE}
`);
    return command || flags.help ? 0 : 2;
  }
  try {
    switch (command) {
      case "doctor":
        return await cmdDoctor(flags);
      case "start":
        return await cmdStart(flags);
      case "reply-event":
        return await cmdReplyEvent(flags);
      case "intervene":
        return await cmdIntervene(flags);
      case "board":
        return await cmdBoard(flags);
      case "mcp-board":
        return await cmdMcpBoard(flags);
      case "report":
        return cmdReport(flags);
      case "supervise":
        return await cmdSupervise(flags);
      default:
        throw new UsageError(`Unknown command "${command}"`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    print({ ok: false, command, error: message });
    process.stderr.write(`triad-engine ${command}: ${message}
`);
    if (err instanceof UsageError) {
      process.stderr.write(`
${USAGE}
`);
      return 2;
    }
    return 1;
  }
}

// src/main.ts
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`triad-engine: ${err instanceof Error ? err.stack ?? err.message : String(err)}
`);
    process.exitCode = 1;
  }
);
