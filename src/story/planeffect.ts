/**
 * What a data action or multi action does to the numbers: totals per measure and year before and after, a preview on
 * a throw-away private copy of the target version, and multi action read / run-and-wait. T07–T10 had to check every
 * data action run with a dozen sac_plan_read calls; SAC itself reports only "success".
 */

import { sacGet, sacPost } from "../auth/sac-client.js";
import { getConfig } from "../tools/_helpers.js";
import { tenantPackage } from "./content.js";
import { findByName, getDataAction, objectmgr, runDataAction } from "./dataaction.js";
import { createPrivateVersion, currentStateId, listVersions, deletePrivateVersion, ensureEditMode, findVersion, planningModel, setUndoMarker, totalsByYear, type PlanningModel } from "./planwrite.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
type Totals = Record<string, Record<string, number>>;

const totals = (m: PlanningModel, versionId: string, _years?: string[]): Promise<Totals> => totalsByYear(m.cubeId, versionId);

/** Only what changed: [{measure, year, before, after, change, percent}]. */
/** Note for changed measures that store fewer decimals than SAC's 7: results are cut off, not rounded (T12 task 8). */
async function cutOffNote(cubeId: string, ch: Json[]): Promise<{ decimals?: string }> {
  const { measureScales } = await import("./dataaction.js");
  const scales = await measureScales(cubeId).catch(() => ({}) as Record<string, number>);
  const hit = [...new Set(ch.map((c) => c.measure))].filter((ms) => (scales[ms] ?? 7) < 7);
  return hit.length
    ? { decimals: `${hit.map((ms) => `${ms} stores ${scales[ms]} decimals`).join(", ")} — SAC cuts off further digits (no rounding), so a percentage change can come out slightly larger. Use ROUND() in the formula to round.` }
    : {};
}

function changes(before: Totals, after: Totals): Json[] {
  const out: Json[] = [];
  for (const ms of new Set([...Object.keys(before), ...Object.keys(after)]))
    for (const y of [...new Set([...Object.keys(before[ms] ?? {}), ...Object.keys(after[ms] ?? {})])].sort()) {
      const a = after[ms]?.[y] ?? 0;
      const b = before[ms]?.[y] ?? 0;
      if (Math.abs(a - b) < 1e-6) continue;
      // a note only when the run adds decimal places (Menge × 0,98), not for values that had cents before
      const places = (x: number) => (String(r6(x)).split(".")[1] ?? "").length;
      const fraction = places(a) > Math.max(places(b), 2);
      out.push({ measure: ms, year: y, before: b, after: a, change: r6(a - b), ...(b ? { percent: Math.round(((a - b) / b) * 10000) / 100 } : {}), ...(fraction ? { note: `now ${places(a)} decimals (before ${places(b)}) — use ROUND() in the formula for whole numbers or cents` } : {}) });
    }
  return out;
}

