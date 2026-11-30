/**
 * Declarative table editing: read a table as a short description and apply a (partial) description to it.
 * Recorded in the SAC editor (2026-11-09), table content in the entity's
 * data.content: segments[].dataRegion.ffQuery (JSON string) + initialUQMExternalState, hiddenTuples on the content.
 * - rows/columns: same query parts as a chart — AxesLayout, AxesRepo layouts, DimensionsRepo element axis — plus
 *   usedDimensions/hierarchyOptions/totals entries in the external state;
 * - totals per dimension: ResultStructureRepo Visibility + VisibilitySettings "Total" (top and bottom) + TotalsModified,
 *   external totals[].enabled;
 * - totals position (Arrange Totals): the axis' ResultStructureRepo.ResultAlignment, dimensions back to "Default",
 *   external resultAlignment.ROWS 0 = top / 1 = bottom;
 * - hidden rows and columns: hiddenTuples [{dimensions: [{key, id, desc, displayMode}], key}] — a column tuple names
 *   the measure (CustomDimension1) and every column dimension.
 */

import { randomUUID } from "node:crypto";
import { carryTableFormat, findRegistryWidget } from "./format.js";
import { calcRef, dropPreExecute, measureRef } from "./calculations.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const MEASURES = "CustomDimension1";
/** Styling → Lines → Align, tested in SAC: "0" above, "1" below, "2" above and below the cell */
const LINE_POSITION = { top: "0", bottom: "1", both: "2" } as const;

export interface TableSpec {
  /** dimensions on the rows, outer to inner */
  rows?: string[];
  /** dimensions on the columns next to the measures, e.g. ["Version"]; [] = measures only */
  columns?: string[];
  /** model measures or calculation names, in order */
  measures?: string[];
  /** totals on/off per row or column dimension */
  totals?: Record<string, boolean>;
  totalsPosition?: "top" | "bottom";
  /** rows/columns to hide, each a member per dimension, e.g. {Cookie: "PRO"} or {Absatz: …} via {measure: "Absatz", Version: "Plan"} */
  hide?: Record<string, string>[];
  /** hidden tuples to show again (same form as hide) or "all" */
  unhide?: Record<string, string>[] | "all";
  /** member filters on the table, e.g. {dimension: "Version", members: ["Actual"]}; members [] removes the filter */
  filters?: { dimension: string; members: string[] }[];
  /** separator line below (or above) every member of a row dimension; members: ids (the tool fills them from the model) */
  lines?: { dimension: string; position?: "top" | "bottom" | "both"; color?: string; width?: number; members?: { id: string; description: string }[]; edges?: Record<string, { first: { id: string; description: string }; last: { id: string; description: string } }> }[];
  /** remove all separator lines written by this tool */
  clearLines?: boolean;
}

interface Ctx {
  content: Json;
  region: Json;
  q: Json;
  datasetId: string;
  calcs: { id: string; name: string; ref: Json; description: string }[];
  dims: Set<string>;
}

function ctxOf(content: Json, table: string): Ctx {
  const w = findRegistryWidget(content, table);
  const tableContent = content.entities.find((e: Json) => e?.id === w.definition?.entityId)?.data?.content;
  const region = tableContent?.segments?.find((s: Json) => s?.dataRegion)?.dataRegion;
  if (!region?.ffQuery) throw new Error(`'${table}' is not a table`);
  const q = JSON.parse(region.ffQuery);
  const datasetId = region.dataSource?.queryId ?? tableContent.dataSource?.queryId;
  const calcEntity = content.entities.find((e: Json) => e.type === "calculation");
  // "Measure Values" is SAC's own helper, not a user calculation
  const calcs = (calcEntity?.entities ?? [])
    .filter((c: Json) => !c.isDeleted && !c.isHiddenCalculation && c.id?.id !== "MeasureValues")
    .map((c: Json) => ({ id: c.id?.id, name: c.name, ref: c.id, description: c.description ?? c.name }));
  const dims = new Set<string>();
  for (const a of q.Query?.AxesLayout ?? []) for (const d of a.OrderedDimensionNames ?? []) dims.add(d);
  for (const e of q.DimensionsRepo?.Elements ?? []) dims.add(e.Name);
  for (const d of [...dims]) if (d.startsWith("$$") || d.startsWith("CustomDimension") || d.includes(".")) dims.delete(d);
  return { content: tableContent, region, q, datasetId, calcs, dims };
}

