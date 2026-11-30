/**
 * Planning data entry without a story, recorded from typing a value into an SAC planning table.
 *
 * The table sends an InA Analytics query plus NewValues (cell coordinates, value as string, action data_entry,
 * PlanningMode ForcePlanning); SAC disaggregates the value to the leaves (e.g. quarter → months, category →
 * products, proportionally to existing values). Here the query has no row dimensions — every target member is a
 * filter — so the result is always exactly one cell [0,0], even where nothing is booked yet.
 *
 *   SAC planning model:      /sap/bc/ina/service/v2/GetResponse
 *   Seamless (Datasphere):   /lcs/dwc/<DataSource.System>/sap/bc/ina/service/v2/GetResponse
 *
 * Public versions are put into edit mode first (version-actions/start-public-edit); entries stay unpublished until
 * publishVersion (or the user publishes in SAC).
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HOME_DIR } from "../config.js";
import { browser } from "../browser/session.js";
import { sacGet } from "../auth/sac-client.js";
import { getConfig } from "../tools/_helpers.js";
import { dirOf } from "../paths.js";
import { contentlib } from "./content.js";
import type { ModelRef } from "./fragments.js";
import { fetchModelMetadata, fetchSacModelMetadata, type ModelMetadata } from "./metadata.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const TEMPLATE = resolve(dirOf(import.meta.url), "..", "..", "templates", "ina_planning_query.json");
const tpl = () => JSON.parse(readFileSync(TEMPLATE, "utf8"));

export interface PlanningModel {
  cubeId: string;
  name: string;
  description: string;
  dataSource: Json;
  endpoint: string;
  timeDimension: string;
  dimensions: { name: string; description: string; type: string }[];
  measures: { name: string; description: string; calculated: boolean }[];
  /** analytic SAC model (no planning): readable like a planning model, not writable */
  analytic?: boolean;
}

async function findCubeId(model: string): Promise<{ cubeId: string; name: string }> {
  if (/^C[0-9a-z]{20,}$/.test(model)) return { cubeId: model, name: model };
  // a model created seconds ago is not in the search index yet — retry for up to ~30 s
  let exact: Json[] = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    const hits: Json[] = await contentlib("getSearchList", { type: "CUBE", value: model, bIncTemporary: false, spaceId: null });
    exact = (Array.isArray(hits) ? hits : []).filter((h) => String(h.name).toLowerCase() === model.toLowerCase());
    if (exact.length) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (exact.length !== 1) throw new Error(exact.length ? `Model name '${model}' is ambiguous — pass the model id (C…)` : `Model '${model}' not found`);
  return { cubeId: exact[0].resourceId, name: exact[0].name };
}

export async function planningModel(model: string): Promise<PlanningModel> {
  const m = await sacModel(model);
  if (m.analytic) throw new Error(`'${m.name}' is not an SAC planning model`);
  return m;
}

/**
 * SAC model, planning or analytic. Analytic models carry no DataSource in their definition; stories address them
 * like native planning models (recorded from the UI: dataset planning:[TENANT_<pkg>][][/<model package>/<id>_qs],
 * datasetType Analytic, InA Type Planning), with the tenant's own package — not the model's — in the schema.
 */
export async function sacModel(model: string): Promise<PlanningModel> {
  const { cubeId, name } = await findCubeId(model);
  // a model created seconds ago is not readable yet (RESOURCE_NOT_EXIST) — wait like the other model tools
  let res: Json;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await contentlib("getContent", { resourceType: "CUBE", resourceId: cubeId, oOpt: {} });
      break;
    } catch (e) {
      if (attempt >= 10 || !String(e).includes("RESOURCE_NOT_EXIST")) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  const cd = typeof res.cdata === "string" ? JSON.parse(res.cdata) : res.cdata;
  const analytic = res.resourceSubtype === "ANALYTIC";
  if (!analytic && (cd?.type !== "Planning" || !cd.DataSource)) throw new Error(`'${res.name ?? name}' is not an SAC model the generator can bind`);
  const tenantPkg = String(res.sourceResource?.packageId ?? "").replace(/^t\./, "");
  if (analytic && !tenantPkg) throw new Error(`Cannot tell the tenant schema for '${res.name ?? name}'`);
  const dataSource = analytic
    ? { ObjectName: `/${res.packageId}/${cubeId}_qs`, SchemaName: `TENANT_${tenantPkg}`, Type: "Planning", Description: res.description ?? res.name }
    : cd.DataSource;
  const system = dataSource.System as string | undefined;
  return {
    cubeId,
    name: res.name ?? name,
    description: res.description ?? "",
    analytic,
    dataSource,
    endpoint: system ? `/lcs/dwc/${encodeURIComponent(system)}/sap/bc/ina/service/v2/GetResponse` : "/sap/bc/ina/service/v2/GetResponse",
    timeDimension: cd?.planningTimeDimension,
    dimensions: (cd?.dimensions ?? []).map((d: Json) => ({ name: d.name ?? d.dimensionId, description: d.description ?? "", type: d.type })),
    measures: (cd?.measures ?? []).map((m: Json) => ({ name: m.measure, description: m.description ?? m.measure, calculated: Boolean(m.calculated) || Boolean(m.formula) })),
  };
}

async function ina(m: PlanningModel, definition: Json): Promise<Json> {
  const t = tpl();
  const body = {
    Batch: [
      {
        Analytics: { Capabilities: t.Capabilities, DataSource: { ...m.dataSource, InstanceId: randomUUID() }, Definition: definition, Language: t.Language },
        Options: [],
      },
    ],
  };
  const res = await browser.request("POST", m.endpoint, body);
  const out = res.body as Json;
  if (res.status >= 400 || typeof out !== "object") throw new Error(`InA request failed (${res.status}): ${JSON.stringify(out).slice(0, 800)}`);
  const batch = out.Batch?.[0] ?? out;
  const errors = (batch.Messages ?? []).filter((x: Json) => x.Type === 2 || x.Severity === "Error" || x.MessageClass === "Error");
  if (errors.length) {
    const text = errors.map((x: Json) => x.Text ?? JSON.stringify(x)).join("; ").slice(0, 800);
    const hint = /no free cells available/i.test(text) ? " — the cells are probably locked (data locking, see sac_plan_lock_states) or otherwise read-only" : "";
    throw new Error(`SAC refused: ${text}${hint}`);
  }
  if (!batch.Grids) throw new Error(`Unexpected InA answer: ${JSON.stringify(out).slice(0, 800)}`);
  return batch.Grids[0];
}

const cellValues = (grid: Json): number[] => {
  const v = grid.Cells?.Values;
  const list = Array.isArray(v) ? v : (v?.Values ?? []);
  return list.map((x: Json) => Number(x));
};

/** Members of a dimension: id + description (master data, not only booked). */
export async function dimensionMembers(m: PlanningModel, dimension: string): Promise<{ id: string; description: string }[]> {
  const grid = await ina(m, {
    Dimensions: [
      {
        Attributes: [
          { Name: `${dimension}.ID`, Obtainability: "UserInterface" },
          { Name: `${dimension}.Description`, Obtainability: "UserInterface" },
        ],
        Axis: "Rows",
        Name: dimension,
        ReadMode: "Master",
        ResultStructure: [{ Result: "Members", Visibility: "Visible" }],
      },
      { Axis: "Columns", Name: "CustomDimension1", Members: [{ MemberName: m.measures.find((x) => !x.calculated)?.name ?? m.measures[0].name, Visibility: "Visible" }] },
    ],
    ResultSetFeatureRequest: tpl().ResultSetFeatureRequest,
  });
  const attrs = grid.Axes?.[0]?.Dimensions?.[0]?.Attributes ?? [];
  const ids: string[] = attrs.find((a: Json) => a.Name === `${dimension}.ID`)?.Values ?? [];
  const texts: string[] = attrs.find((a: Json) => a.Name === `${dimension}.Description`)?.Values ?? [];
  return ids.map((id, i) => ({ id, description: texts[i] ?? "" })).filter((x) => x.id);
}

/** "Q1 2025", "2025-Q1", "H1 2025", "2025", "202501", "2025-01", "01.2025" → [first month, last month] as YYYYMM. */
const MONTH_NAMES: Record<string, number> = {
  JAN: 1, JANUAR: 1, JANUARY: 1, FEB: 2, FEBRUAR: 2, FEBRUARY: 2, MAR: 3, MÄR: 3, MAERZ: 3, MÄRZ: 3, MARCH: 3, APR: 4, APRIL: 4,
  MAI: 5, MAY: 5, JUN: 6, JUNI: 6, JUNE: 6, JUL: 7, JULI: 7, JULY: 7, AUG: 8, AUGUST: 8, SEP: 9, SEPT: 9, SEPTEMBER: 9,
  OKT: 10, OCT: 10, OKTOBER: 10, OCTOBER: 10, NOV: 11, NOVEMBER: 11, DEZ: 12, DEC: 12, DEZEMBER: 12, DECEMBER: 12,
};

/**
 * Month ranges: "2026-11..2026-12", "2026-11 bis 2026-12", "11.2026–12.2026", "Nov–Dez 2026", "Nov 2026 - Feb 2027"
 * (T13 dress rehearsal: "November and December 2026" had to be split into single months).
 */
function rangeOf(p: string): [string, string] | undefined {
  // explicit separators first; a bare "-" only between two month names or two "MM.YYYY" (2026-11 is one month)
  let parts: string[] = [];
  for (const sep of [/\s*\.\.\s*/, /\s*[–—]\s*/, /\s+BIS\s+/, /\s+TO\s+/, /\s+UND\s+/, /\s+AND\s+/, /\s+-\s+/]) {
    parts = p.split(sep).filter(Boolean);
    if (parts.length === 2) break;
  }
  if (parts.length !== 2) {
    const m = p.match(/^([A-ZÄ]+\.?(?:\s+\d{4})?|\d{2}\.\d{4})-([A-ZÄ]+\.?(?:\s+\d{4})?|\d{2}\.\d{4})$/);
    if (m) parts = [m[1], m[2]];
  }
  if (parts.length !== 2) return undefined;
  const year = (s: string) => s.match(/(\d{4})/)?.[1];
  const one = (s: string, fallbackYear?: string): string | undefined => {
    const name = s.match(/^([A-ZÄ]+)\.?(?:\s+(\d{4}))?$/);
    if (name && MONTH_NAMES[name[1]]) {
      const y = name[2] ?? fallbackYear;
      return y ? `${y}${String(MONTH_NAMES[name[1]]).padStart(2, "0")}` : undefined;
    }
    try {
      const [a, b] = monthRange(s);
      return a === b ? a : undefined;
    } catch {
      return undefined;
    }
  };
  const y2 = year(parts[1]);
  const from = one(parts[0], y2);
  const to = one(parts[1], year(parts[0]));
  if (!from || !to) return undefined;
  if (from > to) throw new Error(`Period '${p}': start after end`);
  return [from, to];
}

