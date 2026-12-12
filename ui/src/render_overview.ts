import type { OverviewDoc, SwarmView } from "./types";

// Old runs can have an overview but no plan. Use it only when the native sources are absent.
function legacyView(doc?: OverviewDoc | null) {
  if (!doc?.goal && !doc?.groups?.length && !doc?.attention?.length) return null;
  const groups = doc.groups ?? [];
  return {
    as_of_seq: doc.as_of_seq,
    headline: doc.summary || doc.goal,
    goal: { title: doc.goal, line: doc.summary ?? "" },
    workstreams: groups.map((g) => ({
      id: g.id,
      title: g.title,
      owners: g.owners,
      note: g.summary,
      state: g.status === "running" ? "active" : g.status,
      refs: g.refs?.map((seq) => ({ seq })),
    })),
    threads: groups.map((g) => ({ id: g.id, title: g.title, workstreams: [g.id], now: g.summary })),
    attention: doc.attention?.map((a) => ({
      ...a,
      why: a.detail,
      refs: [{ seq: a.seq, member: a.agent }],
    })),
  };
}

export function projectOverview(view?: SwarmView | null, legacy?: OverviewDoc | null) {
  return {
    exists: view?.exists ?? false,
    dir: view?.dir,
    json: view?.json ?? legacyView(legacy),
    jsonMtime: view?.json_mtime,
    jsonError: view?.json_error,
    html: view?.html,
    htmlError: view?.html_error,
    htmlKey: view?.html_key,
  };
}