const dimEntity = (ctx: Ctx, d: string) => JSON.stringify([{ datasetId: ctx.datasetId }, { dimensionId: d }]);
const axisOf = (q: Json, name: string): string[] => q.Query.AxesLayout.find((a: Json) => a.Axis === name)?.OrderedDimensionNames ?? [];
const element = (q: Json, name: string) => q.DimensionsRepo.Elements.find((e: Json) => e.Name === name);
const versionId = (v: string) => (v.includes(".") ? v : `public.${v}`);

function checkDims(ctx: Ctx, names: string[]) {
  const bad = names.filter((d) => !ctx.dims.has(d));
  if (bad.length) throw new Error(`Unknown dimension(s) ${bad.join(", ")}. Dimensions: ${[...ctx.dims].join(", ")}`);
}

/** The table as a short description (same shape sac_story_table accepts). */
export function readTable(content: Json, table: string, modelDims?: string[]): Json {
  const ctx = ctxOf(content, table);
  const { q, region } = ctx;
  // tables built from a recorded fragment keep dimensions of the recording in their query; the model knows better
  if (modelDims) for (const d of [...ctx.dims]) if (!modelDims.includes(d)) ctx.dims.delete(d);
  const mDim = element(q, MEASURES);
  const name = (id: string) => ctx.calcs.find((c) => c.id === id)?.name ?? id;
  const rows = axisOf(q, "Rows");
  const columns = axisOf(q, "Columns").filter((d) => d !== MEASURES);
  const totals = Object.fromEntries(
    [...rows, ...columns].map((d) => [d, element(q, d)?.ResultStructureRepo?.Visibility === "Visible"]),
  );
  const align = q.Query.AxesRepo?.Elements?.find((e: Json) => e.Axis === "Rows")?.ResultStructureRepo?.ResultAlignment;
  return {
    table,
    rows,
    columns,
    // usedMeasures is what the table shows; the measure structure can still list members of the template it came from
    measures: (region.initialUQMExternalState?.usedMeasures ?? mDim?.OrderedStructureMemberNames ?? []).map((m: string) => {
      if (!m.startsWith("[")) return name(m);
      const parts = JSON.parse(m);
      return name(parts.find((x: Json) => x.calculationId)?.calculationId ?? parts.find((x: Json) => x.measureId)?.measureId ?? m);
    }),
    totals,
    totalsPosition: align === "Bottom" ? "bottom" : "top",
    filters: (region.filterICElements ?? [])
      .filter((f: Json) => f?.schemaType === "IC_MEMBER" && !f.userSelection?.isAllSelected)
      .map((f: Json) => ({
        dimension: JSON.parse(f.extendedSelection.targetEntity.dimensionEntityId).find((x: Json) => x.dimensionId)?.dimensionId,
        members: (f.userSelection?.selections ?? []).map((x: Json) => x[0]),
      }))
      .filter((f: Json) => f.dimension !== MEASURES),
    hidden: (ctx.content.hiddenTuples ?? []).map((t: Json) => Object.fromEntries(t.dimensions.map((d: Json) => [d.key === MEASURES ? "measure" : d.key, d.id]))),
    // planning table: data entry switched on in the table (cells are editable at runtime unless locked or read-only versions)
    ...(region.defaultDataEntryMode || region.fluidDataEntry !== undefined
      ? { inputReady: Boolean(region.fluidDataEntry || region.defaultDataEntryMode) && String(ctx.datasetId ?? "").startsWith("planning:"), dataEntry: region.defaultDataEntryMode ?? (region.fluidDataEntry ? "FluidDataEntry" : "off") }
      : { inputReady: false }),
    availableDimensions: [...ctx.dims],
    calculations: ctx.calcs.map((c) => c.name),
  };
}