export function monthRange(period: string): [string, string] {
  const p = period.trim().toUpperCase();
  const range = /\.\.|–|—|\sBIS\s|\sTO\s|\sUND\s|\sAND\s|\s-\s|^[A-ZÄ]+\.?-[A-ZÄ]|^\d{2}\.\d{4}-\d{2}\.\d{4}$/.test(p) ? rangeOf(p) : undefined;
  if (range) return range;
  let m = p.match(/^Q([1-4])[\s./-]*(\d{4})$/) ?? p.match(/^(\d{4})[\s./-]*Q([1-4])$/);
  if (m) {
    const [q, y] = /^Q/.test(p) ? [Number(m[1]), m[2]] : [Number(m[2]), m[1]];
    return [`${y}${String(q * 3 - 2).padStart(2, "0")}`, `${y}${String(q * 3).padStart(2, "0")}`];
  }
  m = p.match(/^H([12])[\s./-]*(\d{4})$/) ?? p.match(/^(\d{4})[\s./-]*H([12])$/);
  if (m) {
    const [h, y] = /^H/.test(p) ? [Number(m[1]), m[2]] : [Number(m[2]), m[1]];
    return h === 1 ? [`${y}01`, `${y}06`] : [`${y}07`, `${y}12`];
  }
  if ((m = p.match(/^(\d{4})$/))) return [`${m[1]}01`, `${m[1]}12`];
  if ((m = p.match(/^(\d{4})[-./]?(\d{2})$/))) return [`${m[1]}${m[2]}`, `${m[1]}${m[2]}`];
  if ((m = p.match(/^(\d{2})[./-](\d{4})$/))) return [`${m[2]}${m[1]}`, `${m[2]}${m[1]}`];
  const single = p.match(/^([A-ZÄ]+)\.?\s+(\d{4})$/);
  if (single && MONTH_NAMES[single[1]]) {
    const mm = `${single[2]}${String(MONTH_NAMES[single[1]]).padStart(2, "0")}`;
    return [mm, mm];
  }
  throw new Error(`Period '${period}' not understood — use e.g. "Q1 2025", "H2 2025", "2025", "2025-03", "Nov 2026", "2026-11..2026-12", "Nov–Dez 2026"`);
}

export interface PlanCell {
  model: string;
  version: string;
  measure: string;
  /** dimension (name or description) → member (id or description); several members = their total */
  members: Record<string, string | string[]>;
  /** time: "Q1 2025", "2025", "2025-03" … (planning time dimension); omitted = no time restriction */
  period?: string;
}

/**
 * Hierarchy nodes → their leaves. In a parent-child dimension the node (e.g. DE) is a member of its own: a filter on
 * DE.ID reads only what is booked on DE itself (0), and a write books onto DE instead of DE_NORD/DE_SUED (T07, task 4).
 * Children come from the data export service (<Dim>MasterWithHierarchy, one <H>_PARENTID column per hierarchy).
 * Returns undefined when the dimension has no hierarchy or the service is not reachable.
 */
export async function hierarchyChildren(m: PlanningModel, dimension: string): Promise<Map<string, string[]> | undefined> {
  let rows: Json[];
  try {
    const res = (await sacGet(getConfig(), `/api/v1/dataexport/providers/sac/${m.cubeId}/${encodeURIComponent(dimension)}MasterWithHierarchy`)) as Json;
    rows = Array.isArray(res?.value) ? res.value : [];
  } catch {
    return undefined;
  }
  const parentCols = Object.keys(rows[0] ?? {}).filter((k) => k.endsWith("_PARENTID"));
  if (!parentCols.length) return undefined;
  const children = new Map<string, string[]>();
  for (const col of parentCols)
    for (const r of rows) {
      const parent = r[col];
      if (!parent || !r.ID) continue;
      const list = children.get(parent) ?? [];
      if (!list.includes(r.ID)) list.push(r.ID);
      children.set(parent, list);
    }
  return children;
}

export function leavesOf(id: string, children: Map<string, string[]>, seen = new Set<string>()): string[] {
  const kids = children.get(id);
  if (!kids?.length || seen.has(id)) return [id];
  seen.add(id);
  return kids.flatMap((k) => leavesOf(k, children, seen));
}

interface Resolved {
  model: PlanningModel;
  version: { id: string; description: string };
  measure: string;
  filters: { dimension: string; members: { id: string; description: string }[] }[];
  months?: [string, string];
  /** hierarchy nodes that were replaced by their leaves */
  expanded?: Record<string, string[]>;
}

const norm = (s: string) => s.trim().toLowerCase();

async function resolveCell(cell: PlanCell): Promise<Resolved> {
  const model = await planningModel(cell.model);
  const measure = model.measures.find((x) => norm(x.name) === norm(cell.measure) || norm(x.description) === norm(cell.measure));
  if (!measure) throw new Error(`Measure '${cell.measure}' not in ${model.name}. Available: ${model.measures.map((x) => x.name).join(", ")}`);
  if (measure.calculated) throw new Error(`'${measure.name}' is calculated and cannot be planned directly`);
  const versionDim = model.dimensions.find((d) => d.type === "VersionDim")?.name ?? "Version";
  const versions = await dimensionMembers(model, versionDim);
  const v = versions.find((x) => norm(x.id) === norm(cell.version) || norm(x.description) === norm(cell.version) || norm(x.id) === `public.${norm(cell.version)}`);
  if (!v) throw new Error(`Version '${cell.version}' not found. Available: ${versions.map((x) => x.description || x.id).join(", ")}`);
  const filters: Resolved["filters"] = [];
  const expanded: Record<string, string[]> = {};
  for (const [dimIn, wanted] of Object.entries(cell.members)) {
    const dim = model.dimensions.find((d) => norm(d.name) === norm(dimIn) || norm(d.description) === norm(dimIn));
    if (!dim) throw new Error(`Dimension '${dimIn}' not in ${model.name}. Available: ${model.dimensions.map((d) => d.name).join(", ")}`);
    const all = await dimensionMembers(model, dim.name);
    const members = (Array.isArray(wanted) ? wanted : [wanted]).map((w) => {
      const hit = all.find((x) => norm(x.id) === norm(w)) ?? all.find((x) => norm(x.description) === norm(w));
      if (!hit) throw new Error(`'${w}' is not a member of ${dim.name}. Examples: ${all.slice(0, 12).map((x) => `${x.id} (${x.description})`).join(", ")}`);
      return hit;
    });
    const children = await hierarchyChildren(model, dim.name);
    const leaves: { id: string; description: string }[] = [];
    for (const mb of members) {
      const ids = children ? leavesOf(mb.id, children) : [mb.id];
      if (ids.length > 1 || ids[0] !== mb.id) expanded[`${dim.name}.${mb.id}`] = ids;
      for (const id of ids) if (!leaves.some((x) => x.id === id)) leaves.push(all.find((x) => x.id === id) ?? { id, description: "" });
    }
    filters.push({ dimension: dim.name, members: leaves });
  }
  return { model, version: v, measure: measure.name, filters, months: cell.period ? monthRange(cell.period) : undefined, ...(Object.keys(expanded).length ? { expanded } : {}) };
}

function cellSelection(r: Resolved): Json[] {
  return [
    { SetOperand: { Elements: [{ Comparison: "=", Low: r.measure }], FieldName: "[Measures].[Measures]" } },
    { SetOperand: { Elements: [{ Comparison: "=", Low: r.version.id }], FieldName: "Version.ID" } },
    ...r.filters.map((f) => ({ SetOperand: { Elements: f.members.map((x) => ({ Comparison: "=", Low: x.id })), FieldName: `${f.dimension}.ID` } })),
    ...(r.months ? [{ SetOperand: { Elements: [{ Comparison: "BETWEEN", Low: r.months[0], High: r.months[1] }], FieldName: `${r.model.timeDimension}.CALMONTH` } }] : []),
  ];
}

function cellQuery(r: Resolved): Json {
  const sel: Json[] = [
    { SetOperand: { Elements: [{ Comparison: "=", Low: r.measure }], FieldName: "[Measures].[Measures]" } },
    { SetOperand: { Elements: [{ Comparison: "=", Low: r.version.id }], FieldName: "Version.ID" } },
    ...r.filters.map((f) => ({ SetOperand: { Elements: f.members.map((x) => ({ Comparison: "=", Low: x.id })), FieldName: `${f.dimension}.ID` } })),
    ...(r.months ? [{ SetOperand: { Elements: [{ Comparison: "BETWEEN", Low: r.months[0], High: r.months[1] }], FieldName: `${r.model.timeDimension}.CALMONTH` } }] : []),
  ];
  return {
    Dimensions: [{ Axis: "Columns", Name: "CustomDimension1", Members: [{ MemberName: r.measure, Visibility: "Visible" }] }],
    DynamicFilter: { Selection: { Operator: { Code: "And", SubSelections: sel } } },
    Hints: tpl().Hints,
    ResultSetFeatureRequest: tpl().ResultSetFeatureRequest,
  };
}

const describe = (r: Resolved) => ({
  model: r.model.name,
  version: r.version.description || r.version.id,
  measure: r.measure,
  members: Object.fromEntries(r.filters.map((f) => [f.dimension, f.members.map((x) => x.description || x.id)])),
  ...(r.months ? { months: `${r.months[0]}–${r.months[1]}` } : {}),
  ...(r.expanded ? { hierarchyNodes: Object.fromEntries(Object.entries(r.expanded).map(([k, v]) => [k, `→ leaves ${v.join(", ")}`])) } : {}),
});

