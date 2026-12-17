import type {
  PaneTools,
  SwarmPollMeta,
  SwarmPollSnapshot,
  MemberInfo,
  ManageRequest,
  Effort,
  WorkspaceMode,
} from "./types";
import { isLead, lead as activeLead, retired } from "./swarm_model";
import { esc } from "./utils";
import { EXTERNAL_COORDINATOR } from "../../engine/src/lead";

const reserved = (name: string) => name.replace(/-\d+$/, "") === EXTERNAL_COORDINATOR;

type Call<K extends keyof PaneTools> = (args: PaneTools[K][0]) => Promise<PaneTools[K][1]>;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const value = (id: string) => $<HTMLInputElement>(id).value.trim();
function option(id: string, label: string, selected = false) {
  return `<option value="${esc(id)}"${selected ? " selected" : ""}>${esc(label)}</option>`;
}
function provider(m: MemberInfo) {
  const runtime = m.runtime || m.provider;
  return [
    runtime === "claude" ? "Claude Code" : runtime === "codex" ? "Codex CLI" : runtime,
    isLead(m) ? m.model || m.model_alias : m.model_display_name || m.model_alias || m.model,
    m.reasoning_effort,
    m.workspace_mode,
    m.workspace,
  ]
    .filter(Boolean)
    .join(" · ");
}

export class WorkerPanel {
  onFilter: (name: string) => void = () => {};
  onChange = () => {};
  private readonly dialog = $<HTMLDialogElement>("worker-drawer");
  private snapshot?: SwarmPollSnapshot;
  private selected = "";
  private version = 0;
  private cursor = 0;
  private loading = false;
  private busy = false;
  private signature = "";
  private draftName = "";
  private awaitingAppointment = false;

  constructor(
    private manage: Call<"app_manage_swarm">,
    private transcript: Call<"app_get_transcript">,
  ) {
    $("members").addEventListener("click", (ev) => {
      if ((ev.target as Element).closest("#manage-workers")) this.open();
    });
    $("empty-doctor").onclick = () => {
      this.open();
      void this.action({ action: "doctor", probe: false });
    };
    $("worker-close").onclick = () => this.dialog.close();
    // Keep Escape and replay shortcuts local while inspecting a Hive bee.
    // The browser still performs its default dialog dismissal.
    this.dialog.addEventListener("keydown", (e) => e.stopPropagation());
    this.dialog.addEventListener("click", (e) => {
      if (e.target === this.dialog && e.clientX < this.dialog.getBoundingClientRect().left)
        this.dialog.close();
    });
    this.dialog.addEventListener("close", () => {
      if (this.dialog.open) return;
      this.invalidate();
      $("manage-workers")?.setAttribute("aria-expanded", "false");
    });
    $("worker-doctor").onclick = () => void this.action({ action: "doctor", probe: false });
    $("worker-filter").onclick = () => {
      this.dialog.close();
      this.onFilter(this.selected);
    };
    $("worker-select").onchange = () => this.open(value("worker-select"));
    // A different preset has its own default effort. An explicit choice can still override it.
    $("switch-model").onchange = () => {
      $<HTMLSelectElement>("switch-effort").value = "";
    };
    $("add-model").onchange = () => {
      $<HTMLSelectElement>("add-effort").value = "";
    };
    $("add-role").onchange = () => this.syncRole();
    $("worker-switch").onclick = () => {
      const m = this.current();
      if (!m?.can_switch_model || m.status !== "waiting" || retired(m) || !this.canManage(m)) return;
      void this.action({
        action: "model",
        name: m.name,
        model: value("switch-model"),
        ...(value("switch-effort") ? { effort: value("switch-effort") as Effort } : {}),
      });
    };
    $("worker-kill").onclick = () => {
      if (!this.canRetire()) return;
      $("worker-kill").hidden = true;
      $("kill-confirm").hidden = false;
      $("kill-cancel").focus();
    };
    $("kill-cancel").onclick = () => this.disarm();
    $("kill-yes").onclick = () => {
      if (this.canRetire() && !$("kill-confirm").hidden)
        void this.action({ action: "kill", name: this.selected });
    };
    $("worker-fork").onclick = () => {
      if (!this.canAdd) return;
      $<HTMLDetailsElement>("worker-add").open = true;
      $<HTMLSelectElement>("add-fork").value = this.selected;
      const alias = this.current()?.model_alias;
      if (alias && this.snapshot?.configured_models.some((x) => x.alias === alias)) {
        $<HTMLSelectElement>("add-model").value = alias;
        $<HTMLSelectElement>("add-effort").value = this.current()?.reasoning_effort ?? "";
      }
      $(value("add-role") === "lead" ? "add-brief" : "add-name").focus();
    };
    $<HTMLFormElement>("worker-form").onsubmit = (e) => {
      e.preventDefault();
      if (!this.canAdd) return;
      const appoint = value("add-role") === "lead";
      if (appoint && this.appointmentBlock()) {
        this.syncRole();
        return;
      }
      const name = appoint ? EXTERNAL_COORDINATOR : value("add-name");
      if (!appoint && reserved(name)) {
        $("worker-status").textContent = `@${EXTERNAL_COORDINATOR} is reserved for the lead.`;
        return;
      }
      const tasks = appoint ? [] : value("add-tasks")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const n = Number(value("add-n")) || tasks.length || 1;
      if (tasks.length && tasks.length !== n) {
        $("worker-status").textContent = "Provide one task for each copy.";
        return;
      }
      void this.action({
        action: "add",
        role: appoint ? "lead" : "worker",
        name,
        brief: value("add-brief"),
        model: value("add-model"),
        workspace_mode: value("add-workspace") as WorkspaceMode,
        ...(appoint ? {} : { n }),
        ...(tasks.length ? { tasks } : {}),
        ...(value("add-fork") ? { fork: value("add-fork") } : {}),
        ...(value("add-effort") ? { effort: value("add-effort") as Effort } : {}),
      });
    };
  }