/** Apply a partial description. Returns what changed. */
export function applyTable(content: Json, table: string, spec: TableSpec, modelDims?: string[]): string[] {
  const ctx = ctxOf(content, table);
  if (modelDims) for (const d of [...ctx.dims]) if (!modelDims.includes(d)) ctx.dims.delete(d);
  const { q, region } = ctx;
  const changes: string[] = [];
  const ext = (region.initialUQMExternalState ??= {});

  if (spec.rows || spec.columns) {
    const rows = spec.rows ?? axisOf(q, "Rows");
    const cols = spec.columns ?? axisOf(q, "Columns").filter((d) => d !== MEASURES);
    checkDims(ctx, [...rows, ...cols]);
    const both = rows.filter((d) => cols.includes(d));
    if (both.length) throw new Error(`${both.join(", ")} cannot be on rows and columns at once`);
    setAxes(ctx, rows, [MEASURES, ...cols]);
    if (spec.rows) changes.push(`rows: ${rows.join(", ") || "–"}`);
    if (spec.columns) changes.push(`columns: ${cols.join(", ") || "measures only"}`);
  }

  if (spec.measures) {
    setMeasures(ctx, spec.measures);
    changes.push(`measures: ${spec.measures.join(", ")}`);
    const carried = carryTableFormat(content, table);
    if (carried.length) changes.push(`number format carried over to ${carried.join(", ")}`);
  }

  for (const [d, on] of Object.entries(spec.totals ?? {})) {
    if (![...axisOf(q, "Rows"), ...axisOf(q, "Columns")].includes(d)) throw new Error(`Totals: '${d}' is not on the rows or columns`);
    const el = element(q, d);
    const rs = (el.ResultStructureRepo ??= defaultTotals());
    rs.VisibilitySettings ??= defaultTotals().VisibilitySettings;
    rs.Visibility = on ? "Visible" : "Hidden";
    for (const s of rs.VisibilitySettings) if (s.Result === "Total") s.Visibility = rs.Visibility;
    el.TotalsModified = true;
    const t = (ext.totals ??= []).find((x: Json) => x.entityId === dimEntity(ctx, d));
    if (t) t.enabled = on;
    else ext.totals.push({ entityId: dimEntity(ctx, d), enabled: on, useAlways: false });
    changes.push(`totals ${d}: ${on ? "on" : "off"}`);
  }

  if (spec.totalsPosition) {
    const pos = spec.totalsPosition === "top" ? "Top" : "Bottom";
    const ax = q.Query.AxesRepo.Elements.find((e: Json) => e.Axis === "Rows");
    if (ax) (ax.ResultStructureRepo ??= { CType: "Totals", Visibility: "Default" }).ResultAlignment = pos;
    for (const d of axisOf(q, "Rows")) {
      const el = element(q, d);
      if (el?.ResultStructureRepo) {
        el.ResultStructureRepo.ResultAlignment = "Default";
        el.TotalsModified = true;
      }
    }
    (ext.resultAlignment ??= { ROWS: 0, COLUMNS: 1 }).ROWS = pos === "Top" ? 0 : 1;
    changes.push(`totals position: ${spec.totalsPosition}`);
  }

  if (spec.unhide) {
    const unhide = spec.unhide;
    const before = (ctx.content.hiddenTuples ?? []).length;
    ctx.content.hiddenTuples =
      unhide === "all" ? [] : (ctx.content.hiddenTuples ?? []).filter((t: Json) => !unhide.some((u) => sameTuple(t, tupleOf(u))));
    changes.push(`shown again: ${before - ctx.content.hiddenTuples.length}`);
  }
  for (const [i, h] of (spec.hide ?? []).entries()) {
    const dims = tupleOf(h);
    checkDims(ctx, dims.map((d) => d.key).filter((k) => k !== MEASURES));
    const list = (ctx.content.hiddenTuples ??= []);
    if (!list.some((t: Json) => sameTuple(t, dims))) list.push({ dimensions: dims, key: `0_${Date.now() + i}` });
    changes.push(`hidden: ${dims.map((d) => `${d.key}=${d.id}`).join(", ")}`);
  }

  for (const f of spec.filters ?? []) changes.push(setTableFilter(ctx, content, table, f));
  if (spec.clearLines || spec.lines) {
    const rules: Json[] = JSON.parse(ctx.content.adhocStyleRules || "[]");
    const kept = rules.filter((r) => !(r?.stylePropertyReference === "lines" && r?.mcp));
    if (spec.clearLines) changes.push(`lines removed: ${rules.length - kept.length}`);
    for (const l of spec.lines ?? []) {
      if (!axisOf(q, "Rows").includes(l.dimension)) throw new Error(`Lines: '${l.dimension}' is not on the rows`);
      if (!l.members?.length) throw new Error(`Lines: no members known for '${l.dimension}'`);
      const memberCtx = (dim: string, m: { id: string; description?: string }) => ({ id: m.id, shortId: m.id, desc: m.description || m.id, level: 0, parent: null, dimDesc: dim, hier: "", flags: 0, seq: 0, nullException: false, isTotal: false, calcId: null });
      const cellKey = () => `${Date.now()}${Math.floor(Math.random() * 1e7)}`;
      // Group line on an outer row dimension: only the group's edge row (inner dimensions at their last member for a
      // line below, first member for a line above), otherwise every row of the group gets the line. Innermost dimension:
      // every member row.
      const rowDims = axisOf(q, "Rows");
      const inner = rowDims.slice(rowDims.indexOf(l.dimension) + 1);
      for (const d of inner) if (!l.edges?.[d]) throw new Error(`Lines: no members known for the inner dimension '${d}'`);
      const pos = l.position ?? "bottom";
      const passes: ["top" | "bottom" | "both", "first" | "last"][] = !inner.length ? [[pos, "last"]] : pos === "both" ? [["top", "first"], ["bottom", "last"]] : [[pos, pos === "top" ? "first" : "last"]];
      for (const [p, end] of passes) {
      const style = { line: [{ style: 1, color: l.color ?? "rgba(204,204,204,1)", width: l.width ?? 1, position: LINE_POSITION[p] }], pattern: null };
      const rule = (context: Json) => ({ mcp: true, context, isClear: false, style, styleReference: null, stylePropertyReference: "lines", isStylePropertyReset: false });
      for (const m of l.members) {
        const context: Json = { [l.dimension]: memberCtx(l.dimension, m) };
        for (const d of inner) context[d] = memberCtx(d, l.edges![d][end]);
        const descendants = Object.fromEntries(Object.keys(context).map((d) => [d, true]));
        // recorded 2026-11-13 (Styling → Lines on a data cell): context type 7 with the row's members covers every data
        // cell of that row (all measures and column members)
        kept.push(rule({ type: 7, data: { regionKey: region.key, cellMemberContext: context, applyToDescendants: descendants, cellKey: cellKey() } }));
      }
      // recorded 2026-11-09 (Styling → Lines on a member cell): header cells of one dimension column, context = that
      // member only (a context with several dimensions is ignored). For a group line the inner columns get the edge
      // member; the outer column itself is left out (its cell repeats on every row of the group).
      const headers: [string, { id: string; description?: string }][] = inner.length ? inner.map((d) => [d, l.edges![d][end]]) : l.members.map((m) => [l.dimension, m]);
      for (const [d, m] of headers)
        kept.push(
          rule({
            type: 10,
            data: {
              regionKey: region.key,
              dimensionId: d,
              cellKey: cellKey(),
              cellType: 6,
              cellMemberContext: { [d]: { ...memberCtx(d, m), context: true, dimension: { id: d }, member: { id: m.id } } },
              chartContext: null,
              isCrossCalc: false,
              isMemberCellWithChart: false,
              applyToDescendants: { [d]: true },
            },
          }),
        );
      }
      const edgeNote = inner.map((d) => `${d} ${passes.map(([, end]) => l.edges![d][end].description || l.edges![d][end].id).join("/")}`).join(", ");
      changes.push(`lines ${pos} of ${l.dimension}: ${l.members.length} members${inner.length ? ` (group edge: ${edgeNote})` : ""}`);
    }
    ctx.content.adhocStyleRules = JSON.stringify(kept);
  }
  if (spec.rows || spec.columns || spec.measures) resizeGrid(ctx);

  region.ffQuery = JSON.stringify(q);
  if (changes.length) dropPreExecute(content, table);
  return changes;
}