/** Current value of one (aggregated) cell. */
export async function readPlanCell(cell: PlanCell): Promise<{ value: number; cell: Json }> {
  const r = await resolveCell(cell);
  const grid = await ina(r.model, cellQuery(r));
  return { value: cellValues(grid)[0] ?? 0, cell: describe(r) };
}

const versionsPath = (cubeId: string) => `/sap/fpa/services/rest/v1/internal/models/${cubeId}`;

/** Public versions are planned in an edit copy (what the table does on the first entry). */
export async function ensureEditMode(m: PlanningModel, versionId: string): Promise<boolean> {
  if (!versionId.startsWith("public.")) return false;
  const list = await browser.request("GET", `${versionsPath(m.cubeId)}/versions?inputScheduleVersions=true`);
  const v = ((list.body as Json)?.versions ?? []).find((x: Json) => x.id === versionId);
  if (v?.isInPublicEditMode) return false;
  const res = await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/start-public-edit`, { versionId, enforceLimit: true, addDefaultPlanningArea: true });
  if (res.status >= 400) throw new Error(`Could not start editing ${versionId} (${res.status}): ${JSON.stringify(res.body).slice(0, 500)}`);
  return true;
}

export interface PlanWriteResult {
  cell: Json;
  before: number;
  target: number;
  /** read back after writing (not set for dryRun) */
  after?: number;
  startedEditMode: boolean;
  dryRun: boolean;
  /** explicit distribution: one entry per written part */
  parts?: { member: Record<string, string>; before: number; target: number; change: number; share: number }[];
  distribution?: Json;
  /** state to go back to with sac_plan_undo (a distributed write is many history steps) */
  undo?: Json;
}

/**
 * Set one (aggregated) cell: absolute value, percentage change or delta. SAC distributes the change to the booked
 * leaves proportionally (or evenly where nothing is booked). Unpublished until published.
 */
export async function writePlanCell(cell: PlanCell, change: { value?: number; percent?: number; delta?: number }, dryRun = false, dist: Distribution = {}): Promise<PlanWriteResult> {
  const given = ["value", "percent", "delta"].filter((k) => (change as Json)[k] !== undefined);
  if (given.length !== 1) throw new Error("Pass exactly one of value, percent, delta");
  const r = await resolveCell(cell);
  if (dist.distributeBy?.length || (dist.mode && dist.mode !== "proportional")) return writeDistributed(r, change, dryRun, dist);
  const before = cellValues(await ina(r.model, cellQuery(r)))[0] ?? 0;
  const target = change.value ?? (change.percent !== undefined ? before * (1 + change.percent / 100) : before + (change.delta ?? 0));
  const rounded = roundTo(target, dist.decimals ?? 6);
  if (dryRun) return { cell: describe(r), before, target: rounded, startedEditMode: false, dryRun: true, ...(await lockWarning(r)) };
  const w = await writeUnits(r, [{ filters: r.filters, months: r.months, target: rounded }]);
  const after = cellValues(await ina(r.model, cellQuery(r)))[0] ?? 0;
  return { cell: describe(r), before, target: rounded, after, startedEditMode: w.startedEditMode, dryRun: false, ...(w.undo ? { undo: w.undo } : {}) };
}

export interface CellChange {
  /** added to / overriding the shared members */
  members?: Record<string, string | string[]>;
  period?: string;
  value?: number;
  percent?: number;
  delta?: number;
}

const MAX_CELLS = 200;

/**
 * Several cells of one measure in one call (e.g. Nov and Dec quantities of five stores): every cell is resolved and
 * read, then all are written together — leaf cells of single months as one data action (one history step), others
 * one by one like writePlanCell. SAC distributes aggregated cells as usual.
 */
export async function writePlanCells(base: PlanCell, cells: CellChange[], dryRun = false, decimals?: number): Promise<Json> {
  if (!cells.length) throw new Error("cells is empty");
  if (cells.length > MAX_CELLS) throw new Error(`${cells.length} cells — at most ${MAX_CELLS} per call`);
  const rows: { r: Resolved; before: number; target: number }[] = [];
  for (const [i, c] of cells.entries()) {
    const given = ["value", "percent", "delta"].filter((k) => (c as Json)[k] !== undefined);
    if (given.length !== 1) throw new Error(`cells[${i}]: pass exactly one of value, percent, delta`);
    const r = await resolveCell({ ...base, members: { ...base.members, ...(c.members ?? {}) }, period: c.period ?? base.period });
    const before = cellValues(await ina(r.model, cellQuery(r)))[0] ?? 0;
    const target = c.value ?? (c.percent !== undefined ? before * (1 + c.percent / 100) : before + (c.delta ?? 0));
    rows.push({ r, before, target: roundTo(target, decimals ?? 6) });
  }
  const list = rows.map(({ r, before, target }) => {
    const d = describe(r) as Json;
    return { members: d.members, months: d.months, before: roundTo(before, 6), target, change: roundTo(target - before, 6) };
  });
  const totals = { before: roundTo(rows.reduce((s, x) => s + x.before, 0), 6), target: roundTo(rows.reduce((s, x) => s + x.target, 0), 6) };
  const r0 = rows[0].r;
  const head = { model: r0.model.name, version: r0.version.description || r0.version.id, measure: r0.measure, cells: list.length, ...totals };
  if (dryRun) return { ...head, dryRun: true, list, ...(await lockWarning(r0)) };
  const todo = rows.filter((x) => Math.abs(x.target - x.before) >= 1e-7);
  const w = todo.length ? await writeUnits(r0, todo.map((x) => ({ filters: x.r.filters, months: x.r.months, target: x.target }))) : { startedEditMode: false };
  return { ...head, dryRun: false, written: todo.length, list, startedEditMode: w.startedEditMode, ...(w.undo ? { undo: w.undo } : {}) };
}

export interface Distribution {
  /** dimensions the value is split across explicitly (each part written separately); time dimension = months of period */
  distributeBy?: string[];
  /** proportional (to current values of the version, default), even, reference (shares of referenceVersion) */
  mode?: "proportional" | "even" | "reference";
  referenceVersion?: string;
  /** time range of the reference, e.g. "2026" when planning 2027 by last year's actuals; months are matched by position */
  referencePeriod?: string;
  /** round to this many decimals — values (value/percent) or changes (delta), down to the leaf cells; parts and total stay exact */
  decimals?: number;
}

const roundTo = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

const MAX_PARTS = 400;

function monthsBetween(a: string, b: string): string[] {
  const out: string[] = [];
  let y = Number(a.slice(0, 4));
  let mo = Number(a.slice(4));
  while (`${y}${String(mo).padStart(2, "0")}` <= b && out.length < 600) {
    out.push(`${y}${String(mo).padStart(2, "0")}`);
    if (++mo > 12) (mo = 1), y++;
  }
  return out;
}

function shiftMonth(m: string, by: number): string {
  const n = Number(m.slice(0, 4)) * 12 + Number(m.slice(4)) - 1 + by;
  return `${Math.floor(n / 12)}${String((n % 12) + 1).padStart(2, "0")}`;
}

export const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(4)) - 1;

/** Values of the cell's measure per combination of `dims` (booked only; missing = 0). Time dimension keyed by YYYYMM. */
async function readSplit(r: Resolved, dims: string[], versionId: string, months: [string, string] | undefined): Promise<Map<string, number>> {
  const t = tpl();
  const sel = cellSelection({ ...r, version: { id: versionId, description: "" }, months });
  const grid = await ina(r.model, {
    Dimensions: [
      ...dims.map((d) => ({
        Attributes: [{ Name: d === r.model.timeDimension ? `${d}.CALMONTH` : `${d}.ID`, Obtainability: "UserInterface" }],
        Axis: "Rows",
        Name: d,
        ReadMode: "Booked",
        ResultStructure: [{ Result: "Members", Visibility: "Visible" }],
      })),
      { Axis: "Columns", Name: "CustomDimension1", Members: [{ MemberName: r.measure, Visibility: "Visible" }] },
    ],
    DynamicFilter: { Selection: { Operator: { Code: "And", SubSelections: sel } } },
    Hints: t.Hints,
    ResultSetFeatureRequest: { ...t.ResultSetFeatureRequest, SubSetDescription: { ColumnFrom: 0, ColumnTo: 1, RowFrom: 0, RowTo: 50_000 } },
  });
  const rows = grid.Axes?.find((a: Json) => a.Type === "Rows" || a.Name === "ROWS");
  const vals = cellValues(grid);
  const out = new Map<string, number>();
  for (let i = 0; i < Number(rows?.TupleCount ?? 0); i++) {
    const key = dims.map((_, k) => rows.Dimensions[k].Attributes[0].Values[rows.Tuples[k].MemberIndexes.Values[i]]).join("|");
    out.set(key, (out.get(key) ?? 0) + (Number(vals[i]) || 0));
  }
  return out;
}

/** Totals per measure and year of a version (one query per measure, booked months only). */
export async function totalsByYear(model: string, versionId: string): Promise<Record<string, Record<string, number>>> {
  const m = await planningModel(model);
  const out: Record<string, Record<string, number>> = {};
  for (const ms of m.measures) {
    const r: Resolved = { model: m, version: { id: versionId, description: "" }, measure: ms.name, filters: [] };
    const split = await readSplit(r, [m.timeDimension], versionId, undefined);
    const years: Record<string, number> = {};
    for (const [month, v] of split) {
      const y = String(month).slice(0, 4);
      years[y] = Math.round(((years[y] ?? 0) + v) * 1e6) / 1e6;
    }
    out[ms.name] = years;
  }
  return out;
}

/**
 * Round a list to `d` decimals so that it adds up exactly to `sum` (largest remainder: the parts with the largest
 * cut-off fraction get +1 unit each — the rest is spread, never dumped on one cell; T09 task 2).
 */
export function roundExact(list: number[], sum: number, d: number): number[] {
  const scale = 10 ** d;
  const scaled = list.map((x) => x * scale);
  const floors = scaled.map((x) => Math.floor(x + 1e-9));
  let rest = Math.round(sum * scale) - floors.reduce((a, b) => a + b, 0);
  const order = scaled.map((x, i) => ({ i, frac: x - floors[i] })).sort((a, b) => b.frac - a.frac);
  const out = floors.slice();
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) out[order[k].i] += 1;
  for (let k = order.length - 1; rest < 0 && k >= 0; k--, rest++) out[order[k].i] -= 1;
  return out.map((x) => x / scale);
}

/** Leaf members of a dimension inside the cell (filter, or all leaves without hierarchy nodes and "#"). */
async function memberList(r: Resolved, d: string): Promise<string[]> {
  const m = r.model;
  if (d === m.timeDimension) return monthsBetween(r.months![0], r.months![1]);
  const f = r.filters.find((x) => x.dimension === d);
  if (f) return f.members.map((x) => x.id);
  const all = await dimensionMembers(m, d);
  const children = await hierarchyChildren(m, d);
  return all.map((x) => x.id).filter((id) => id !== "#" && !children?.get(id)?.length);
}

const MAX_LEAVES = 600;

/**
 * Before/after state ids of the last write per model+version, so that one undo takes back a whole write. Kept in
 * ~/.sac-mcp/undo-markers.json: the server is restarted between sessions (and per call in scripted runs), and the
 * marker must survive that (T10 task 6: an in-memory marker was lost and the undo silently took back 1 cell).
 */
export interface UndoMarker {
  before: string;
  after: string;
  steps: number;
  what?: string;
  at?: string;
}
const MARKER_FILE = join(HOME_DIR, "undo-markers.json");
function readMarkers(): Record<string, UndoMarker> {
  try {
    return JSON.parse(readFileSync(MARKER_FILE, "utf8"));
  } catch {
    return {};
  }
}
function writeMarkers(all: Record<string, UndoMarker>) {
  try {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(MARKER_FILE, JSON.stringify(all, null, 1));
  } catch {
    /* not fatal: the result still carries undo.stateIdBefore */
  }
}
const markerKey = (cubeId: string, versionId: string) => `${browser.tenantId ?? ""}|${cubeId}|${versionId}`;
export function setUndoMarker(cubeId: string, versionId: string, marker: UndoMarker) {
  const all = readMarkers();
  // keep the file small: markers older than 14 days are dropped
  const cutoff = Date.now() - 14 * 86_400_000;
  for (const [k, v] of Object.entries(all)) if (!v.at || Date.parse(v.at) < cutoff) delete all[k];
  all[markerKey(cubeId, versionId)] = { ...marker, at: new Date().toISOString() };
  writeMarkers(all);
}
const getUndoMarker = (cubeId: string, versionId: string): UndoMarker | undefined => readMarkers()[markerKey(cubeId, versionId)];
function deleteUndoMarker(cubeId: string, versionId: string) {
  const all = readMarkers();
  delete all[markerKey(cubeId, versionId)];
  writeMarkers(all);
}

export async function currentStateId(m: PlanningModel, versionId: string): Promise<string | undefined> {
  try {
    return (await undoStates(m, versionId)).find((s) => s.isCurrent)?.id;
  } catch {
    return undefined;
  }
}

/** From this many cells on, a write goes through one temporary data action (one history step, ~10 s) instead of one InA entry per cell. */
const BATCH_MIN = 6;
const BATCH_LINES = 200;

/**
 * Advanced-formula steps that set each unit as a leaf cell: DATA([d/Region] = "AT", [d/Produkt] = "P_A",
 * [d/Date] = "202701") = 123.45. Only when every unit is one booked-level cell (one member per dimension, one month);
 * aggregated units need SAC's disaggregation and stay InA writes.
 */
function batchScripts(r: Resolved, units: { filters: Resolved["filters"]; months?: [string, string]; target: number }[]): string[] | undefined {
  if (units.length < BATCH_MIN || process.env.SAC_PLAN_WRITE_BATCH === "off") return undefined;
  const m = r.model;
  const dims = plainDimensions(m);
  const cells: { key: Record<string, string>; month?: string; value: number }[] = [];
  for (const u of units) {
    const key: Record<string, string> = {};
    for (const d of dims) {
      const f = u.filters.find((x) => x.dimension === d);
      if (!f || f.members.length !== 1) return undefined;
      key[d] = f.members[0].id;
    }
    if (m.timeDimension && (!u.months || u.months[0] !== u.months[1])) return undefined;
    cells.push({ key, month: u.months?.[0], value: u.target });
  }
  return cellScripts({ timeDimension: m.timeDimension, dims, measure: r.measure, cells, memberSets: dims.map((d) => ({ dimension: d, ids: [...new Set(cells.map((c) => c.key[d]))] })) });
}

/** Formula literal: quoted member, number without exponent notation. */
const fq = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
const fnum = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(9).replace(/0+$/, "").replace(/\.$/, ""));

/**
 * Advanced-formula steps that set single leaf cells: MEMBERSET head (measure, member lists, month range), optional
 * DELETE() of that scope, then DATA([d/Region] = "AT", …, [d/Date] = "202701") = 123.45 per cell; split into steps of
 * BATCH_LINES lines (one data action run = one history step).
 */
export function cellScripts(o: {
  timeDimension: string;
  dims: string[];
  measure: string;
  cells: { key: Record<string, string>; month?: string; value: number }[];
  memberSets: { dimension: string; ids: string[] }[];
  months?: [string, string];
  replace?: boolean;
}): string[] {
  const months = o.cells.map((c) => c.month!).filter(Boolean).sort();
  const range = o.months ?? (months.length ? [months[0], months[months.length - 1]] : undefined);
  const head = [
    `MEMBERSET [d/Measures] = ${fq(o.measure)}`,
    ...o.memberSets.map((f) => `MEMBERSET [d/${f.dimension}] = (${f.ids.map(fq).join(",")})`),
    ...(range ? [`MEMBERSET [d/${o.timeDimension}] = ${fq(range[0])} TO ${fq(range[1])}`] : []),
  ];
  const lines = o.cells.map(
    (c) => `DATA(${[...o.dims.map((d) => `[d/${d}] = ${fq(c.key[d])}`), ...(c.month ? [`[d/${o.timeDimension}] = ${fq(c.month)}`] : [])].join(", ")}) = ${fnum(c.value)}`,
  );
  const out: string[] = [];
  for (let i = 0; i < Math.max(lines.length, 1); i += BATCH_LINES) out.push([...head, ...(i === 0 && o.replace ? ["DELETE()"] : []), ...lines.slice(i, i + BATCH_LINES)].join("\n"));
  return out;
}

/** Plain (non-version, non-measure, non-time) dimensions of a model. */
export const plainDimensions = (m: PlanningModel) => m.dimensions.filter((x) => x.type !== "VersionDim" && x.name !== m.timeDimension && !/measure|account/i.test(x.type ?? "")).map((x) => x.name);

/** Booked leaf cells of one measure: every plain dimension + month, optionally filtered. */
export async function leafCells(
  m: PlanningModel,
  versionId: string,
  measure: string,
  months: [string, string],
  filters: { dimension: string; ids: string[] }[] = [],
): Promise<{ key: Record<string, string>; month: string; value: number }[]> {
  const dims = plainDimensions(m);
  const r: Resolved = { model: m, version: { id: versionId, description: "" }, measure, filters: filters.map((f) => ({ dimension: f.dimension, members: f.ids.map((id) => ({ id, description: "" })) })), months };
  const split = await readSplit(r, [...dims, m.timeDimension], versionId, months);
  return [...split.entries()]
    .filter(([, v]) => v !== 0)
    .map(([k, value]) => {
      const parts = k.split("|");
      return { key: Object.fromEntries(dims.map((d, i) => [d, parts[i]])), month: parts[dims.length], value };
    });
}

/** Write cells (each its own InA entry) with undo marker and edit-mode cleanup when nothing could be written. */
async function writeUnits(r: Resolved, units: { filters: Resolved["filters"]; months?: [string, string]; target: number }[]): Promise<{ startedEditMode: boolean; undo?: Json }> {
  const m = r.model;
  // a locked slice: say so instead of SAC's "no free cells … Sum of fixed cells" (T12/T14)
  const unitMonths = units.map((u) => u.months).filter(Boolean) as [string, string][];
  const span: [string, string] | undefined = unitMonths.length ? [unitMonths.map((x) => x[0]).sort()[0], unitMonths.map((x) => x[1]).sort().slice(-1)[0]] : r.months;
  if (span && r.version.id.startsWith("public.")) {
    const { blockedMonths } = await import("./datalocking.js");
    const blocked = await blockedMonths(m.cubeId, r.version.id, span).catch(() => [] as string[]);
    if (blocked.length) throw new Error(`${r.version.description || r.version.id} is locked for ${blocked.join(", ")} (data locking) — nothing written. sac_plan_lock state "open" opens it, if the user wants that.`);
  }
  const startedEditMode = await ensureEditMode(m, r.version.id);
  const before = await currentStateId(m, r.version.id);
  let batch = batchScripts(r, units);
  if (batch) {
    // data actions are not stopped by data locking — locked months go the InA way, where SAC refuses them
    const { blockedMonths } = await import("./datalocking.js");
    const months = units.map((u) => u.months?.[0]).filter(Boolean).sort() as string[];
    const range: [string, string] | undefined = months.length ? [months[0], months[months.length - 1]] : r.months;
    const blocked = range ? await blockedMonths(m.cubeId, r.version.id, range).catch(() => ["unknown"]) : [];
    if (blocked.length) batch = undefined;
  }
  if (batch) {
    const { runTempFormula } = await import("./tempaction.js");
    await runTempFormula(m.cubeId, m.name, "WRITE", batch, r.version.id);
    const after = await currentStateId(m, r.version.id);
    if (!after || after === before) {
      if (startedEditMode) await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/discard-public-edit`, { versionId: r.version.id }).catch(() => undefined);
      throw new Error(`SAC wrote none of the ${units.length} cells — locked (data locking) or not plannable?${startedEditMode ? " Edit mode closed again." : ""}`);
    }
    if (before) {
      setUndoMarker(m.cubeId, r.version.id, { before, after, steps: 1, what: `sac_plan_write ${r.measure} (${units.length} cells)` });
      return { startedEditMode, undo: { stateIdBefore: before, steps: 1, cells: units.length, hint: "sac_plan_undo (without steps) takes back this whole write" } };
    }
    return { startedEditMode };
  }
  const t = tpl();
  let written = 0;
  try {
    for (const u of units) {
      const def = cellQuery({ ...r, filters: u.filters, months: u.months });
      def.NewValues = [{ ...t.NewValueTemplate, Coordinates: [0, 0], NewValueAsString: String(u.target) }];
      def.PlanningExtensions = { ...t.PlanningExtensions, RefreshVersionStates: [r.version.id] };
      await ina(m, def);
      written++;
    }
  } catch (e) {
    // a refused first write (e.g. locked cells) would leave the public version in edit mode with nothing in it
    if (startedEditMode && written === 0) {
      await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/discard-public-edit`, { versionId: r.version.id }).catch(() => undefined);
      throw new Error(`${String((e as Error).message ?? e)} (nothing written; edit mode closed again)`);
    }
    throw e;
  }
  const after = await currentStateId(m, r.version.id);
  if (before && after && written) {
    setUndoMarker(m.cubeId, r.version.id, { before, after, steps: written, what: `sac_plan_write ${r.measure}` });
    return { startedEditMode, undo: { stateIdBefore: before, steps: written, hint: "sac_plan_undo (without steps) takes back this whole write" } };
  }
  return { startedEditMode };
}

/** Dry runs name a data lock up front (T11 task 12: the preview showed 25.000 → 25.001 for locked Actual 2026). */
async function lockWarning(r: Resolved): Promise<{ locked?: string }> {
  if (!r.months) return {};
  try {
    const { blockedMonths } = await import("./datalocking.js");
    const blocked = await blockedMonths(r.model.cubeId, r.version.id, r.months);
    return blocked.length ? { locked: `${r.version.description || r.version.id} is locked for ${blocked.join(", ")} (data locking) — SAC will refuse this write` } : {};
  } catch {
    return {};
  }
}

/**
 * Explicit distribution (T07–T09 tasks 2, 4, 5): split the change across the members of `distributeBy` evenly, by the
 * current values or by a reference version (e.g. last year's actuals) and write each part. With `decimals` the leaf
 * cells below the parts are written too (split like SAC would: proportionally to current values, or to the reference),
 * rounded so that every part and the total stay exact.
 */
async function writeDistributed(r: Resolved, change: { value?: number; percent?: number; delta?: number }, dryRun: boolean, dist: Distribution): Promise<PlanWriteResult> {
  const m = r.model;
  const mode = dist.mode ?? "proportional";
  const isTime = (d: string) => [norm(m.timeDimension ?? ""), "date", "time", "month", "monat", "zeit", "datum"].includes(norm(d));
  const dims: string[] = [];
  for (const d of dist.distributeBy ?? []) {
    const name = isTime(d) ? m.timeDimension : m.dimensions.find((x) => norm(x.name) === norm(d) || norm(x.description) === norm(d))?.name;
    if (!name) throw new Error(`distributeBy: dimension '${d}' not in ${m.name}. Available: ${m.dimensions.map((x) => x.name).join(", ")}`);
    if (!dims.includes(name)) dims.push(name);
  }
  if (!dims.length) throw new Error(`mode '${mode}' needs distributeBy (e.g. ["Region"] or ["Date"])`);
  if (dims.includes(m.timeDimension) && !r.months) throw new Error("Distributing over time needs period (e.g. 'Q3 2027')");
  if (mode === "reference" && !dist.referenceVersion) throw new Error("mode 'reference' needs referenceVersion (e.g. 'Actual')");

  // dimensions below the parts that are still open (several members, or the months of a period)
  const plain = (x: { type: string }) => x.type !== "VersionDim" && !/measure|account/i.test(x.type ?? "");
  const freeDims = m.dimensions
    .filter((x) => plain(x) && x.name !== m.timeDimension && !dims.includes(x.name) && (r.filters.find((f) => f.dimension === x.name)?.members.length ?? 2) > 1)
    .map((x) => x.name);
  if (r.months && r.months[0] !== r.months[1] && !dims.includes(m.timeDimension)) freeDims.push(m.timeDimension);
  const leafLevel = dist.decimals !== undefined && freeDims.length > 0;
  const allDims = leafLevel ? [...dims, ...freeDims] : dims;

  const current = await readSplit(r, allDims, r.version.id, r.months);
  let refVals: Map<string, number> | undefined;
  let shift = 0;
  if (mode === "reference") {
    const ref = await resolveVersion(m, dist.referenceVersion!);
    const refMonths = dist.referencePeriod ? monthRange(dist.referencePeriod) : r.months;
    shift = r.months && refMonths ? monthIndex(refMonths[0]) - monthIndex(r.months[0]) : 0;
    refVals = await readSplit(r, allDims, ref.id, refMonths);
  }

  const lists: string[][] = [];
  for (const d of allDims) lists.push(await memberList(r, d));
  // "#" (Unassigned) is left out of unfiltered dimensions, but values booked on it (e.g. a forecast without product
  // split) must keep their own share — otherwise they are silently spread over the other members
  allDims.forEach((d, i) => {
    if (d === m.timeDimension || r.filters.some((f) => f.dimension === d) || lists[i].includes("#")) return;
    const booked = [...current, ...(refVals ?? [])].some(([key, v]) => v && key.split("|")[i] === "#");
    if (booked) lists[i].push("#");
  });
  const cross = (ls: string[][]) => ls.reduce<string[][]>((acc, list) => acc.flatMap((a) => list.map((x) => [...a, x])), [[]]);
  const leafKeys = cross(lists);
  if (leafKeys.length > (leafLevel ? MAX_LEAVES : MAX_PARTS))
    throw new Error(`${leafKeys.length} cells to write — more than ${leafLevel ? MAX_LEAVES : MAX_PARTS}; split by fewer dimensions or narrow the cell${leafLevel ? " (or leave out decimals: then SAC distributes below the parts)" : ""}`);
  const partOf = (k: string[]) => k.slice(0, dims.length).join("|");
  const partKeys = cross(lists.slice(0, dims.length));
  const pIndex = new Map(partKeys.map((k, i) => [k.join("|"), i]));

  const curLeaf = leafKeys.map((k) => current.get(k.join("|")) ?? 0);
  const cur = partKeys.map(() => 0);
  leafKeys.forEach((k, i) => (cur[pIndex.get(partOf(k))!] += curLeaf[i]));
  const before = cur.reduce((a, b) => a + b, 0);

  // reference values at leaf level (months matched by position)
  const refLeaf = refVals && leafKeys.map((k) => refVals!.get(k.map((x, i) => (allDims[i] === m.timeDimension ? shiftMonth(x, shift) : x)).join("|")) ?? 0);

  // part weights
  let note: string | undefined;
  let weights: number[];
  if (mode === "even") weights = partKeys.map(() => 1);
  else if (refLeaf) {
    weights = partKeys.map(() => 0);
    leafKeys.forEach((k, i) => (weights[pIndex.get(partOf(k))!] += refLeaf![i]));
  } else weights = cur.slice();
  if (!(Math.abs(weights.reduce((a, b) => a + b, 0)) > 1e-9)) {
    note = `No ${mode === "reference" ? "reference" : "current"} values to weight by — distributed evenly`;
    weights = partKeys.map(() => 1);
  }
  const wTotal = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map((w) => w / wTotal);

  const d = dist.decimals ?? 6;
  // raw part amounts: target values (value/percent) or changes (delta)
  const isDelta = change.delta !== undefined;
  const total = isDelta ? change.delta! : change.percent !== undefined ? before * (1 + change.percent / 100) : change.value!;
  const partRaw = isDelta ? shares.map((s) => change.delta! * s) : change.percent !== undefined ? cur.map((c) => c * (1 + change.percent! / 100)) : shares.map((s) => change.value! * s);
  const partAmt = roundExact(partRaw, total, d);

  // leaf amounts inside each part: like SAC — proportional to current values (reference values in reference mode), else even
  let leafAmt: number[] = [];
  if (leafLevel) {
    const basis = refLeaf ?? curLeaf;
    leafAmt = new Array(leafKeys.length).fill(0);
    partKeys.forEach((_, p) => {
      const idx = leafKeys.map((k, i) => (pIndex.get(partOf(k)) === p ? i : -1)).filter((i) => i >= 0);
      let w = idx.map((i) => (change.percent !== undefined ? curLeaf[i] : basis[i]));
      if (!(Math.abs(w.reduce((a, b) => a + b, 0)) > 1e-9)) w = idx.map((i) => curLeaf[i]);
      if (!(Math.abs(w.reduce((a, b) => a + b, 0)) > 1e-9)) w = idx.map(() => 1);
      const ws = w.reduce((a, b) => a + b, 0);
      const raw = idx.map((_, j) => (partAmt[p] * w[j]) / ws);
      roundExact(raw, partAmt[p], d).forEach((x, j) => (leafAmt[idx[j]] = x));
    });
  }

  const partTarget = partAmt.map((a, i) => roundTo(isDelta ? cur[i] + a : a, 6));
  const parts = partKeys.map((k, i) => ({
    member: Object.fromEntries(dims.map((dn, j) => [dn, k[j]])),
    before: roundTo(cur[i], 6),
    target: partTarget[i],
    change: roundTo(partTarget[i] - cur[i], 6),
    share: roundTo(shares[i], 6),
  }));
  const target = roundTo(isDelta ? before + total : roundTo(total, d), 6);
  const distribution = {
    distributeBy: dims,
    mode,
    ...(mode === "reference" ? { referenceVersion: dist.referenceVersion, ...(dist.referencePeriod ? { referencePeriod: dist.referencePeriod } : {}) } : {}),
    ...(dist.decimals !== undefined ? { decimals: dist.decimals } : {}),
    ...(leafLevel ? { leafCells: leafKeys.length, roundedBelow: freeDims } : freeDims.length ? { below: `Within each part SAC distributes proportionally over ${freeDims.join(", ")} (not rounded); pass decimals to write and round those cells too.` } : {}),
    ...(note ? { note } : {}),
  };
  if (dryRun) return { cell: describe(r), before: roundTo(before, 6), target, startedEditMode: false, dryRun: true, parts, distribution, ...(await lockWarning(r)) };

  const unitOf = (k: string[], value: number) => ({
    filters: [
      ...r.filters.filter((f) => !allDims.includes(f.dimension)),
      ...allDims.filter((dn) => dn !== m.timeDimension).map((dn) => ({ dimension: dn, members: [{ id: k[allDims.indexOf(dn)], description: "" }] })),
    ],
    months: allDims.includes(m.timeDimension) ? ([k[allDims.indexOf(m.timeDimension)], k[allDims.indexOf(m.timeDimension)]] as [string, string]) : r.months,
    target: value,
  });
  const units = leafLevel
    ? leafKeys.map((k, i) => ({ k, value: roundTo(isDelta ? curLeaf[i] + leafAmt[i] : leafAmt[i], 6), cur: curLeaf[i] }))
    : partKeys.map((k, i) => ({ k, value: partTarget[i], cur: cur[i] }));
  const todo = units.filter((u) => Math.abs(u.value - u.cur) >= 10 ** -(d + 1)).map((u) => unitOf(u.k, u.value));
  const w = await writeUnits(r, todo);
  const after = cellValues(await ina(m, cellQuery(r)))[0] ?? 0;
  return { cell: describe(r), before: roundTo(before, 6), target, after: roundTo(after, 6), startedEditMode: w.startedEditMode, dryRun: false, parts, distribution, ...(w.undo ? { undo: w.undo } : {}) };
}

/** Publish the edit copy of a public version (recorded: Publish Data → version-actions/save-public-edit). */
export async function publishVersion(model: string, version: string): Promise<Json> {
  const m = await planningModel(model);
  const v = await resolveVersion(m, version);
  const res = await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/save-public-edit`, {
    versionId: v.id,
    filterOutReadOnlyFacts: false,
    conflictResolution: "PRIVATE_WINS",
    runInJob: "AUTO",
  });
  if (res.status >= 400) throw new Error(`Publish failed (${res.status}): ${JSON.stringify(res.body).slice(0, 600)}`);
  return { model: m.name, version: v.description || v.id, published: true, inEditMode: (res.body as Json)?.isInPublicEditMode ?? false };
}

