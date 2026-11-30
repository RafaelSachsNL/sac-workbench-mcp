/**
 * Data locking on SAC planning models, recorded from the modeler (2026-11-11):
 *
 *   1. Model Settings → Access and Privacy → Data Locking: fpa/model updateDesignTime with
 *      cube.dataLockingEnabled = true and cube.dataLockingConfig.metadata {defaultLockState, drivingDimensionsIds, modelId}
 *   2. Data Locking → driving dimensions: epm/objectmgr callFunction DATALOCKING updateDataLockingOfModel
 *   3. Grid cell → Locked: DATALOCKING setLockStateOfModel(model, [slice], {Version}, {Date: "YQM"}, state, true, false)
 *      slices address the Date hierarchy as a path: ["(all)", "2026"], ["(all)", "2026", "20261"] (Q1), … month "202601"
 *   4. Grid states: DATALOCKING getLockStatesOfModel → [{state, allowedStates}]; state 0 restricted, 1 locked, 2 open (allowedStates is a bit mask 1|2|4),
 *      -1 mixed (children differ)
 *
 * A write into a locked slice is refused by SAC ("no free cells available").
 */

import { browser } from "../browser/session.js";
import { sacGet } from "../auth/sac-client.js";
import { getConfig } from "../tools/_helpers.js";
import { fpaModel, getDesignTime, normalizeForUpdate, modelUpdateMetadata } from "./model-create.js";
import { monthRange, planningModel, type PlanningModel } from "./planwrite.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export type LockState = "locked" | "open";
// restricted (0) needs lock owners; setLockStateOfModel refuses it without ownership — not offered here
const STATE: Record<LockState, number> = { locked: 1, open: 2 };
const STATE_NAME: Record<number, string> = { 0: "restricted", 1: "locked", 2: "open", [-1]: "mixed" };

async function dl(fn: string, args: Json[]): Promise<Json> {
  const tenant = browser.tenantId;
  const res = await browser.request("POST", `/sap/fpa/services/rest/epm/objectmgr?tenant=${encodeURIComponent(tenant ?? "")}`, { action: "callFunction", data: { p1: "DATALOCKING", p2: fn, p3: args } });
  if (res.status >= 400) throw new Error(`Data locking ${fn} failed (${res.status}): ${JSON.stringify(res.body).slice(0, 800)}`);
  return res.body;
}

interface LockConfig {
  m: PlanningModel;
  pkg: string;
  enabled: boolean;
  driving: Json[];
  versionDim: string;
  changes: string[];
}

/** Turn data locking on (if needed) and make sure Version + the planning date dimension drive it. */
async function ensureLocking(model: string, apply: boolean, defaultState: LockState = "open"): Promise<LockConfig> {
  const m = await planningModel(model);
  const { cube, parentResId, version } = await getDesignTime(m.cubeId);
  const pkg = cube.packageName as string;
  const versionDim = m.dimensions.find((d) => d.type === "VersionDim")?.name ?? "Version";
  const changes: string[] = [];
  let enabled = Boolean(cube.dataLockingEnabled);
  let driving: Json[] = cube.dataLockingConfig?.metadata?.drivingDimensionsIds ?? [];
  if (!apply) return { m, pkg, enabled, driving, versionDim, changes };

  if (!enabled) {
    normalizeForUpdate(cube);
    cube.dataLockingEnabled = true;
    cube.dataLockingConfig = { metadata: { defaultLockState: STATE[defaultState], drivingDimensionsIds: [], modelId: m.cubeId } };
    const locks: Json[] = cube.planning?.checks?.globalLocks ?? [];
    if (cube.planning?.checks) cube.planning.checks.globalLocks = locks.some((l) => l.type === "Data Locking") ? locks.map((l) => (l.type === "Data Locking" ? { ...l, value: true } : l)) : [...locks, { type: "Data Locking", value: true }];
    Object.assign(cube, { isSample: false, isTemporary: false });
    await fpaModel({ action: "updateDesignTime", data: { resourceId: m.cubeId, parentResId, options: { batchMode: false }, cube, metadata: modelUpdateMetadata(), version } });
    enabled = true;
    changes.push(`Datensperre am Modell ${m.name} eingeschaltet (Standard: ${defaultState})`);
  }
  const names = driving.map((d) => d.name);
  const wanted = [versionDim, m.timeDimension].filter((n) => !names.includes(n));
  if (wanted.length) {
    const metadata = {
      modelId: m.cubeId,
      drivingDimensionsIds: [...driving.map((d) => ({ name: d.name, package: d.package ?? pkg })), ...wanted.map((n) => ({ name: n, package: pkg }))],
      defaultLockState: cube.dataLockingConfig?.metadata?.defaultLockState ?? STATE[defaultState],
    };
    const res = await dl("updateDataLockingOfModel", [{ metadata }]);
    driving = res?.metadata?.drivingDimensionsIds ?? metadata.drivingDimensionsIds;
    changes.push(`Treibende Dimensionen: ${driving.map((d) => d.name).join(", ")}`);
  }
  return { m, pkg, enabled, driving, versionDim, changes };
}