/** {Cookie: "PRO"} / {measure: "Absatz", Version: "Plan"} → hiddenTuples dimensions */
function tupleOf(h: Record<string, string>): Json[] {
  return Object.entries(h).map(([k, id]) => {
    const key = k === "measure" ? MEASURES : k;
    const member = key === "Version" ? versionId(id) : id;
    return { displayMode: "description", key, id: member, desc: member };
  });
}

function sameTuple(t: Json, dims: Json[]): boolean {
  return t.dimensions.length === dims.length && dims.every((d) => t.dimensions.some((x: Json) => x.key === d.key && x.id === d.id));
}

function defaultTotals(): Json {
  // SAC's own order: the three totals top, then bottom, then Others / OthersDetailsFromConditions / Members top+bottom
  const totals = ["Total", "TotalIncludedMembers", "TotalRemainingMembers"];
  const settings = [
    ...["Top", "Bottom"].flatMap((a) => totals.map((r) => [r, a])),
    ...["Others", "OthersDetailsFromConditions", "Members"].flatMap((r) => ["Top", "Bottom"].map((a) => [r, a])),
  ].map(([r, a]) => ({ Result: r, ResultAlignment: a, Visibility: r === "Members" ? "Visible" : "Hidden" }));
  return { CType: "Totals", ResultAlignment: "Default", Visibility: "Hidden", VisibilitySettings: settings };
}