/** Discard unpublished changes of a public version (recorded: Revert Data → version-actions/discard-public-edit). */
export async function revertVersion(model: string, version: string): Promise<Json> {
  const m = await planningModel(model);
  const v = await resolveVersion(m, version);
  const res = await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/discard-public-edit`, { versionId: v.id });
  if (res.status >= 400) throw new Error(`Revert failed (${res.status}): ${JSON.stringify(res.body).slice(0, 600)}`);
  return { model: m.name, version: v.description || v.id, reverted: true };
}

async function resolveVersion(m: PlanningModel, version: string): Promise<{ id: string; description: string }> {
  const versionDim = m.dimensions.find((d) => d.type === "VersionDim")?.name ?? "Version";
  const versions = await dimensionMembers(m, versionDim);
  const v = versions.find((x) => norm(x.id) === norm(version) || norm(x.description) === norm(version) || norm(x.id) === `public.${norm(version)}`);
  if (!v) throw new Error(`Version '${version}' not found. Available: ${versions.map((x) => x.description || x.id).join(", ")}`);
  return v;
}

// ── Versions: list, private copies, undo/redo (recorded 2026-11-11, Version Management / History) ──

const versionPath = (cubeId: string, id: string) => `${versionsPath(cubeId)}/versions/${encodeURIComponent(encodeURIComponent(id))}`;

async function listVersionsRaw(m: PlanningModel): Promise<Json[]> {
  const res = await browser.request("GET", `${versionsPath(m.cubeId)}/versions?inputScheduleVersions=true`);
  if (res.status >= 400) throw new Error(`Version list failed (${res.status}): ${JSON.stringify(res.body).slice(0, 400)}`);
  return (res.body as Json)?.versions ?? [];
}

const versionInfo = (v: Json) => ({
  id: v.id,
  name: v.description,
  type: v.isPublic ? "public" : "private",
  category: v.category,
  ...(v.owner ? { owner: v.owner } : {}),
  ...(v.sourceVersionId ? { copiedFrom: v.sourceVersionId } : {}),
  ...(v.isPublic ? { unpublishedChanges: Boolean(v.isInPublicEditMode) } : {}),
  ...(v.isShared ? { shared: true } : {}),
  ...(v.creationTime ? { created: v.creationTime } : {}),
});

/** All versions the user sees: public ones and the user's private ones (plus private versions shared with them). */
export async function listVersions(model: string): Promise<Json> {
  const m = await planningModel(model);
  return { model: m.name, versions: (await listVersionsRaw(m)).map(versionInfo) };
}

export async function findVersion(m: PlanningModel, version: string): Promise<Json> {
  const all = await listVersionsRaw(m);
  const v =
    all.find((x) => x.id === version) ??
    all.find((x) => norm(x.description ?? "") === norm(version)) ??
    all.find((x) => norm(x.id) === `public.${norm(version)}`);
  if (!v) throw new Error(`Version '${version}' not found in ${m.name}. Available: ${all.map((x) => `${x.description} (${x.isPublic ? "public" : "private"})`).join(", ")}`);
  return v;
}

/** Copy a version into a new private version (what "Copy Data to Private Version → Copy all data" does). */
export async function createPrivateVersion(model: string, source: string, name: string, category?: string, opts: { enforceLimit?: boolean } = {}): Promise<Json> {
  const m = await planningModel(model);
  const src = await findVersion(m, source);
  const all = await listVersionsRaw(m);
  if (all.some((x) => !x.isPublic && norm(x.description ?? "") === norm(name))) throw new Error(`A private version '${name}' already exists in ${m.name}`);
  const copy = (enforceLimit: boolean) =>
    browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/copy-to-private`, {
      sourceVersionId: src.id,
      description: name,
      enforceLimit,
      addDefaultPlanningArea: false,
      category: category ?? src.category ?? "Planning",
    });
  let res = await copy(opts.enforceLimit ?? true);
  // a public version with unpublished changes cannot be copied with the populate limit (PLAN_PRIV_PTPV, T13)
  if (res.status >= 400 && JSON.stringify(res.body).includes("PLAN_PRIV_PTPV")) res = await copy(false);
  if (res.status >= 400) throw new Error(`Creating the private version failed (${res.status}): ${JSON.stringify(res.body).slice(0, 600)}`);
  return { model: m.name, created: versionInfo(res.body as Json) };
}

