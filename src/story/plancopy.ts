/**
 * Copy plan data between versions and periods with a factor in one server-side step — "Plan 2027 = Ist 2026 + 5 %",
 * "Forecast H1 = Ist, H2 = Plan". T07–T10 did this either with hundreds of single-cell writes (~3 min, one history
 * step per cell) or with a hand-written advanced formula (PREVIOUS(12)).
 *
 * How: a temporary data action with one advanced-formula step
 *
 *   MEMBERSET [d/Date] = "202701" TO "202712"
 *   MEMBERSET [d/Measures] = ("Umsatz","Menge")
 *   MEMBERSET [d/Region] = ("AT","CH")                 (optional filter)
 *   DELETE()                                             (replace: clear the target range first)
 *   DATA() = ROUND(RESULTLOOKUP([d/Version] = "public.Actual", [d/Date] = PREVIOUS(12)) * 1.05, 2)
 *
 * is created next to the model, run on the target version (unpublished, like any write), and moved to Deleted Files.
 * SAC records the run as one history step, so sac_plan_undo takes it back in one call.
 */

import { runTempFormula, validateTempFormula } from "./tempaction.js";
import { blockedMonths } from "./datalocking.js";
import {
  currentStateId,
  ensureEditMode,
  findVersion,
  hierarchyChildren,
  leavesOf,
  dimensionMembers,
  monthIndex,
  monthRange,
  planningModel,
  setUndoMarker,
  measureSums,
  cellScripts,
  leafCells,
  plainDimensions,
  roundExact,
  type PlanningModel,
} from "./planwrite.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export interface CopySpec {
  model: string;
  from: { version: string; period: string };
  to: { version: string; period: string };
  /** multiply the source values, e.g. 1.05 for +5 % (default 1) */
  factor?: number;
  /** measures to copy (default: all plannable measures) */
  measures?: string[];
  /** only these members (dimension → member ids; hierarchy nodes become their leaves) */
  members?: Record<string, string | string[]>;
  /** several member groups with their own factor in one run, e.g. [{members: {Store: "LEFT_BANK"}, factor: 1.25},
   *  {members: {Store: "RIGHT_BANK"}, factor: 1.1}] — instead of members/factor */
  groups?: { members: Record<string, string | string[]>; factor: number; label?: string }[];
  /** round the target cells to this many decimals (one number, or per measure, e.g. {Menge: 0}); totals stay exact (largest remainder) */
  decimals?: number | Record<string, number>;
  /** clear the target range first (default true): cells without a source value become empty instead of keeping old values */
  replace?: boolean;
  dryRun?: boolean;
}

const norm = (s: string) => s.trim().toLowerCase();
const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

async function resolveMembers(m: PlanningModel, members: CopySpec["members"]): Promise<{ dimension: string; ids: string[] }[]> {
  const out: { dimension: string; ids: string[] }[] = [];
  for (const [dimIn, wanted] of Object.entries(members ?? {})) {
    const dim = m.dimensions.find((d) => norm(d.name) === norm(dimIn) || norm(d.description) === norm(dimIn));
    if (!dim) throw new Error(`Dimension '${dimIn}' not in ${m.name}. Available: ${m.dimensions.map((d) => d.name).join(", ")}`);
    if (dim.name === m.timeDimension || dim.type === "VersionDim") throw new Error(`Use from/to for ${dim.name}, not members`);
    const all = await dimensionMembers(m, dim.name);
    const children = await hierarchyChildren(m, dim.name);
    const ids: string[] = [];
    for (const w of Array.isArray(wanted) ? wanted : [wanted]) {
      const hit = all.find((x) => norm(x.id) === norm(w)) ?? all.find((x) => norm(x.description) === norm(w));
      if (!hit) throw new Error(`'${w}' is not a member of ${dim.name}. Examples: ${all.slice(0, 12).map((x) => x.id).join(", ")}`);
      for (const id of children ? leavesOf(hit.id, children) : [hit.id]) if (!ids.includes(id)) ids.push(id);
    }
    out.push({ dimension: dim.name, ids });
  }
  return out;
}