function setAxes(ctx: Ctx, rows: string[], cols: string[]) {
  const { q, region } = ctx;
  const layout: Record<string, string[]> = { Rows: rows, Columns: cols };
  const axes = q.Query.AxesLayout;
  const placed = new Set([...rows, ...cols]);
  const previous = axes.flatMap((a: Json) => (a.Axis === "Rows" || a.Axis === "Columns" ? a.OrderedDimensionNames : []));
  for (const name of ["Columns", "Rows"])
    if (layout[name].length && !axes.some((a: Json) => a.Axis === name))
      axes.splice(Math.max(0, axes.findIndex((a: Json) => a.Axis === "Free")), 0, { Axis: name, OrderedDimensionNames: [] });
  for (const ax of axes) {
    if (layout[ax.Axis]) ax.OrderedDimensionNames = layout[ax.Axis];
    else if (ax.Axis === "Free") {
      const back = previous.filter((d: string) => !placed.has(d) && d !== MEASURES);
      ax.OrderedDimensionNames = [...ax.OrderedDimensionNames.filter((d: string) => !placed.has(d)), ...back.filter((d: string) => !ax.OrderedDimensionNames.includes(d))];
    }
  }
  const repoAxes = q.Query.AxesRepo.Elements;
  for (const [name, type] of [["Columns", 2], ["Rows", 1]] as const) {
    let el = repoAxes.find((e: Json) => e.Axis === name);
    if (!el) repoAxes.push((el = { Axis: name, CType: "Axis", Layout: [], ResultStructureRepo: { CType: "Totals", ResultAlignment: "Default", Visibility: "Default" }, Type: type, ZeroSuppressionType: 0 }));
    el.Layout = layout[name];
  }
  const els = q.DimensionsRepo.Elements;
  for (const e of els) if (e.Name !== MEASURES && !placed.has(e.Name) && (e.Axis === "Rows" || e.Axis === "Columns")) e.Axis = "None";
  for (const [axis, names] of Object.entries(layout))
    for (const d of names) {
      if (d === MEASURES) continue;
      const e = els.find((x: Json) => x.Name === d);
      if (e) e.Axis = axis;
      // SAC completes the remaining fields of a minimal element when it loads the query
      else els.push({ Axis: axis, CType: "Dimension", Name: d, FieldLayoutType: "FieldBased", FieldSettings: [], ReadMode: "BookedAndSpaceAndState", SelectorReadMode: "Booked", ResultStructureRepo: defaultTotals() });
    }

  const ext = (region.initialUQMExternalState ??= {});
  const used = (ext.usedDimensions ??= {});
  used.rowAxis = rows.map((d) => dimEntity(ctx, d));
  used.columnAxis = cols.map((d) => dimEntity(ctx, d));
  const opts = (ext.hierarchyOptions ??= []);
  const totals = (ext.totals ??= []);
  for (const d of [...rows, ...cols]) {
    const id = dimEntity(ctx, d);
    if (!opts.some((o: Json) => o.entityId === id)) opts.push({ entityId: id, showLeavesOnly: false });
    if (!totals.some((t: Json) => t.entityId === id)) totals.push({ entityId: id, enabled: false, useAlways: false });
  }
}