async function modelOf(dataAction: string): Promise<{ id: string; name: string; m: PlanningModel; rounds: boolean }> {
  const id = await findByName("PLANNINGSEQUENCE", dataAction);
  const da = await getDataAction(id);
  // formulas that round themselves need no cut-off note
  const scripts = (da.steps ?? []).filter((s: Json) => s.type === "SCRIPT").map((s: Json) => String(s.script ?? ""));
  // only steps that multiply or divide can produce extra decimals
  // (× 0 only creates empty cells, e.g. Apply Target's "Prepare Empty Months" — no decimals)
  const scaling = scripts.filter((s: string) => /[*/]/.test(s.replace(/\/\/.*$/gm, "").replace(/\[[a-z]\//g, "[").replace(/\*\s*0(?![.\d])/g, "")));
  const rounds = scaling.every((s: string) => /ROUND\s*\(/i.test(s));
  return { id, name: da.name, m: await planningModel(da.model), rounds };
}

/**
 * Run a data action and report the effect. dryRun: copy the target version into a temporary private version, run
 * there, compare, delete the copy — the target version is not touched.
 */
export async function runDataActionWithEffect(opts: {
  dataAction: string;
  targetVersion: string;
  parameters?: Record<string, string | string[] | number>;
  autoPublish?: boolean;
  dryRun?: boolean;
}): Promise<Json> {
  const { id, name, m, rounds } = await modelOf(opts.dataAction);
  const v = await findVersion(m, opts.targetVersion);
  const years: string[] = [];
  if (opts.dryRun) {
    const probeName = `MCP Vorschau ${Date.now()}`;
    // enforceLimit false: a public version with unpublished changes cannot be copied with the populate limit (PLAN_PRIV_PTPV, T11)
    const created = await createPrivateVersion(m.cubeId, v.id, probeName, undefined, { enforceLimit: false });
    const probeId: string = created.created.id;
    try {
      const before = await totals(m, probeId, years);
      const run = await runDataAction({ dataActionId: id, targetVersion: probeId, parameters: opts.parameters });
      const after = await totals(m, probeId, years);
      const ch = changes(before, after);
      return {
        dryRun: true,
        dataAction: name,
        model: m.name,
        targetVersion: v.description,
        changes: ch.length ? ch : "no change",
        ...(rounds ? {} : await cutOffNote(m.cubeId, ch)),
        ...(run?.executionResult?.messages?.length ? { messages: run.executionResult.messages } : {}),
        note: `Calculated on a temporary private copy of ${v.description} (deleted again); ${v.description} itself is unchanged. Steps that read other versions see what you see there (your unpublished changes included).`,
      };
    } finally {
      await deletePrivateVersion(m.cubeId, probeId).catch(() => undefined);
    }
  }
  const before = await totals(m, v.id, years);
  if (!opts.autoPublish) await ensureEditMode(m, v.id);
  const stateBefore = opts.autoPublish ? undefined : await currentStateId(m, v.id);
  const run = await runDataAction({ dataActionId: id, targetVersion: v.id, autoPublish: opts.autoPublish, parameters: opts.parameters });
  const stateAfter = opts.autoPublish ? undefined : await currentStateId(m, v.id);
  if (stateBefore && stateAfter && stateAfter !== stateBefore) setUndoMarker(m.cubeId, v.id, { before: stateBefore, after: stateAfter, steps: 1, what: `data action ${name}` });
  const after = await totals(m, v.id, years);
  const ch = changes(before, after);
  return {
    dataAction: name,
    model: m.name,
    targetVersion: v.description,
    changes: ch.length ? ch : "no change — check filters, parameters and the target version",
    ...(rounds ? {} : await cutOffNote(m.cubeId, ch)),
    ...(run?.executionResult?.messages?.length ? { messages: run.executionResult.messages } : {}),
    executionId: run?.executionId,
    ...(opts.autoPublish
      ? { published: true }
      : {
          note: v.isPublic ? "Unpublished — check, then sac_plan_publish (dryRun first), sac_plan_undo or sac_plan_revert." : "Saved in the private version — sac_plan_undo takes the run back in one step.",
          ...(stateBefore ? { undo: { stateIdBefore: stateBefore } } : {}),
        }),
  };
}

// ── multi actions ────────────────────────────────────────────────────────────────────────────────────────────────

/** Steps of a multi action: data action, target version, publish setting. */
export async function getMultiAction(idOrName: string): Promise<Json> {
  const id = await findByName("MULTIACTIONS", idOrName);
  const res = await objectmgr({
    action: "readObject",
    data: { p1: { type: "MULTIACTIONS", name: id, package: tenantPackage() }, p2: false, p3: { bIncludeAdditionalData: true, resourceOptions: { metadata: { name: true, description: true, ancestorPath: { name: true } } } } },
  });
  const def = res?.data ?? res;
  const tasks: Json[] = def?.multiActionTasks ?? def?.definition?.multiActionTasks ?? [];
  // order by dependency chain
  const ordered: Json[] = [];
  let cur = tasks.find((t) => t.taskDependency?.dependentTaskId === "$$STARTING_TASK$$");
  while (cur && !ordered.includes(cur)) {
    ordered.push(cur);
    cur = tasks.find((t) => t.taskDependency?.dependentTaskId === cur.id);
  }
  for (const t of tasks) if (!ordered.includes(t)) ordered.push(t);
  const meta = (t: Json, n: string) => t.taskMetadata?.find((x: Json) => x.name === n)?.value;
  const steps = [];
  for (const t of ordered) {
    const daRef = String(meta(t, "dataActionId") ?? "");
    const daId = daRef.split(":").pop() ?? "";
    let daName = daId;
    try {
      daName = daId ? (await getDataAction(daId)).name : "";
    } catch {
      /* keep id */
    }
    const field = (t.taskFields ?? []).find((f: Json) => f.type === "MEMBER") ?? {};
    steps.push({
      step: t.name,
      type: t.taskType,
      ...(daId ? { dataAction: daName, dataActionId: daId } : {}),
      ...(field.value ? { targetVersion: field.value.memberIds?.[0] ?? field.value.memberId, model: field.cubeId } : {}),
      autoPublish: Boolean(meta(t, "autoPublish")?.enabled),
    });
  }
  return {
    multiAction: res?.metadata?.resource?.name ?? def?.name ?? id,
    id,
    executeId: `${tenantPackage()}:${id}`,
    publicApi: def?.publicAPIAccess,
    steps,
    publishes: steps.some((s) => s.autoPublish) ? "yes — at least one step publishes directly" : "no — results stay unpublished",
  };
}

/**
 * Preview of a whole multi action: every target version is copied into a temporary private version, the data action
 * steps run there in their order, the totals are compared, the copies are deleted. Steps that read another version
 * explicitly (RESULTLOOKUP [d/Version] = "public.Plan") see the real version, not the copy of an earlier step.
 */
export async function previewMultiAction(multiAction: string): Promise<Json> {
  const info = await getMultiAction(multiAction.split(":").pop()!);
  const steps = (info.steps as Json[]).filter((s) => s.dataActionId && s.model && s.targetVersion);
  if (!steps.length) throw new Error(`${info.multiAction} has no data action steps to preview`);
  const probes = new Map<string, { m: PlanningModel; versionId: string; probeId: string; before: Totals }>();
  try {
    for (const s of steps) {
      const key = `${s.model}|${s.targetVersion}`;
      if (probes.has(key)) continue;
      const m = await planningModel(s.model);
      const created = await createPrivateVersion(m.cubeId, s.targetVersion, `MCP Vorschau ${Date.now()}`, undefined, { enforceLimit: false });
      const probeId: string = created.created.id;
      probes.set(key, { m, versionId: s.targetVersion, probeId, before: await totals(m, probeId) });
    }
    const ran: string[] = [];
    for (const s of steps) {
      const p = probes.get(`${s.model}|${s.targetVersion}`)!;
      await runDataAction({ dataActionId: s.dataActionId, targetVersion: p.probeId });
      ran.push(`${s.step}: ${s.dataAction} → ${s.targetVersion}`);
    }
    const effect = [];
    for (const p of probes.values()) {
      const ch = changes(p.before, await totals(p.m, p.probeId));
      effect.push({ model: p.m.name, version: p.versionId, changes: ch.length ? ch : "no change" });
    }
    return {
      dryRun: true,
      multiAction: info.multiAction,
      steps: ran,
      effect,
      publishes: info.publishes,
      note: "Calculated on temporary private copies of the target versions (deleted again); nothing changed. Steps that read another version explicitly see its real data.",
    };
  } finally {
    for (const p of probes.values()) await deletePrivateVersion(p.m.cubeId, p.probeId).catch(() => undefined);
  }
}

/** Run a multi action (official API), optionally wait for the end and report the effect per target version. */
export async function executeMultiAction(opts: { multiAction: string; parameterValues?: Json[]; wait?: boolean; timeoutSeconds?: number }): Promise<Json> {
  const cfg = getConfig();
  const executeId = opts.multiAction.includes(":") ? opts.multiAction : `${tenantPackage()}:${await findByName("MULTIACTIONS", opts.multiAction)}`;
  let info: Json | undefined;
  try {
    info = await getMultiAction(executeId.split(":").pop()!);
  } catch {
    info = undefined;
  }
  const wait = opts.wait !== false;
  // effect: totals of each (model, version) the steps write to
  const targets: { m: PlanningModel; versionId: string; years: string[] }[] = [];
  if (wait && info)
    for (const s of info.steps)
      if (s.model && s.targetVersion && !targets.some((t) => t.m.cubeId === s.model && t.versionId === s.targetVersion)) {
        const m = await planningModel(s.model);
        targets.push({ m, versionId: s.targetVersion, years: [] });
      }
  const before = await Promise.all(targets.map((t) => totals(t.m, t.versionId, t.years)));
  const started: Json = await sacPost(cfg, `/api/v1/multiActions/${executeId}/executions`, { parameterValues: opts.parameterValues ?? [] });
  const executionId = started?.executionId;
  if (!wait || !executionId) return { started: true, executionId, executeId, ...(info ? { steps: info.steps } : {}), hint: "Check with sac_multi_action_get_status" };
  const deadline = Date.now() + (opts.timeoutSeconds ?? 300) * 1000;
  let status: Json;
  for (;;) {
    status = await sacGet(cfg, `/api/v1/multiActions/${executeId}/executions/${executionId}`);
    const s = String(status?.status ?? "").toLowerCase();
    if (s && !["running", "pending", "inprogress", "in_progress", "queued", "started"].includes(s)) break;
    if (Date.now() > deadline) return { executionId, status: status?.status, note: `Still running after ${opts.timeoutSeconds ?? 300} s — check with sac_multi_action_get_status` };
    await new Promise((r) => setTimeout(r, 3000));
  }
  const effect = [];
  for (const [i, t] of targets.entries()) {
    const ch = changes(before[i], await totals(t.m, t.versionId, t.years));
    effect.push({ model: t.m.name, version: t.versionId, changes: ch.length ? ch : "no change", ...(await cutOffNote(t.m.cubeId, ch)) });
  }
  return {
    multiAction: info?.multiAction ?? executeId,
    executionId,
    status: status?.status,
    ...(status?.executionResult?.messages?.length ? { messages: status.executionResult.messages } : {}),
    ...(effect.length ? { effect } : {}),
    ...(info && !info.steps.some((s: Json) => s.autoPublish) ? { note: "Unpublished — check, then sac_plan_publish (dryRun first) or sac_plan_revert per version." } : {}),
  };
}

/**
 * Multi actions a story button started (from the calls check_runtime saw): wait for their end via the public status
 * API (the story's instanceId is the execution id) and name the versions they left with unpublished changes.
 */
export async function followStartedMultiActions(calls: { request: string; response: string }[], timeoutSeconds = 180): Promise<Json[]> {
  const cfg = getConfig();
  const out: Json[] = [];
  for (const c of calls) {
    const ma = c.request.match(/"p1":"MULTIACTIONS:([^:"]+):([0-9A-F]{32})","p2":"execute"/);
    if (!ma) continue;
    const instanceId = c.response.match(/"instanceId":"([0-9A-F]{32})"/)?.[1];
    const executeId = `${ma[1]}:${ma[2]}`;
    let info: Json;
    try {
      info = await getMultiAction(ma[2]);
    } catch {
      info = undefined;
    }
    const entry: Json = { multiAction: info?.multiAction ?? executeId, started: /"started":true/.test(c.response) };
    const severity = c.response.match(/"maxSeverity":"(\w+)"/)?.[1];
    if (severity && severity !== "INFO") entry.validation = severity;
    if (instanceId) {
      const deadline = Date.now() + timeoutSeconds * 1000;
      for (;;) {
        let st: Json;
        try {
          st = await sacGet(cfg, `/api/v1/multiActions/${executeId}/executions/${instanceId}`);
        } catch (e) {
          entry.status = `unknown (${String((e as Error).message ?? e).slice(0, 120)})`;
          break;
        }
        const s = String(st?.status ?? "").toLowerCase();
        if (s && !["running", "pending", "inprogress", "in_progress", "queued", "started"].includes(s)) {
          entry.status = st.status;
          if (st?.executionResult?.messages?.length) entry.messages = st.executionResult.messages;
          break;
        }
        if (Date.now() > deadline) {
          entry.status = `still running after ${timeoutSeconds} s`;
          break;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (info) {
      entry.steps = info.steps.map((s: Json) => `${s.step}: ${s.dataAction} → ${s.targetVersion}${s.autoPublish ? " (publishes)" : ""}`);
      const models = [...new Set(info.steps.map((s: Json) => s.model).filter(Boolean))] as string[];
      const pending: string[] = [];
      for (const cube of models) {
        const m = await planningModel(cube);
        for (const v of (await listVersions(cube)).versions) if (v.unpublishedChanges && info.steps.some((s: Json) => s.model === cube && s.targetVersion === v.id)) pending.push(`${m.name} ${v.name}`);
      }
      if (pending.length) entry.unpublishedChanges = `${pending.join(", ")} — check with sac_plan_publish dryRun, then publish or sac_plan_revert`;
    }
    out.push(entry);
  }
  return out;
}