/** Date hierarchy path (YQM) for a year, quarter or month. */
export function datePath(period: string): string[] {
  const [from, to] = monthRange(period);
  const y = from.slice(0, 4);
  const q = (mo: string) => `${y}${Math.floor((Number(mo.slice(4)) - 1) / 3) + 1}`;
  if (from.endsWith("01") && to.endsWith("12") && from.slice(0, 4) === to.slice(0, 4)) return ["(all)", y];
  if (from === to) return ["(all)", y, q(from), from];
  if (q(from) === q(to) && Number(to) - Number(from) === 2) return ["(all)", y, q(from)];
  throw new Error(`Lock a year, a quarter or a month (e.g. "2026", "Q1 2026", "2026-03") — '${period}' is none of these`);
}

async function resolveVersionId(m: PlanningModel, version: string): Promise<string> {
  const res = await browser.request("GET", `/sap/fpa/services/rest/v1/internal/models/${m.cubeId}/versions?inputScheduleVersions=true`);
  const all: Json[] = (res.body as Json)?.versions ?? [];
  const n = version.trim().toLowerCase();
  const v = all.find((x) => x.id === version) ?? all.find((x) => String(x.description).toLowerCase() === n) ?? all.find((x) => x.id.toLowerCase() === `public.${n}`);
  if (!v) throw new Error(`Version '${version}' not found. Available: ${all.map((x) => x.description).join(", ")}`);
  if (!v.isPublic) throw new Error("Data locks apply to public versions");
  return v.id;
}

const hierarchies = (c: LockConfig) => ({ [c.versionDim]: null, [c.m.timeDimension]: "YQM" });

function checkDriving(c: LockConfig) {
  const extra = c.driving.map((d) => d.name).filter((n) => n !== c.versionDim && n !== c.m.timeDimension);
  if (extra.length) throw new Error(`The model also locks by ${extra.join(", ")} — this tool handles locks by version and time only`);
}

async function states(c: LockConfig, versionId: string, paths: string[][]): Promise<string[]> {
  const res: Json[] = await dl("getLockStatesOfModel", [
    c.m.cubeId,
    paths.map((p) => ({ slice: { [c.versionDim]: [versionId], [c.m.timeDimension]: [p] } })),
    { [c.versionDim]: [versionId] },
    hierarchies(c),
    c.driving,
    { resolveRestricted: false, includeAllowedStates: true, handleLBHShortIdsAsLeaves: true },
  ]);
  return (Array.isArray(res) ? res : []).map((x) => STATE_NAME[x.state] ?? String(x.state));
}

export async function planningYears(m: PlanningModel): Promise<string[]> {
  const res = (await sacGet(getConfig(), `/api/v1/dataexport/providers/sac/${m.cubeId}/${encodeURIComponent(m.timeDimension)}Master?$top=20000`)) as Json;
  return [...new Set<string>((res?.value ?? []).map((r: Json) => String(r.YEAR)).filter(Boolean))].sort();
}