function setMeasures(ctx: Ctx, names: string[]) {
  const { q, region } = ctx;
  const items = names.map((n) => {
    const calc = ctx.calcs.find((c) => c.id === n || c.name === n);
    return calc ? { kind: "calculation" as const, id: calc.id } : { kind: "measure" as const, id: n };
  });
  const mDim = element(q, MEASURES);
  if (!mDim) throw new Error("The table has no measure structure");
  const keep = new Map((mDim.MembersRepo ?? []).map((r: Json) => [r.KeyRef?.ObjectName, r]));
  mDim.OrderedStructureMemberNames = items.map((i) => i.id);
  mDim.MembersRepo = items.map(
    (m) =>
      keep.get(m.id) ??
      (m.kind === "calculation"
        ? { CType: "MemberRestricted", KeyRef: { GroupName: "primaryStructure", ObjectName: m.id } }
        : { CType: "BasicMeasure", KeyRef: { GroupName: MEASURES, ObjectName: m.id, StorageName: "main" } }),
  );
  mDim.VisibilityOverride = Object.fromEntries(items.map((m) => [m.id, "Visible"]));
  const mFilter = (q.FilterRepo?.DynamicFilter?.FilterRoot?.SubSelections ?? []).find((s: Json) => s.FieldName === "[Measures].[Measures]");
  if (mFilter) {
    const op = (v: string) => ({ CType: "FilterOperation", Comparison: "=", Exactness: 0, FieldName: "[Measures].[Measures]", HasDepth: false, HasLevelOffset: false, Id: randomUUID(), IsExcluding: false, Values: [{ Value: v, ValueType: "String" }] });
    const old = new Map(mFilter.Elements.map((e: Json) => [e.Values?.[0]?.Value, e]));
    mFilter.Elements = items.map((m) => old.get(m.id) ?? op(m.id));
  }
  const ext = (region.initialUQMExternalState ??= {});
  ext.usedMeasures = items.map((m) => (m.kind === "calculation" ? calcRef(m.id) : measureRef(ctx.datasetId, m.id)));
  // the table's measure filter lists the selectable measures; "all selected" means all of these, so a new one must be in it
  const mIc = (region.filterICElements ?? []).find((f: Json) => String(f?.extendedSelection?.targetEntity?.dimensionEntityId ?? "").includes(`"dimensionId":"${MEASURES}"`));
  if (mIc?.lovInfo)
    mIc.lovInfo.staticMembers = items.map((m) => ({
      key: m.id,
      caption: m.kind === "calculation" ? (ctx.calcs.find((c) => c.id === m.id)?.name ?? m.id) : m.id,
      displayId: "(Missing)",
    }));
  // a calculation only shows in a table with its entry in calculationMetadata (recorded 2026-11-09: Add Measure → Absatz Ist)
  const meta = (region.calculationMetadata ??= {});
  const known = new Map(((meta.calculations ?? []) as Json[]).map((c) => [c.calculationId?.id, c]));
  meta.calculations = items
    .filter((m) => m.kind === "calculation")
    .map((m) => {
      const c = ctx.calcs.find((x) => x.id === m.id)!;
      return (
        known.get(m.id) ?? {
          calculationId: c.ref,
          memberId: c.ref,
          runtime: false,
          inactive: false,
          name: c.name,
          description: c.description,
          deleted: false,
          external: false,
          filterSetSign: "INCLUDING",
        }
      );
    });
}