/** The advanced formula for a copy (exported for tests). */
export function copyFormula(o: {
  timeDimension: string;
  months: [string, string];
  measures: string[];
  filters: { dimension: string; ids: string[] }[];
  sourceVersion: string;
  shift: number;
  factor: number;
  decimals?: number;
  replace: boolean;
}): string {
  const lines = [
    `MEMBERSET [d/${o.timeDimension}] = ${q(o.months[0])} TO ${q(o.months[1])}`,
    `MEMBERSET [d/Measures] = (${o.measures.map(q).join(",")})`,
    ...o.filters.map((f) => `MEMBERSET [d/${f.dimension}] = (${f.ids.map(q).join(",")})`),
  ];
  if (o.replace) lines.push("DELETE()");
  const time = o.shift > 0 ? `, [d/${o.timeDimension}] = PREVIOUS(${o.shift})` : o.shift < 0 ? `, [d/${o.timeDimension}] = NEXT(${-o.shift})` : "";
  let expr = `RESULTLOOKUP([d/Version] = ${q(o.sourceVersion)}${time})`;
  if (o.factor !== 1) expr = `${expr} * ${o.factor}`;
  if (o.decimals !== undefined) expr = `ROUND(${expr}, ${o.decimals})`;
  lines.push(`DATA() = ${expr}`);
  return lines.join("\n");
}

async function totals(m: PlanningModel, version: string, period: string, measures: string[], filters: { dimension: string; ids: string[] }[]) {
  return measureSums(m, version, measures, monthRange(period), filters);
}