/** Lock states of a version per year (and per quarter of `period`'s year if given). */
export async function lockStates(model: string, version: string, period?: string): Promise<Json> {
  const c = await ensureLocking(model, false);
  if (!c.enabled) return { model: c.m.name, dataLocking: false, note: "Data locking is off for this model — everything is open." };
  if (!c.driving.length) return { model: c.m.name, dataLocking: true, note: "No driving dimensions yet — everything has the default state." };
  checkDriving(c);
  const versionId = await resolveVersionId(c.m, version);
  const ys = period ? [monthRange(period)[0].slice(0, 4)] : await planningYears(c.m);
  const paths = ys.flatMap((y) => [["(all)", y], ...(period ? [1, 2, 3, 4].map((q) => ["(all)", y, `${y}${q}`]) : [])]);
  const st = await states(c, versionId, paths);
  return {
    model: c.m.name,
    version,
    dataLocking: true,
    drivingDimensions: c.driving.map((d) => d.name),
    states: Object.fromEntries(paths.map((p, i) => [p.length === 2 ? p[1] : `Q${p[2].slice(4)} ${p[1]}`, st[i]])),
  };
}

/**
 * Lock, restrict or open a version for a year/quarter/month — "Lock Actual 2026 against changes". Switches data
 * locking on and adds Version + Date as driving dimensions when needed (this changes the model settings).
 */
export async function setLock(model: string, version: string, period: string, state: LockState): Promise<Json> {
  const path = datePath(period);
  const c = await ensureLocking(model, true);
  checkDriving(c);
  const versionId = await resolveVersionId(c.m, version);
  const ok = await dl("setLockStateOfModel", [
    c.m.cubeId,
    [{ [c.versionDim]: [versionId], [c.m.timeDimension]: [path] }],
    { [c.versionDim]: [versionId] },
    hierarchies(c),
    STATE[state],
    true,
    false,
  ]);
  if (ok !== true) throw new Error(`SAC did not set the lock: ${JSON.stringify(ok).slice(0, 400)}`);
  const [now] = await states(c, versionId, [path]);
  return { model: c.m.name, version, period, state: now, ...(c.changes.length ? { modelChanges: c.changes } : {}) };
}

/**
 * Months of a range that are not open for a public version. Writes through a (temporary) data action are NOT stopped
 * by SAC data locking (T10 test 2026-11-12: a data action wrote into locked Actual 2026), so sac_plan_write and
 * sac_plan_copy check here before taking that route. Returns [] when the model has no data locking.
 */
export async function blockedMonths(cubeId: string, versionId: string, months: [string, string]): Promise<string[]> {
  if (!versionId.startsWith("public.")) return [];
  const c = await ensureLocking(cubeId, false);
  if (!c.enabled) return [];
  const defaultState = (await getDesignTime(c.m.cubeId)).cube.dataLockingConfig?.metadata?.defaultLockState;
  if (!c.driving.length) return defaultState === STATE.open || defaultState === undefined ? [] : [`all (default lock state ${STATE_NAME[defaultState] ?? defaultState})`];
  const extra = c.driving.map((d) => d.name).filter((n) => n !== c.versionDim && n !== c.m.timeDimension);
  if (extra.length) return [`unknown (model locks by ${extra.join(", ")})`];
  const list: string[] = [];
  for (let y = Number(months[0].slice(0, 4)), mo = Number(months[0].slice(4)); `${y}${String(mo).padStart(2, "0")}` <= months[1]; mo === 12 ? ((mo = 1), y++) : mo++) list.push(`${y}${String(mo).padStart(2, "0")}`);
  const st = await states(c, versionId, list.map((x) => datePath(x)));
  const blocked = list.filter((_, i) => st[i] !== "open");
  // whole years read better: "2026" instead of twelve months
  const years = [...new Set(blocked.map((x) => x.slice(0, 4)))];
  return years.flatMap((y) => {
    const ms = blocked.filter((x) => x.startsWith(y));
    return ms.length === 12 ? [y] : ms;
  });
}