/**
 * Member filter of a table (Builder → Filters): an IC_MEMBER element in the data region's filterICElements, plus the
 * key in the persisted query when the table is pre-executed (same as the generator's version filter).
 */
function setTableFilter(ctx: Ctx, content: Json, table: string, f: { dimension: string; members: string[] }): string {
  const { region, datasetId } = ctx;
  checkDims(ctx, [f.dimension]);
  const dimId = JSON.stringify([{ datasetId }, { dimensionId: f.dimension }]);
  const members = f.members.map((m) => (f.dimension === "Version" ? versionId(m) : m));
  const others = (region.filterICElements ?? []).filter((x: Json) => x?.extendedSelection?.targetEntity?.dimensionEntityId !== dimId);
  if (!members.length) {
    region.filterICElements = others;
    return `filter ${f.dimension}: none`;
  }
  const caption = (m: string) => m.replace(/^public\./, "");
  region.filterICElements = [
    ...others,
    {
      display: { titleHidden: false, subtitleHidden: false, warningErrorIconHidden: false, wordWrapEnabled: false, selectAllOptionHidden: false, showApplySelectionsButton: true, hideShowInactiveButton: false },
      icProps: { isViewerAllowedToDeleteIC: true, isViewerAllowedToChangeSelection: true },
      extendedSelection: { isCascadedOut: false, isDisplayAsExclude: false, measureContext: [], targetEntity: { datasetEntityId: JSON.stringify([{ datasetId }]), dimensionEntityId: dimId }, isAllowReset: true },
      title: {},
      lovInfo: { displayAs: "1", isBookedDataOnly: true, selectionType: "multiple", staticMembers: members.map((m) => ({ key: m, caption: caption(m), displayId: "(Missing)" })) },
      sortInfo: { sortType: "no_sort" },
      schemaType: "IC_MEMBER",
      icElementStringId: randomUUID(),
      userSelection: { isAllSelected: false, selections: members.map((m) => [m, { selected: true, caption: caption(m), children: [], depth: 0 }]) },
    },
  ];
  const used = ((region.initialUQMExternalState ??= {}).usedDimensions ??= {});
  used.filterDimensions ??= [];
  if (!used.filterDimensions.includes(dimId)) used.filterDimensions.push(dimId);
  return `filter ${f.dimension}: ${members.join(", ")}`;
}

/**
 * The grid keeps its own column count and widths (dataRegion.width/dataCols, content.columns); SAC only re-measures
 * them in the editor (recorded: a second measure → dataCols 1 → 2, width 3 → 4, columns re-split). Without that a new
 * column renders as a sliver. Column members (e.g. versions) are unknown here, so only the measures-only case is exact.
 */
function resizeGrid(ctx: Ctx) {
  const { q, region, content } = ctx;
  const rows = axisOf(q, "Rows").length;
  const colDims = axisOf(q, "Columns").filter((d) => d !== MEASURES).length;
  const measures = element(q, MEASURES)?.OrderedStructureMemberNames?.length ?? 1;
  if (colDims === 0) region.dataCols = measures;
  else region.dataCols = Math.max(region.dataCols ?? 1, measures);
  region.width = rows + region.dataCols;
  const old: Json[] = content.columns ?? [];
  if (old.length !== region.width) {
    const total = old.reduce((n, c) => n + (c?.size ?? 0), 0) || 1164;
    content.columns = Array.from({ length: region.width }, () => ({ size: Math.round(total / region.width) }));
  }
}