  private get host() {
    // Unbound pane previews can have no cursor. The app transport runs as host.
    return !this.snapshot?.member || this.snapshot.member === "coordinator";
  }

  private get canAdd() {
    const appointed = activeLead(this.list());
    return this.writable && !this.awaitingAppointment && (!appointed || this.snapshot?.member === appointed.name);
  }

  private canManage(m: MemberInfo) {
    return isLead(m) ? this.writable && this.host : this.canAdd;
  }

  private canRetire() {
    const m = this.current();
    return m && this.canManage(m) && !retired(m) && (isLead(m) || m.status !== "stopped");
  }

  private appointmentBlock() {
    if (!this.host) return "Only the host can appoint a lead.";
    if (this.awaitingAppointment) return "Refreshing the lead appointment…";
    const members = this.list();
    if (activeLead(members)) return "Retire @lead to return coordination to @coordinator.";
    if (members.some((m) => reserved(m.name) && !isLead(m)))
      return `A worker already uses the @${EXTERNAL_COORDINATOR} name or group.`;
    return "";
  }

  private syncRole() {
    const appoint = value("add-role") === "lead";
    const name = $<HTMLInputElement>("add-name");
    if (appoint && !name.readOnly) this.draftName = name.value;
    if (!appoint && name.readOnly) name.value = this.draftName;
    if (appoint) name.value = EXTERNAL_COORDINATOR;
    name.readOnly = appoint;
    $("copies-field").hidden = $("tasks-field").hidden = appoint;
    $<HTMLInputElement>("add-n").disabled = $<HTMLTextAreaElement>("add-tasks").disabled = appoint;
    const block = this.appointmentBlock();
    $<HTMLOptionElement>("lead-option").disabled = !!block;
    $<HTMLButtonElement>("add-submit").disabled = !this.canAdd || (appoint && !!block);
    $("add-submit").textContent = appoint ? "Add lead" : "Add worker";
    $("role-note").hidden = !block && !appoint;
    $("role-note").textContent = block ||
      `@${EXTERNAL_COORDINATOR} directs workers and maintains the plan. @coordinator reports to you and relays your input to @lead.`;
  }

  private resetForm() {
    this.draftName = "";
    $<HTMLFormElement>("worker-form").reset();
    this.syncRole();
  }