/**
 * New public version as a copy of another version (what Version Management → private copy → "Publish As" does,
 * recorded 2026-11-30): copy-to-private, then version-actions/publish-to-new with the new name and category. The
 * temporary private copy is removed afterwards if SAC keeps it.
 */
export async function createPublicVersion(model: string, source: string, name: string, category?: string): Promise<Json> {
  const m = await planningModel(model);
  const all = await listVersionsRaw(m);
  if (all.some((x) => x.isPublic && (norm(x.description ?? "") === norm(name) || norm(x.id) === `public.${norm(name)}`)))
    throw new Error(`A public version '${name}' already exists in ${m.name}`);
  const src = await findVersion(m, source);
  const tmpName = `${name}_TMP_${Date.now().toString(36)}`;
  const priv = (await createPrivateVersion(model, source, tmpName, category ?? src.category)).created;
  const res = await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/publish-to-new`, {
    sourceVersionId: priv.id,
    description: name,
    filterOutReadOnlyFacts: false,
    category: category ?? src.category ?? "Planning",
    runInJob: "AUTO",
  });
  if (res.status >= 400) {
    await browser.request("DELETE", versionPath(m.cubeId, priv.id)).catch(() => undefined);
    throw new Error(`Publish As failed (${res.status}): ${JSON.stringify(res.body).slice(0, 600)}`);
  }
  const after = await listVersionsRaw(m);
  const created = after.find((x) => x.isPublic && (norm(x.description ?? "") === norm(name) || norm(x.id) === `public.${norm(name)}`));
  if (!created) throw new Error(`SAC answered ${res.status} but no public version '${name}' exists`);
  // the private copy is consumed by publish-to-new; if it is still there, remove it
  if (after.some((x) => x.id === priv.id)) await browser.request("DELETE", versionPath(m.cubeId, priv.id)).catch(() => undefined);
  return { model: m.name, created: versionInfo(created), copiedFrom: src.description ?? src.id };
}

/** Delete a private version (public versions are not deleted here). */
export async function deletePrivateVersion(model: string, version: string, opts: { allowPublic?: boolean } = {}): Promise<Json> {
  const m = await planningModel(model);
  const v = await findVersion(m, version);
  if (v.isPublic && !opts.allowPublic) throw new Error(`'${v.description}' is a public version (visible to everyone) — pass public: true after the user confirmed deleting it`);
  if (v.isPublic && v.id === "public.Actual") throw new Error("The public Actual version is not deleted by this tool");
  // a public version with unpublished changes can't be deleted (PLAN_OC_D "must not be a public edit"): discard them first
  if (v.isPublic && v.isInPublicEditMode) {
    const r = await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/discard-public-edit`, { versionId: v.id });
    if (r.status >= 400) throw new Error(`Discarding the unpublished changes of '${v.description}' failed (${r.status}): ${JSON.stringify(r.body).slice(0, 400)}`);
  }
  const res = await browser.request("DELETE", versionPath(m.cubeId, v.id));
  if (res.status >= 400) throw new Error(`Delete failed (${res.status}): ${JSON.stringify(res.body).slice(0, 400)}`);
  const left = await listVersionsRaw(m);
  if (left.some((x) => x.id === v.id)) throw new Error(`SAC answered ${res.status} but '${v.description}' still exists`);
  return { model: m.name, deleted: v.description, id: v.id, public: !!v.isPublic };
}