export async function copyPlanData(spec: CopySpec): Promise<Json> {
  const m = await planningModel(spec.model);
  if (m.analytic) throw new Error(`${m.name} is not a planning model`);
  const src = await findVersion(m, spec.from.version);
  const dst = await findVersion(m, spec.to.version);
  if (!src.isPublic) throw new Error(`Source '${src.description}' is a private version — data actions read public versions only. Copy it with sac_plan_version_create or publish it first.`);
  const fromMonths = monthRange(spec.from.period);
  const toMonths = monthRange(spec.to.period);
  const len = (r: [string, string]) => monthIndex(r[1]) - monthIndex(r[0]) + 1;
  if (len(fromMonths) !== len(toMonths)) throw new Error(`from (${spec.from.period}, ${len(fromMonths)} months) and to (${spec.to.period}, ${len(toMonths)} months) must cover the same number of months`);
  const shift = monthIndex(toMonths[0]) - monthIndex(fromMonths[0]);
  if (src.id === dst.id && shift === 0) throw new Error("Source and target are the same cells — use sac_plan_write percent to change values in place");
  if (src.id === dst.id && Math.abs(shift) < len(toMonths) && spec.replace !== false)
    throw new Error("Source and target ranges overlap in the same version — clearing the target would delete source data. Pass replace: false or copy in steps.");

  const plannable = m.measures.filter((x) => !x.calculated);
  const measures = spec.measures?.length
    ? spec.measures.map((w) => {
        const hit = m.measures.find((x) => norm(x.name) === norm(w) || norm(x.description) === norm(w));
        if (!hit) throw new Error(`Measure '${w}' not in ${m.name}. Available: ${plannable.map((x) => x.name).join(", ")}`);
        if (hit.calculated) throw new Error(`'${hit.name}' is calculated and cannot be copied into`);
        return hit.name;
      })
    : plannable.map((x) => x.name);
  const replace = spec.replace !== false;
  // measures stored with fewer decimals than SAC's 7 would be cut off by SAC (× 1.1 on cents: −0.26 € in T13) —
  // round them to their own decimals, exactly, unless decimals says otherwise
  const { measureScales } = await import("./dataaction.js");
  const anyFactor = spec.groups?.length ? spec.groups.some((g) => g.factor !== 1) : (spec.factor ?? 1) !== 1;
  const scales = anyFactor ? await measureScales(m.cubeId).catch(() => ({}) as Record<string, number>) : {};
  const decOf = (ms: string): number | undefined => {
    if (typeof spec.decimals === "number") return spec.decimals;
    const hit = Object.entries(spec.decimals ?? {}).find(([k]) => norm(k) === norm(ms) || norm(m.measures.find((x) => x.name === ms)?.description ?? "") === norm(k));
    if (hit) return hit[1];
    return (scales[ms] ?? 7) < 7 ? scales[ms] : undefined;
  };
  for (const k of typeof spec.decimals === "object" ? Object.keys(spec.decimals) : [])
    if (!measures.some((ms) => norm(ms) === norm(k) || norm(m.measures.find((x) => x.name === ms)?.description ?? "") === norm(k))) throw new Error(`decimals: '${k}' is not one of the copied measures (${measures.join(", ")})`);
  if (spec.groups?.length && (spec.members || spec.factor !== undefined)) throw new Error("Pass either groups or members/factor, not both");
  const groupSpecs = spec.groups?.length ? spec.groups : [{ members: spec.members ?? {}, factor: spec.factor ?? 1, label: undefined as string | undefined }];

  /** scripts, readable formula and exact totals of one member group */
  const build = async (filters: { dimension: string; ids: string[] }[], factor: number) => {
    const plain = measures.filter((ms) => decOf(ms) === undefined);
    const rounded = measures.filter((ms) => decOf(ms) !== undefined);
    // readable formula (what a data action would contain); rounded measures are written as exact cell values instead,
    // so that the total stays source × factor (per-cell ROUND() drifts: T11 Menge +9)
    const script = copyFormula({ timeDimension: m.timeDimension, months: toMonths, measures, filters, sourceVersion: src.id, shift, factor, decimals: typeof spec.decimals === "number" ? spec.decimals : undefined, replace });
    const scripts: string[] = plain.length ? [copyFormula({ timeDimension: m.timeDimension, months: toMonths, measures: plain, filters, sourceVersion: src.id, shift, factor, replace })] : [];
    const exactTotal: Record<string, number> = {};
    let cellCount = 0;
    for (const ms of rounded) {
      const d = decOf(ms)!;
      const cells = await leafCells(m, src.id, ms, fromMonths, filters);
      const raw = cells.map((c) => c.value * factor);
      const total = Math.round(raw.reduce((a, b) => a + b, 0) * 10 ** d) / 10 ** d;
      const vals = roundExact(raw, total, d);
      exactTotal[ms] = total;
      cellCount += cells.length;
      // fast path: one formula rounds every cell (ROUND, half away from zero); only the cells where the largest-remainder
      // result differs (±1 unit, typically a few) are written as single values afterwards. 240 single-value lines took
      // ~46 s on a Seamless model (T13).
      const p = 10 ** d;
      const perCell = raw.map((x) => (Math.sign(x) * Math.round(Math.abs(x) * p + 1e-9)) / p);
      const moved = cells
        .map((c, i) => {
          const idx = monthIndex(c.month) + shift;
          return { key: c.key, month: `${Math.floor(idx / 12)}${String((idx % 12) + 1).padStart(2, "0")}`, value: vals[i], differs: Math.abs(vals[i] - perCell[i]) > 1e-9 };
        })
        .filter((c) => c.differs);
      scripts.push(copyFormula({ timeDimension: m.timeDimension, months: toMonths, measures: [ms], filters, sourceVersion: src.id, shift, factor, decimals: d, replace }));
      if (moved.length) scripts.push(...cellScripts({ timeDimension: m.timeDimension, dims: plainDimensions(m), measure: ms, cells: moved, memberSets: filters, months: toMonths, replace: false }));
    }

    return { scripts, script, exactTotal, cellCount, rounded };
  };

  const groups: { label: string; factor: number; filters: { dimension: string; ids: string[] }[]; built: Awaited<ReturnType<typeof build>> }[] = [];
  for (const g of groupSpecs) {
    const filters = await resolveMembers(m, g.members);
    groups.push({ label: g.label ?? (Object.entries(g.members).map(([k, v]) => `${k}=${[v].flat().join("+")}`).join(", ") || "all"), factor: g.factor, filters, built: await build(filters, g.factor) });
  }
  // member sets of different groups must not overlap (the later group would overwrite the earlier one)
  if (groups.length > 1) {
    const seen = new Map<string, string>();
    for (const g of groups)
      for (const f of g.filters)
        for (const id of f.ids) {
          const k = `${f.dimension}:${id}`;
          if (seen.has(k) && seen.get(k) !== g.label) throw new Error(`Groups overlap: ${id} is in '${seen.get(k)}' and '${g.label}'`);
          seen.set(k, g.label);
        }
  }
  const scripts = groups.flatMap((g) => g.built.scripts);
  const script = groups.map((g) => (groups.length > 1 ? `// ${g.label}: × ${g.factor}\n` : "") + g.built.script).join("\n");
  const rounded = [...new Set(groups.flatMap((g) => g.built.rounded))];
  const cellCount = groups.reduce((a, g) => a + g.built.cellCount, 0);
  const factor = groups.length === 1 ? groups[0].factor : 1;
  const filters = groups.length === 1 ? groups[0].filters : [];
  // totals per group (source, target now, expected) and over all groups
  const sum = (rows: Record<string, number>[]) => Object.fromEntries(measures.map((x) => [x, r6(rows.reduce((a, r) => a + (r[x] ?? 0), 0))]));
  const perGroup: { label: string; factor: number; source: Record<string, number>; targetNow: Record<string, number>; expected: Record<string, number> }[] = [];
  for (const g of groups) {
    const src0 = await totals(m, src.id, spec.from.period, measures, g.filters);
    const now = await totals(m, dst.id, spec.to.period, measures, g.filters);
    perGroup.push({ label: g.label, factor: g.factor, source: src0, targetNow: now, expected: Object.fromEntries(measures.map((x) => [x, g.built.exactTotal[x] ?? r6(src0[x] * g.factor)])) });
  }
  const source = sum(perGroup.map((g) => g.source));
  const targetBefore = sum(perGroup.map((g) => g.targetNow));
  const expected = sum(perGroup.map((g) => g.expected));
  const head = {
    model: m.name,
    from: `${src.description} ${spec.from.period}`,
    to: `${dst.description} ${spec.to.period}`,
    ...(groups.length === 1 && factor !== 1 ? { factor } : {}),
    ...(groups.length === 1 && filters.length ? { members: Object.fromEntries(filters.map((f) => [f.dimension, f.ids])) } : {}),
    ...(groups.length > 1 ? { groups: perGroup.map((g) => ({ group: g.label, factor: g.factor, source: g.source, targetNow: g.targetNow, targetAfter: g.expected })) } : {}),
    measures,
  };

  if (spec.dryRun) {
    const lockedNow = await blockedMonths(m.cubeId, dst.id, toMonths);
    const validation = await validateTempFormula(m.cubeId, m.name, "COPY", scripts);
    return {
      dryRun: true,
      ...head,
      source,
      targetNow: targetBefore,
      targetAfter: expected,
      ...(rounded.length ? { rounding: `${rounded.map((ms) => `${ms}: ${decOf(ms)} decimals`).join(", ")} — ${cellCount} cells rounded so that the totals above stay exact (largest remainder)` } : {}),
      ...(replace ? {} : { replace: false }),
      formula: script,
      ...(rounded.length ? { formulaNote: "As a data action this formula rounds each cell on its own (totals can drift); sac_plan_copy itself writes the rounded cells exactly." } : {}),
      ...(lockedNow.length ? { locked: `target is locked for ${lockedNow.join(", ")} — the copy would be refused` } : {}),
      valid: validation.ok,
      ...(validation.problems.length ? { problems: validation.problems } : {}),
    };
  }

  // SAC data locking does not stop data actions — refuse locked target months here
  const blocked = await blockedMonths(m.cubeId, dst.id, toMonths);
  if (blocked.length) throw new Error(`${dst.description} is locked for ${blocked.join(", ")} (data locking) — nothing copied. Open it with sac_plan_lock state "open" if the user wants to change it.`);
  const startedEditMode = await ensureEditMode(m, dst.id);
  const before = await currentStateId(m, dst.id);
  const t0 = Date.now();
  const run: Json = await runTempFormula(m.cubeId, m.name, "COPY", scripts, dst.id);
  const after = await currentStateId(m, dst.id);
  if (before && after && before !== after) setUndoMarker(m.cubeId, dst.id, { before, after, steps: 1, what: `sac_plan_copy ${src.description} → ${dst.description}` });

  const targetAfter = sum(await Promise.all(groups.map((g) => totals(m, dst.id, spec.to.period, measures, g.filters))));
  const diff = Object.fromEntries(measures.map((x) => [x, r6(targetAfter[x] - expected[x])]));
  const messages = (run?.messages ?? run?.result?.messages ?? []) as Json[];
  return {
    ...head,
    source,
    targetBefore,
    targetAfter,
    ...(Object.values(diff).some((d) => Math.abs(d) > 0.01) ? { differenceToSourceTimesFactor: diff } : { check: "target = source × factor ✔" }),
    seconds: Math.round((Date.now() - t0) / 100) / 10,
    ...(messages.length ? { messages } : {}),
    ...(before ? { undo: { stateIdBefore: before, hint: "sac_plan_undo (without steps) takes back this whole copy" } } : {}),
    ...(dst.isPublic ? { note: `Unpublished${startedEditMode ? " (edit mode started)" : ""} — check, then sac_plan_publish (dryRun first) or sac_plan_revert.` } : {}),
  };
}