  private invalidate() {
    this.version++;
    this.cursor = 0;
    this.busy = this.loading = false;
    this.signature = "";
    $("worker-log").replaceChildren();
    $("log-status").textContent = "";
    $("worker-status").textContent = "";
    $("doctor-results").replaceChildren();
    this.controls(false);
    this.disarm();
  }
  private controls(disabled: boolean) {
    for (const el of this.dialog.querySelectorAll<HTMLFieldSetElement>("fieldset")) el.disabled = disabled;
    $<HTMLButtonElement>("worker-doctor").disabled = disabled;
    $<HTMLSelectElement>("worker-select").disabled = disabled;
  }
  private disarm() {
    $("worker-kill").hidden = false;
    $("kill-confirm").hidden = true;
  }
  reset() {
    this.dialog.close();
    this.snapshot = undefined;
    this.awaitingAppointment = false;
    this.selected = "";
    this.invalidate();
    this.resetForm();
    $<HTMLDetailsElement>("worker-add").open = false;
    for (const key of ["worker-select", "add-fork", "add-model", "switch-model", "worker-meta"])
      $(key).replaceChildren();
  }
  private list() {
    return this.snapshot?.members_state?.members.filter((m) => m.name !== "coordinator") || [];
  }
  private current() {
    return this.list().find((m) => m.name === this.selected);
  }
  update(snapshot: SwarmPollSnapshot) {
    this.snapshot = snapshot;
    this.awaitingAppointment = false;
    if (this.dialog.open) {
      if (this.selected && !this.current()) {
        this.open();
        return;
      }
      this.render();
      this.tick();
    }
  }
  open(name = "") {
    this.invalidate();
    this.selected = name;
    this.render();
    $<HTMLDetailsElement>("worker-add").open = this.canAdd && !name;
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.scrollTop = 0;
    $("manage-workers")?.setAttribute("aria-expanded", "true");
    this.tick();
  }

  private get writable() {
    return this.snapshot?.status === "active" && !this.snapshot.read_only;
  }

  private render() {
    const m = this.current();
    const models = this.snapshot?.configured_models || [];
    const agents = this.list();
    const signature = JSON.stringify([
      this.writable,
      this.host,
      agents.map((m) => [m.name, m.role, retired(m)]),
      m?.conversation_id,
      models,
      m?.name,
      m?.status,
      m?.can_switch_model,
      m && provider(m),
      m?.killed,
    ]);
    if (this.signature === signature) return;
    this.signature = signature;
    this.disarm();
    $("worker-run").hidden = !this.snapshot;
    $("worker-detail").hidden = !m;
    const inactive = !this.canAdd;
    $("relay-note").hidden = !(this.writable && this.host && activeLead(agents));
    $("worker-add").hidden = inactive;
    if (inactive) $<HTMLDetailsElement>("worker-add").open = false;
    $("worker-fork").hidden = inactive;
    $("worker-title").textContent = m ? "Transcript" : "External agents";
    if (!this.snapshot) return;
    this.syncRole();
    const options = agents.map((m) => {
      const role = isLead(m) ? (retired(m) ? " · Retired lead" : " · Lead") : "";
      return option(m.name, "@" + m.name + role, m.name === this.selected);
    }).join("");
    $("worker-select").innerHTML = option("", "External agents") + options;
    const fork = value("add-fork");
    const sources = this.snapshot.members_state?.members.map((m) => m.name) ?? [];
    $("add-fork").innerHTML =
      option("", "New agent") + sources.map((n) => option(n, "Fork @" + n, n === fork)).join("");
    const choices = (alias?: string) =>
      models
        .map((x) =>
          option(
            x.alias,
            (x.runtime === "claude" ? "Claude Code" : "Codex CLI") + " · " + (x.display_name || x.alias),
            x.alias === alias,
          ),
        )
        .join("");
    const efforts = (id?: string | null) =>
      option("", "Preset effort") +
      ["low", "medium", "high", "xhigh", "max"].map((e) => option(e, e, e === id)).join("");
    $("add-model").innerHTML = choices(value("add-model") || this.snapshot.default_model || "opus-xhigh");
    $("add-effort").innerHTML = efforts(value("add-effort"));
    if (!m) return;
    const lead = isLead(m);
    $("worker-meta").textContent = [lead ? "Lead" : "", m.status, provider(m)].filter(Boolean).join(" · ");
    $("worker-kill").textContent = lead ? "Retire lead" : "Kill";
    $("kill-yes").textContent = lead ? "Confirm retirement" : "Confirm Kill";
    $("retire-note").hidden = !lead;
    $("worker-change").hidden = !this.canManage(m) || !m.can_switch_model || m.status !== "waiting" || !!retired(m);
    const alias = m.model_alias || models.find((x) => x.board_model === m.model)?.alias || m.model;
    $("switch-model").innerHTML =
      (models.some((x) => x.alias === alias) ? "" : option(alias, alias, true)) + choices(alias);
    $("switch-effort").innerHTML = efforts(m.reasoning_effort);
    $("worker-stop").hidden = !this.canRetire();
  }