async function undoStates(m: PlanningModel, id: string): Promise<Json[]> {
  const res = await browser.request("GET", `${versionPath(m.cubeId, id)}/undo-states?inputScheduleVersions=true&include=user-display-names`);
  if (res.status >= 400) throw new Error(`History failed (${res.status}): ${JSON.stringify(res.body).slice(0, 400)}`);
  return (res.body as Json)?.undoStates ?? [];
}

const stateInfo = (s: Json) => ({
  stateId: s.id,
  step: s.description,
  user: s.userDisplayName ?? s.user,
  time: s.startTime,
  rows: s.rowCount?.reported?.inserted,
  ...(s.isCurrent ? { current: true } : {}),
});

/** Processing steps of a private version or of the unpublished edit copy of a public one (Version History). */
export async function versionHistory(model: string, version: string): Promise<Json> {
  const m = await planningModel(model);
  const v = await findVersion(m, version);
  if (v.isPublic && !v.isInPublicEditMode) return { model: m.name, version: v.description, steps: [], note: "No unpublished changes — nothing to undo." };
  return { model: m.name, version: v.description, steps: (await undoStates(m, v.id)).map(stateInfo) };
}

/**
 * Undo / redo processing steps (what Undo, Redo and "Select to Undo" in Version History do): jump to an earlier or
 * later state of the version. Steps after the target stay available for redo until the next change.
 */