  private async action(args: ManageRequest) {
    if (this.busy || (args.action !== "doctor" && !this.writable)) return;
    const version = this.version;
    this.busy = true;
    this.controls(true);
    $("worker-status").textContent = args.action === "doctor" ? "Checking CLI and login…" : "Applying…";
    try {
      const result = await this.manage({
        ...args,
        ...(this.snapshot?.swarm_dir ? { swarm_dir: this.snapshot.swarm_dir } : {}),
      });
      if (version !== this.version) return;
      if ("checks" in result) {
        $("worker-status").textContent = "Engine " + result.engine_version;
        $("doctor-results").innerHTML = result.checks
          .map((c) => `<li>${c.ok ? "✓" : "!"} <b>${esc(c.id)}</b> ${esc(c.detail)}</li>`)
          .join("");
        return;
      }
      if (result.ok === false || result.error) throw new Error(result.error || "Request rejected");
      $("worker-status").textContent = result.status || "Updated";
      if (args.action === "add") {
        // The action can finish before the first roster poll reports the new slot.
        if (args.role === "lead") {
          this.awaitingAppointment = true;
          this.signature = "";
        }
        this.resetForm();
      }
      this.onChange();
    } catch (e) {
      if (version !== this.version) return;
      if (args.action === "model") {
        this.signature = "";
        this.render();
      }
      $("worker-status").textContent = e instanceof Error ? e.message : String(e);
    } finally {
      if (version === this.version) {
        this.busy = false;
        this.controls(false);
        this.disarm();
      }
    }
  }

  async tick(meta?: SwarmPollMeta) {
    // Even unchanged board responses carry the current run's access flags.
    if (meta && this.snapshot && meta.swarm_id === this.snapshot.swarm_id) {
      const read_only = meta.read_only ?? this.snapshot.read_only;
      const status = meta.status ?? this.snapshot.status;
      if (read_only !== this.snapshot.read_only || status !== this.snapshot.status) {
        this.snapshot = { ...this.snapshot, read_only, status };
        if (this.dialog.open) this.render();
      }
    }
    const dir = this.snapshot?.swarm_dir;
    if (!this.dialog.open || !dir || !this.selected || this.loading || document.hidden) return;
    const version = this.version,
      member = this.selected;
    this.loading = true;
    const log = $("worker-log");
    try {
      const res = await this.transcript({ swarm_dir: dir, member, since_index: this.cursor, limit: 200 });
      if (this.version !== version || !this.dialog.open) return;
      if (!res.ok || res.member !== member) throw new Error("Transcript unavailable");
      if (res.total < this.cursor || res.offset > this.cursor) {
        log.replaceChildren();
        this.cursor = res.total < this.cursor ? 0 : res.offset;
      }
      const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
      // Append only the unseen suffix. Open details and reading position survive polls.
      for (const event of res.events.slice(Math.max(0, this.cursor - res.offset))) {
        const row = document.createElement("details");
        const summary = document.createElement("summary");
        const pre = document.createElement("pre");
        summary.textContent = [new Date(event.ts).toLocaleTimeString(), event.kind, event.title]
          .filter(Boolean)
          .join(" · ");
        pre.textContent = event.text;
        row.append(summary, pre);
        row.open = event.kind === "text" || event.kind === "error";
        log.append(row);
      }
      this.cursor = Math.max(this.cursor, res.offset + res.events.length);
      $("log-status").textContent = this.cursor ? "" : "No transcript yet";
      if (follow) log.scrollTop = log.scrollHeight;
    } catch {
      if (version === this.version) $("log-status").textContent = "Transcript unavailable. Retrying…";
    } finally {
      if (version === this.version) this.loading = false;
    }
  }
}