export async function undoVersion(model: string, version: string, opts: { steps?: number; redo?: boolean; stateId?: string }): Promise<Json> {
  const m = await planningModel(model);
  const v = await findVersion(m, version);
  if (v.isPublic && !v.isInPublicEditMode) throw new Error(`'${v.description}' has no unpublished changes — nothing to undo`);
  const states = await undoStates(m, v.id);
  const cur = states.findIndex((s) => s.isCurrent);
  let target: Json;
  const last = getUndoMarker(m.cubeId, v.id);
  const plain = !opts.stateId && !opts.steps && !opts.redo;
  let wholeWrite = false;
  let warning: string | undefined;
  if (plain && last && String(states[cur]?.id) === String(last.after)) {
    target = states.find((s) => String(s.id) === String(last.before));
    wholeWrite = Boolean(target);
  }
  if (plain && !wholeWrite && cur > 1) {
    // no marker for the current state: changed in SAC, by a data action/copy of someone else, or the marker is gone
    const prev = states[cur - 1];
    if (prev && states[cur].description === prev.description && states[cur].user === prev.user)
      warning = `The last write is not known to this server (made in SAC or another tool?) — took back 1 history step only. The steps before look like the same kind of change ('${prev.description}'); to take back more, call again with stateId (see recent).`;
  }
  if (target) {
    // the whole last sac_plan_write (it may consist of many history steps)
  } else if (opts.stateId) {
    target = states.find((s) => String(s.id) === String(opts.stateId));
    if (!target) throw new Error(`State '${opts.stateId}' not in the history. Available: ${states.map((s) => s.id).join(", ")}`);
  } else {
    const n = Math.max(1, opts.steps ?? 1);
    const idx = cur + (opts.redo ? n : -n);
    if (idx < 0) throw new Error(`Only ${cur} step(s) can be undone${v.isPublic ? " — to drop all unpublished changes use sac_plan_revert" : ""}`);
    if (idx >= states.length) throw new Error(`Only ${states.length - 1 - cur} step(s) can be redone`);
    target = states[idx];
  }
  if (!target.navigatable && target.navigatable !== undefined) throw new Error(`State ${target.id} (${target.description}) cannot be restored`);
  const res = await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/go-to-undo-state?inputScheduleVersions=true`, { versionId: v.id, stateId: String(target.id) });
  if (res.status >= 400) throw new Error(`Undo failed (${res.status}): ${JSON.stringify(res.body).slice(0, 400)}`);
  if (wholeWrite) deleteUndoMarker(m.cubeId, v.id);
  // back at "Edit Mode" of a public version = no changes left → leave edit mode (T09 task 12)
  const first = states[0];
  if (v.isPublic && String(target.id) === String(first?.id) && /edit/i.test(`${first?.action ?? ""} ${first?.description ?? ""}`)) {
    await browser.request("POST", `${versionsPath(m.cubeId)}/version-actions/discard-public-edit`, { versionId: v.id });
    return { model: m.name, version: v.description, now: "published state", note: "All unpublished changes taken back — edit mode closed." };
  }
  // short answer: the current state and its neighbours (the full list is sac_plan_history)
  const after = await undoStates(m, v.id);
  const at = after.findIndex((s) => s.isCurrent);
  return {
    model: m.name,
    version: v.description,
    ...(wholeWrite ? { undid: `last write${last?.what ? ` (${last.what})` : ""}: ${last!.steps} step(s)` } : {}),
    ...(warning ? { warning } : {}),
    now: stateInfo({ ...target, isCurrent: true }),
    recent: after.slice(Math.max(0, at - 4), at + 3).map(stateInfo),
    historySteps: after.length,
    ...(at < after.length - 1 ? { redo: `${after.length - 1 - at} step(s) can be redone (redo: true)` } : {}),
  };
}

/** Metadata of the model behind a story dataset: Datasphere via the live tunnel, SAC models via their own DataSource. */
export async function storyModelMetadata(ref: ModelRef): Promise<ModelMetadata> {
  if (!ref.sac) return fetchModelMetadata(ref.connection, ref.space, ref.model);
  const m = await sacModel(ref.cubeId);
  return fetchSacModelMetadata(m.endpoint, m.dataSource, m.name);
}

/**
 * What publishing a version would change: the leaf cells of its edit copy (InA, booked) against the published data
 * (data export service FactData), cell by cell. SAC itself has no such list (T07 task 3). Returns totals per measure,
 * per member of `by` (default: first non-time dimension), the number of changed cells and the largest changes.
 */
export async function previewVersion(model: string, version: string, opts: { period?: string; by?: string; top?: number } = {}): Promise<Json> {
  const m = await planningModel(model);
  const v = await resolveVersion(m, version);
  const months = opts.period ? monthRange(opts.period) : undefined;
  const measures = m.measures.filter((x) => !x.calculated).map((x) => x.name);
  const dims = m.dimensions.filter((d) => d.type !== "VersionDim" && !/measure|account/i.test(d.type ?? ""));
  const list = await browser.request("GET", `${versionsPath(m.cubeId)}/versions?inputScheduleVersions=true`);
  const vInfo = ((list.body as Json)?.versions ?? []).find((x: Json) => x.id === v.id);
  const base = { model: m.name, version: v.description || v.id, ...(months ? { months: `${months[0]}–${months[1]}` } : {}) };
  if (v.id.startsWith("public.") && !vInfo?.isInPublicEditMode) return { ...base, inEditMode: false, changedCells: 0, note: "No unpublished changes (version is not in edit mode)." };

  // edit state
  const MAX = 50_000;
  const sel: Json[] = [
    { SetOperand: { Elements: [{ Comparison: "=", Low: v.id }], FieldName: "Version.ID" } },
    ...(months ? [{ SetOperand: { Elements: [{ Comparison: "BETWEEN", Low: months[0], High: months[1] }], FieldName: `${m.timeDimension}.CALMONTH` } }] : []),
  ];
  const t = tpl();
  const grid = await ina(m, {
    Dimensions: [
      ...dims.map((d) => ({
        Attributes: [{ Name: d.name === m.timeDimension ? `${d.name}.CALMONTH` : `${d.name}.ID`, Obtainability: "UserInterface" }],
        Axis: "Rows",
        Name: d.name,
        ReadMode: "Booked",
        ResultStructure: [{ Result: "Members", Visibility: "Visible" }],
      })),
      { Axis: "Columns", Name: "CustomDimension1", Members: measures.map((x) => ({ MemberName: x, Visibility: "Visible" })) },
    ],
    DynamicFilter: { Selection: { Operator: { Code: "And", SubSelections: sel } } },
    Hints: t.Hints,
    ResultSetFeatureRequest: { ...t.ResultSetFeatureRequest, SubSetDescription: { ColumnFrom: 0, ColumnTo: measures.length, RowFrom: 0, RowTo: MAX } },
  });
  const rows = grid.Axes?.find((a: Json) => a.Type === "Rows" || a.Name === "ROWS");
  const cols = grid.Axes?.find((a: Json) => a.Type === "Columns" || a.Name === "COLUMNS");
  const rowCount = Number(rows?.TupleCount ?? 0);
  if (rowCount > MAX) throw new Error(`More than ${MAX} cells — narrow the preview with period`);
  const colIds: string[] = cols?.Tuples?.[0]?.TupleElementIds?.Values ?? measures;
  const vals: Json[] = grid.Cells?.Values?.Values ?? grid.Cells?.Values ?? [];
  const edit = new Map<string, number[]>();
  for (let r = 0; r < rowCount; r++) {
    const key = dims
      .map((d, k) => {
        const dim = rows.Dimensions[k];
        const idx = rows.Tuples[k].MemberIndexes.Values[r];
        return dim.Attributes[0].Values[idx];
      })
      .join("|");
    edit.set(key, measures.map((mz) => Number(vals[r * colIds.length + colIds.indexOf(mz)] ?? 0) || 0));
  }

  // published state
  const pub = new Map<string, number[]>();
  const filter = [`Version eq '${v.id}'`, ...(months ? [`${m.timeDimension} ge '${months[0]}'`, `${m.timeDimension} le '${months[1]}'`] : [])].join(" and ");
  for (let skip = 0; ; skip += 10_000) {
    const res = (await sacGet(getConfig(), `/api/v1/dataexport/providers/sac/${m.cubeId}/FactData?$filter=${encodeURIComponent(filter)}&$top=10000&$skip=${skip}`)) as Json;
    const page: Json[] = res?.value ?? [];
    for (const rec of page) {
      const key = dims.map((d) => String(rec[d.name] ?? "")).join("|");
      const prev = pub.get(key) ?? measures.map(() => 0);
      pub.set(key, prev.map((x, i) => x + (Number(rec[measures[i]]) || 0)));
    }
    if (page.length < 10_000) break;
  }

  // diff
  const byDim = opts.by ? dims.findIndex((d) => norm(d.name) === norm(opts.by!) || norm(d.description) === norm(opts.by!)) : dims.findIndex((d) => d.name !== m.timeDimension);
  if (opts.by && byDim < 0) throw new Error(`Dimension '${opts.by}' not in ${m.name}. Available: ${dims.map((d) => d.name).join(", ")}`);
  const totals = measures.map(() => ({ published: 0, new: 0 }));
  const groups = new Map<string, { published: number; new: number }[]>();
  const changes: { cell: Record<string, string>; measure: string; published: number; new: number; diff: number }[] = [];
  let changedCells = 0;
  for (const key of new Set([...edit.keys(), ...pub.keys()])) {
    const a = pub.get(key) ?? measures.map(() => 0);
    const b = edit.get(key) ?? measures.map(() => 0);
    const parts = key.split("|");
    const g = byDim >= 0 ? parts[byDim] : "all";
    const gt = groups.get(g) ?? measures.map(() => ({ published: 0, new: 0 }));
    measures.forEach((mz, i) => {
      totals[i].published += a[i];
      totals[i].new += b[i];
      gt[i].published += a[i];
      gt[i].new += b[i];
      if (Math.abs(a[i] - b[i]) > 1e-6) {
        changedCells++;
        changes.push({ cell: Object.fromEntries(dims.map((d, k) => [d.name, parts[k]])), measure: mz, published: a[i], new: b[i], diff: b[i] - a[i] });
      }
    });
    groups.set(g, gt);
  }
  // hierarchy nodes of the split dimension (e.g. DE = DE_NORD + DE_SUED; open since T08): sum of their leaves
  if (byDim >= 0 && dims[byDim].name !== m.timeDimension) {
    const children = await hierarchyChildren(m, dims[byDim].name).catch(() => undefined);
    const nodeText = new Map((await dimensionMembers(m, dims[byDim].name).catch(() => [])).map((x) => [x.id, x.description]));
    for (const parent of children?.keys() ?? []) {
      if (parent === "#" || groups.has(parent)) continue;
      const leaves = leavesOf(parent, children!).filter((l) => groups.has(l));
      if (!leaves.length) continue;
      groups.set(
        `${nodeText.get(parent) || parent} (Summe)`,
        measures.map((_, i) => ({ published: leaves.reduce((s, l) => s + groups.get(l)![i].published, 0), new: leaves.reduce((s, l) => s + groups.get(l)![i].new, 0) })),
      );
    }
  }
  // members by name, in hierarchy order: the leaves of each node, then the node's sum (T14: ids, alphabetically mixed)
  let orderedGroups: [string, { published: number; new: number }[]][] = [...groups.entries()].sort();
  if (byDim >= 0 && dims[byDim].name !== m.timeDimension) {
    const texts = new Map((await dimensionMembers(m, dims[byDim].name).catch(() => [])).map((x) => [x.id, x.description || x.id]));
    const children = await hierarchyChildren(m, dims[byDim].name).catch(() => undefined);
    const nodes = [...groups.keys()].filter((g) => g.endsWith(" (Summe)"));
    const done = new Set<string>();
    const out: [string, { published: number; new: number }[]][] = [];
    for (const parent of [...(children?.keys() ?? [])].filter((p) => p !== "#")) {
      const label = `${texts.get(parent) || parent} (Summe)`;
      if (!groups.has(label)) continue;
      for (const leaf of leavesOf(parent, children!)) if (groups.has(leaf) && !done.has(leaf)) (out.push([texts.get(leaf) || leaf, groups.get(leaf)!]), done.add(leaf));
      out.push([label, groups.get(label)!]);
      done.add(label);
    }
    for (const [g, v] of [...groups.entries()].sort()) if (!done.has(g) && !nodes.includes(g)) out.push([texts.get(g) || g, v]);
    orderedGroups = out;
  }
  const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
  const fmt = (list: { published: number; new: number }[], onlyChanged = false) =>
    Object.fromEntries(
      measures
        .map((mz, i) => [mz, { published: r6(list[i].published), new: r6(list[i].new), diff: r6(list[i].new - list[i].published) }] as const)
        .filter(([, x]) => !onlyChanged || x.diff !== 0),
    );
  changes.sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff));
  return {
    ...base,
    inEditMode: true,
    changedCells,
    totals: fmt(totals),
    ...(byDim >= 0 ? { [`by${dims[byDim].name}`]: Object.fromEntries(orderedGroups.filter(([, gt]) => gt.some((x) => Math.abs(x.new - x.published) > 1e-6)).map(([g, gt]) => [g, fmt(gt, true)])) } : {}),
    largestChanges: changes.slice(0, opts.top ?? 10).map((c) => ({ ...c, published: r6(c.published), new: r6(c.new), diff: r6(c.diff) })),
  };
}

/**
 * Compare versions (public and private scenarios) of one measure for a period, split by one dimension — "compare
 * best and worst case with the forecast per store". One query per version; hierarchy nodes get the sum of their leaves.
 */
export async function compareVersions(opts: { model: string; measure: string; versions: string[]; period?: string; by?: string }): Promise<Json> {
  const m = await planningModel(opts.model);
  const measure = m.measures.find((x) => norm(x.name) === norm(opts.measure) || norm(x.description) === norm(opts.measure));
  if (!measure) throw new Error(`Measure '${opts.measure}' not in ${m.name}. Available: ${m.measures.map((x) => x.name).join(", ")}`);
  if (opts.versions.length < 2) throw new Error("Name at least two versions, the first is the base");
  const versions = [];
  for (const v of opts.versions) versions.push(await findVersion(m, v));
  const months = opts.period ? monthRange(opts.period) : undefined;
  const by = opts.by ? m.dimensions.find((d) => norm(d.name) === norm(opts.by!) || norm(d.description) === norm(opts.by!)) : undefined;
  if (opts.by && !by) throw new Error(`Dimension '${opts.by}' not in ${m.name}. Available: ${m.dimensions.map((d) => d.name).join(", ")}`);
  const dims = by ? [by.name] : [];
  const values: Map<string, number>[] = [];
  for (const v of versions) {
    const r: Resolved = { model: m, version: { id: v.id, description: v.description }, measure: measure.name, filters: [], months };
    values.push(dims.length ? await readSplit(r, dims, v.id, months) : new Map([["total", cellValues(await ina(m, cellQuery(r)))[0] ?? 0]]));
  }
  const keys = [...new Set(values.flatMap((x) => [...x.keys()]))].sort();
  const texts = by ? new Map((await dimensionMembers(m, by.name)).map((x) => [x.id, x.description || x.id])) : new Map<string, string>();
  const rows: { key: string; label: string; vals: number[] }[] = keys.map((k) => ({ key: k, label: texts.get(k) ?? k, vals: values.map((x) => x.get(k) ?? 0) }));
  if (by) {
    const children = await hierarchyChildren(m, by.name).catch(() => undefined);
    for (const parent of children?.keys() ?? []) {
      if (parent === "#" || keys.includes(parent)) continue;
      const leaves = leavesOf(parent, children!).filter((l) => keys.includes(l));
      if (leaves.length) rows.push({ key: parent, label: `${texts.get(parent) ?? parent} (Summe)`, vals: values.map((x) => leaves.reduce((s, l) => s + (x.get(l) ?? 0), 0)) });
    }
    rows.push({ key: "total", label: "Gesamt", vals: values.map((x) => [...x.values()].reduce((a, b) => a + b, 0)) });
  }
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const names = versions.map((v) => v.description || v.id);
  return {
    model: m.name,
    measure: measure.description || measure.name,
    ...(months ? { period: `${months[0]}–${months[1]}` } : {}),
    base: names[0],
    rows: rows.map((row) => ({
      [by?.name ?? "row"]: row.label,
      ...Object.fromEntries(names.map((n, i) => [n, r2(row.vals[i])])),
      ...Object.fromEntries(
        names.slice(1).map((n, i) => {
          const b = row.vals[0];
          const d = row.vals[i + 1] - b;
          const de = (x: number, f = 2) => x.toLocaleString("de-DE", { minimumFractionDigits: f, maximumFractionDigits: f });
          return [`${n} vs ${names[0]}`, `${d >= 0 ? "+" : ""}${de(d)}${b ? ` (${d >= 0 ? "+" : ""}${de((d / b) * 100, 1)} %)` : ""}`];
        }),
      ),
    })),
  };
}

/** Sums of several measures for a version, months and member filters in one query (sac_plan_copy before/after). */
export async function measureSums(m: PlanningModel, versionId: string, measures: string[], months: [string, string] | undefined, filters: { dimension: string; ids: string[] }[] = []): Promise<Record<string, number>> {
  const t = tpl();
  const sel: Json[] = [
    { SetOperand: { Elements: [{ Comparison: "=", Low: versionId }], FieldName: "Version.ID" } },
    ...filters.map((f) => ({ SetOperand: { Elements: f.ids.map((id) => ({ Comparison: "=", Low: id })), FieldName: `${f.dimension}.ID` } })),
    ...(months ? [{ SetOperand: { Elements: [{ Comparison: "BETWEEN", Low: months[0], High: months[1] }], FieldName: `${m.timeDimension}.CALMONTH` } }] : []),
  ];
  const grid = await ina(m, {
    Dimensions: [{ Axis: "Columns", Name: "CustomDimension1", Members: measures.map((x) => ({ MemberName: x, Visibility: "Visible" })) }],
    DynamicFilter: { Selection: { Operator: { Code: "And", SubSelections: sel } } },
    Hints: t.Hints,
    ResultSetFeatureRequest: t.ResultSetFeatureRequest,
  });
  const cols = grid.Axes?.find((a: Json) => a.Type === "Columns" || a.Name === "COLUMNS");
  const ids: string[] = cols?.Dimensions?.[0]?.Members?.map((x: Json) => x.Name) ?? measures;
  const vals = cellValues(grid);
  const out: Record<string, number> = {};
  measures.forEach((ms) => {
    const i = ids.indexOf(ms);
    out[ms] = Math.round((Number(vals[i >= 0 ? i : measures.indexOf(ms)]) || 0) * 1e6) / 1e6;
  });
  return out;
}
