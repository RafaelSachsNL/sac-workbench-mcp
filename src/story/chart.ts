/**
 * Declarative chart editing: read a chart as a short description and apply a (partial) description to it.
 * Verified against SAC (copy of a demo story with all chart types):
 * - type change within the axis family (barcolumn ↔ line …) = vizDefinition.type only;
 * - a dimension in a feed must also be in the query: AxesLayout (Rows instead of Free), AxesRepo Rows layout,
 *   DimensionsRepo (a minimal element is enough, SAC completes it) and initialUQMExternalState.usedDimensions —
 *   otherwise "dimension altered in the model";
 * - measures: feed + usedMeasures + measure filter ([Measures].[Measures]) + member of CustomDimension1.
 * Feeds per type differ only in name, see FEEDS.
 */

import { randomUUID } from "node:crypto";
import { findRegistryWidget } from "./format.js";
import { calcRef, dropPreExecute, measureRef } from "./calculations.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

/** measure feed / main dimension feed per chart type */
const FEEDS: Record<string, { measures: string; dimensions?: string }> = {
  barcolumn: { measures: "valueAxis", dimensions: "categoryAxis" },
  stackedbar: { measures: "valueAxis", dimensions: "categoryAxis" },
  line: { measures: "valueAxis", dimensions: "categoryAxis" },
  area: { measures: "valueAxis", dimensions: "categoryAxis" },
  donut: { measures: "size", dimensions: "color" },
  pie: { measures: "size", dimensions: "color" },
  treemap: { measures: "weight", dimensions: "title" },
  metric: { measures: "valueAxis" },
};
export const CHART_TYPES = Object.keys(FEEDS);

export interface ChartSpec {
  type?: string;
  /** measures (model measure ids or calculation names/ids) on the measure feed of the type */
  measures?: string[];
  /** dimensions on the main dimension feed of the type (categoryAxis / color / title) */
  dimensions?: string[];
  /** dimension for colour (barcolumn/line/area: 'color' feed), [] = none */
  color?: string[];
  /** dimension for the pattern (e.g. Version: Actual solid, Plan hatched), [] = none */
  pattern?: string[];
  /** raw feeds {feedName: [dimension | measure | calculation]} for anything else */
  feeds?: Record<string, string[]>;
  /** donut/pie: also the dimension names in the data labels (false = percentages only) */
  legend?: boolean;
  /** hierarchy and drill level per dimension, e.g. {Produkt: {id: "H_KAT", level: 1}}; level 0 = top nodes */
  hierarchy?: Record<string, { id: string; level?: number; includeParents?: boolean }>;
  /** chart filters; members [] removes the filter of that dimension */
  filters?: ChartFilter[];
  /** sort by a measure or calculation (default: the first plotted measure); null removes the sort */
  sort?: { by?: string; direction: "asc" | "desc" } | null;
  /** keep only the top (or bottom) n members of a dimension by a measure; null removes the ranking */
  top?: { n: number; by?: string; dimension?: string; bottom?: boolean } | null;
  /** bar/column charts: horizontal bars or vertical columns */
  orientation?: "horizontal" | "vertical";
}

export interface ChartFilter {
  dimension: string;
  /** member ids (Version: "Actual" or "public.Actual"); with hierarchy the hierarchy member ids */
  members?: string[];
  hierarchy?: string;
  /** dynamic date range relative to today: current period plus 'last' periods back and 'next' ahead */
  dynamic?: { granularity: "year" | "quarter" | "month" | "day"; last?: number; next?: number };
}

/** recorded names; weeks (YWD hierarchy) are not known yet ("Unhandled granularity") */
const GRANULARITY: Record<string, string> = { year: "YEAR", quarter: "CALQUARTER", month: "CALMONTH", day: "DAY" };

interface Ctx {
  viz: Json;
  datasetId: string;
  calcs: { id: string; name: string }[];
  dims: Set<string>;
}

function ctxOf(content: Json, chart: string): Ctx {
  const viz = findRegistryWidget(content, chart).definition?.vizDefinition;
  if (!viz?.ffQuery) throw new Error(`'${chart}' is not a chart`);
  const datasetId = JSON.parse(viz.datasetEntityId)[0].datasetId;
  const calcEntity = content.entities.find((e: Json) => e.type === "calculation");
  const calcs = (calcEntity?.entities ?? [])
    .filter((c: Json) => !c.isDeleted && !c.isHiddenCalculation && c.id?.id !== "MeasureValues")
    .map((c: Json) => ({ id: c.id?.id, name: c.name }));
  // the axes list the model dimensions known when a chart was created; dimensions added to the model later only show
  // up in newer charts → union over all charts of the same model in the story
  const dims = new Set<string>();
  const collect = (o: Json): void => {
    if (!o || typeof o !== "object") return;
    if (o.ffQuery?.Query?.AxesLayout && o.datasetEntityId === viz.datasetEntityId)
      for (const a of o.ffQuery.Query.AxesLayout) for (const d of a.OrderedDimensionNames) dims.add(d);
    for (const v of Object.values(o)) collect(v);
  };
  collect(content);
  for (const d of [...dims]) if (d.startsWith("$$") || d.startsWith("CustomDimension")) dims.delete(d);
  return { viz, datasetId, calcs, dims };
}

type Item = { kind: "dimension" | "measure" | "calculation"; id: string };

function parseSource(s: Json): Item | undefined {
  if (typeof s !== "string") return undefined;
  const parts = JSON.parse(s);
  const calc = parts.find((p: Json) => p.calculationId);
  if (calc) return { kind: "calculation", id: calc.calculationId };
  const m = parts.find((p: Json) => p.measureId);
  if (m) return { kind: "measure", id: m.measureId };
  const d = parts.find((p: Json) => p.dimensionId);
  return d ? { kind: "dimension", id: d.dimensionId } : undefined;
}

const label = (ctx: Ctx, it: Item) => (it.kind === "calculation" ? (ctx.calcs.find((c) => c.id === it.id)?.name ?? it.id) : it.id);

/** The chart as a short description (same shape sac_story_chart accepts). */
export function readChart(content: Json, chart: string): Json {
  const ctx = ctxOf(content, chart);
  const { viz } = ctx;
  const role = FEEDS[viz.type];
  const feeds: Record<string, string[]> = {};
  for (const b of viz.bindings ?? []) {
    const items = (b.source ?? []).map(parseSource).filter(Boolean) as Item[];
    if (items.length) feeds[b.feed] = items.map((it) => label(ctx, it));
    else if (b.source?.some((s: Json) => s?.measureNames)) feeds[b.feed] = ["(measures)"];
  }
  // the shown title: a title set in the styling panel / format_widget lives in htmlTitle
  const shown = viz.headerProperties?.hasUserModifiedTitle && viz.htmlTitle ? String(viz.htmlTitle).replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim() : undefined;
  const out: Json = { chart, type: viz.type, title: shown ?? viz.title };
  if (role) {
    out.measures = feeds[role.measures] ?? [];
    if (role.dimensions) out.dimensions = feeds[role.dimensions] ?? [];
    if (role.dimensions !== "color" && feeds.color) out.color = feeds.color;
    if (feeds.pattern2) out.pattern = feeds.pattern2;
    const known = new Set([role.measures, role.dimensions, "color", "pattern2"]);
    const rest = Object.fromEntries(Object.entries(feeds).filter(([f]) => !known.has(f)));
    if (Object.keys(rest).length) out.feeds = rest;
  } else out.feeds = feeds;
  out.legend = viz.properties?.legendGroup?.visible !== false;
  const hier = Object.fromEntries(
    (viz.initialUQMExternalState?.hierarchyLevels ?? []).flatMap((x: Json) => {
      const p = JSON.parse(x.dimensionId);
      const d = p.find((q: Json) => q.dimensionId)?.dimensionId;
      const id = p.find((q: Json) => q.hierarchyId)?.hierarchyId;
      return d && id && d !== "Date" ? [[d, { id, level: x.level, ...(x.includeParents ? { includeParents: true } : {}) }]] : [];
    }),
  );
  if (Object.keys(hier).length) out.hierarchy = hier;
  const filters = (viz.filters ?? []).flatMap((f: Json) => {
    const dimension = filterDim(f);
    if (f.schemaType === "IC_RANGE") {
      const r = f.ranges?.[0];
      const g = Object.entries(GRANULARITY).find(([, v]) => v === r?.selectionDefinition?.granularity)?.[0] ?? r?.selectionDefinition?.granularity;
      return [{ dimension, dynamic: { granularity: g, ...(r?.selection?.offset ?? {}) } }];
    }
    if (f.schemaType === "IC_MEMBER" && !f.selection?.isAllSelected)
      return [{ dimension, members: (f.selection?.selectedValues ?? []).map((v: Json) => v.displayId ?? v.key) }];
    return [];
  });
  if (filters.length) out.filters = filters;
  const sort = viz.initialUQMExternalState?.sorts?.find((x: Json) => x.isSortByMeasure);
  if (sort) out.sort = { by: refLabel(ctx, sort.id), direction: sort.direction === "ASCENDING" ? "asc" : "desc" };
  const rank = viz.initialUQMExternalState?.ranks?.[0];
  if (rank) {
    const cond = viz.ffQuery?.ConditionsRepo?.Elements?.find((c: Json) => c.Name === "RANKING_CONDITION");
    const bottom = cond?.Threshold?.[0]?.Comparison === "BOTTOM_N";
    out.top = { n: rank.limit, by: refLabel(ctx, rank.primaryMeasureId), dimension: cond?.EvaluateOnDimensionsList?.[0], ...(bottom ? { bottom } : {}) };
  }
  if (viz.type === "barcolumn" || viz.type === "stackedbar") out.orientation = viz.properties?.general?.inverted ? "horizontal" : "vertical";
  out.availableDimensions = [...ctx.dims].filter((d) => !d.includes("."));
  if (viz.variances?.length) out.variances = viz.variances.map((v: Json) => ({ compare: v.reference?.measureCaption, to: v.base?.measureCaption, type: v.calculationType }));
  out.calculations = ctx.calcs.map((c) => c.name);
  return out;
}

function resolve(ctx: Ctx, name: string, measureFeed: boolean): Item {
  const calc = ctx.calcs.find((c) => c.id === name || c.name === name);
  if (calc) return { kind: "calculation", id: calc.id };
  if (!measureFeed && ctx.dims.has(name)) return { kind: "dimension", id: name };
  if (measureFeed) return { kind: "measure", id: name };
  throw new Error(`'${name}' is neither a dimension of the model nor a calculation. Dimensions: ${[...ctx.dims].filter((d) => !d.includes(".")).join(", ")}`);
}

const sourceOf = (ctx: Ctx, it: Item) =>
  it.kind === "calculation" ? calcRef(it.id) : it.kind === "measure" ? measureRef(ctx.datasetId, it.id) : JSON.stringify([{ datasetId: ctx.datasetId }, { dimensionId: it.id }]);

/** Apply a partial description. Returns what changed. */
export function applyChart(content: Json, chart: string, spec: ChartSpec): string[] {
  const ctx = ctxOf(content, chart);
  const { viz } = ctx;
  const changes: string[] = [];
  const oldRole = FEEDS[viz.type];
  if (spec.type && spec.type !== viz.type) {
    const role = FEEDS[spec.type];
    if (!role) throw new Error(`Unknown chart type '${spec.type}'. Known: ${CHART_TYPES.join(", ")}`);
    // move measures / main dimension to the feed names of the new type
    if (oldRole) {
      for (const [from, to] of [[oldRole.measures, role.measures], [oldRole.dimensions, role.dimensions]] as const) {
        if (!from || from === to) continue;
        const b = viz.bindings.find((x: Json) => x.feed === from);
        if (!b) continue;
        if (to) {
          viz.bindings = viz.bindings.filter((x: Json) => x.feed !== to || x === b);
          b.feed = to;
        } else viz.bindings = viz.bindings.filter((x: Json) => x !== b);
      }
      // a Numeric Point has only the value feed
      if (!role.dimensions) viz.bindings = viz.bindings.filter((x: Json) => x.feed === role.measures);
      // color by measures ({measureNames}) only exists for axis charts
      if (!role.dimensions || role.dimensions === "color")
        viz.bindings = viz.bindings.filter((x: Json) => !(x.feed === "color" && x.source?.some((s: Json) => s?.measureNames)));
    }
    changes.push(`type ${viz.type} → ${spec.type}`);
    viz.type = spec.type;
    const plot = ((viz.properties ??= {}).plotArea ??= {});
    // donut = pie with a hole; a chart converted from another type has none
    if (spec.type === "donut") plot.innerRadiusRatio ??= "50%";
    // treemap label layout (top left, own line for the name) breaks the labels of other types
    if (spec.type !== "treemap") {
      delete plot.dimensionLabel;
      if (plot.dataLabel) for (const k of ["align", "verticalAlign", "autoResize"]) delete plot.dataLabel[k];
    }
  }
  const role = FEEDS[viz.type];
  const feeds: Record<string, string[]> = { ...(spec.feeds ?? {}) };
  if (spec.measures) feeds[role?.measures ?? "valueAxis"] = spec.measures;
  if (spec.dimensions) {
    if (!role?.dimensions) throw new Error(`Chart type ${viz.type} has no dimension feed`);
    feeds[role.dimensions] = spec.dimensions;
  }
  if (spec.color) feeds.color = spec.color;
  if (spec.pattern) feeds.pattern2 = spec.pattern;

  const measuresBefore = (viz.bindings as Json[]).flatMap((b) => (b.source ?? []).map(parseSource)).filter((i): i is Item => !!i && i.kind !== "dimension").map((i) => i.id);
  for (const [feed, names] of Object.entries(feeds)) {
    const measureFeed = feed === role?.measures || (feed === "color" && viz.type === "treemap");
    const items = names.map((n) => resolve(ctx, n, measureFeed));
    let b = viz.bindings.find((x: Json) => x.feed === feed);
    if (!items.length) {
      if (b) viz.bindings = viz.bindings.filter((x: Json) => x !== b);
    } else {
      if (!b) viz.bindings.push((b = { feed, source: [] }));
      b.source = items.map((it) => sourceOf(ctx, it));
    }
    changes.push(`${feed}: ${names.join(", ") || "–"}`);
  }
  // SAC: "Unable to fetch data due to duplicate dimension bindings" — one dimension can drive colour or pattern, not both
  const dimsOf = (feed: string) =>
    ((viz.bindings.find((x: Json) => x.feed === feed)?.source ?? []) as Json[]).map(parseSource).filter((i): i is Item => i?.kind === "dimension").map((i) => i.id);
  const twice = dimsOf("color").filter((d) => dimsOf("pattern2").includes(d));
  if (twice.length)
    throw new Error(
      `${twice.join(", ")} cannot be on colour and pattern at once (SAC: duplicate dimension bindings). Keep it on color and set ` +
        `the look per member with sac_story_set_colors (versions {Plan: {color, pattern}}), or use pattern only.`,
    );
  if (Object.keys(feeds).length || spec.type) {
    const now = new Set((viz.bindings as Json[]).flatMap((b) => (b.source ?? []).map(parseSource)).filter((i): i is Item => !!i && i.kind !== "dimension").map((i) => i.id));
    syncQuery(ctx, measuresBefore.filter((id) => !now.has(id)));
  }

  if (spec.legend !== undefined) {
    const lg = ((viz.properties ??= {}).legendGroup ??= {});
    lg.visible = spec.legend;
    // responsive legend would show up again on small widgets
    if (!spec.legend) lg.responsive = false;
    ((viz.properties.legend ??= {}).visible = spec.legend);
    changes.push(`legend ${spec.legend ? "on" : "off"}`);
  }
  for (const [dim, h] of Object.entries(spec.hierarchy ?? {})) changes.push(setHierarchy(ctx, dim, h));
  for (const f of spec.filters ?? []) changes.push(setFilter(ctx, f));
  // a fixed title and the outline name describe the old content — point it out instead of renaming silently
  // (scripts address widgets by outline name)
  if (spec.type || spec.dimensions || spec.measures) {
    const title = viz.headerProperties?.hasUserModifiedTitle && viz.htmlTitle ? String(viz.htmlTitle).replace(/<[^>]+>/g, "").trim() : undefined;
    if (title) changes.push(`note: title "${title}" kept — update it with sac_story_format_widget if it no longer fits`);
    const prefix: Record<string, string> = { barcolumn: "CH_BAR_", stackedbar: "CH_BAR_", line: "CH_LIN_", area: "CH_ARE_", donut: "CH_DON_", pie: "CH_PIE_", treemap: "CH_TRE_", metric: "CH_KPI_" };
    const want = prefix[viz.type];
    if (spec.type && want && /^CH_[A-Z]{3}_/.test(chart) && !chart.startsWith(want))
      changes.push(`note: outline name ${chart} no longer matches the type — rename to ${chart.replace(/^CH_[A-Z]{3}_/, want)} with sac_story_rename_widgets (and scripts)`);
  }
  if (spec.sort !== undefined) changes.push(setSort(ctx, spec.sort));
  if (spec.top !== undefined) changes.push(setTop(ctx, spec.top));
  if (spec.orientation) changes.push(setOrientation(ctx, spec.orientation));
  if (changes.length) dropPreExecute(content, chart);
  return changes;
}

/**
 * Hierarchy + level (recorded from a demo story: treemap on products = level 1, InitialDrillLevel 1, offset 1; donut on
 * categories = level 0, offset -1). Lives in the query's dimension element, the external hierarchyLevels and the
 * dimension entries of usedDimensions/hierarchyOptions.
 */
function setHierarchy(ctx: Ctx, dim: string, h: { id: string; level?: number; includeParents?: boolean }): string {
  const viz = ctx.viz;
  const level = h.level ?? 0;
  const el = viz.ffQuery.DimensionsRepo.Elements.find((e: Json) => e.Name === dim);
  if (!el) throw new Error(`'${dim}' is not used in the chart; add it to a feed first`);
  el.HierarchyRepo = {
    ...(el.HierarchyRepo ?? {}),
    CType: "Hierarchy",
    ExpandBottomUp: false,
    HierarchyActive: true,
    HierarchyName: h.id,
    Name: h.id,
    InitialDrillLevel: level,
    InitialDrillOffset: level > 0 ? level : -1,
    SelectorInitialDrillLevel: 0,
  };
  const ent = dimEntity(ctx, dim, h.id);
  const isDim = (s: string) => typeof s === "string" && s.includes(`{"dimensionId":"${dim}"}`);
  const ext = (viz.initialUQMExternalState ??= {});
  const levels: Json[] = (ext.hierarchyLevels ??= []);
  const li = levels.findIndex((x) => isDim(x.dimensionId));
  const entry = { dimensionId: ent, level, includeParents: !!h.includeParents, isDefaultLevel: false };
  if (li >= 0) levels[li] = entry;
  else levels.push(entry);
  const opts: Json[] = (ext.hierarchyOptions ??= []);
  const oi = opts.findIndex((x) => isDim(x.entityId));
  if (oi >= 0) opts[oi].entityId = ent;
  else opts.push({ entityId: ent, showLeavesOnly: false });
  const used = ext.usedDimensions ?? {};
  for (const k of ["rowAxis", "columnAxis"]) used[k] = (used[k] ?? []).map((x: string) => (isDim(x) ? ent : x));
  return `hierarchy ${dim}: ${h.id} level ${level}${h.includeParents ? " with parents" : ""}`;
}

const dimEntity = (ctx: Ctx, dim: string, hier?: string) =>
  JSON.stringify([{ datasetId: ctx.datasetId }, { dimensionId: dim }, ...(hier ? [{ hierarchyId: hier }] : [])]);
const filterDim = (f: Json): string | undefined =>
  (f.extendedSelection?.targetEntity?.dimensionEntityId ?? f.dimensionEntity?.entityId ?? "").match(/"dimensionId":"([^"]+)"/)?.[1];

function setFilter(ctx: Ctx, f: ChartFilter): string {
  const viz = ctx.viz;
  const list: Json[] = (viz.filters ??= []);
  if (f.dynamic) {
    const g = GRANULARITY[f.dynamic.granularity];
    if (!g) throw new Error(`granularity: one of ${Object.keys(GRANULARITY).join(", ")}`);
    let r = list.find((x) => x.schemaType === "IC_RANGE" && filterDim(x) === f.dimension);
    if (!r) {
      r = {
        display: { iconHidden: false, isRangeSliderHidden: false, isLastOffsetHidden: false, isCurrentDateHidden: false, isNextOffsetHidden: false, isRangeInfoIconHidden: false, isRangeSliderHiddenInReadonly: false },
        icProps: { isViewerAllowedToDeleteIC: false },
        extendedSelection: { isCascadedOut: false, isAllowReset: true },
        icElementStringId: randomUUID(),
        schemaType: "IC_RANGE",
        dimensionEntity: { datasetEntityId: viz.datasetEntityId, entityId: dimEntity(ctx, f.dimension, f.hierarchy ?? "YQM") },
        lovInfo: { selectionType: "multiple" },
        subType: "DynamicTime",
        ranges: [],
      };
      list.push(r);
    }
    // year-week-day hierarchies have no quarter/month ("Unhandled granularity") → use year-quarter-month
    const ent = r.dimensionEntity?.entityId as string | undefined;
    if (f.hierarchy) r.dimensionEntity.entityId = dimEntity(ctx, f.dimension, f.hierarchy);
    else if (ent?.includes('"hierarchyId":"YWD"') && (g === "CALMONTH" || g === "CALQUARTER")) r.dimensionEntity.entityId = ent.replace('"YWD"', '"YQM"');
    const offset = { last: f.dynamic.last ?? 0, next: f.dynamic.next ?? 0 };
    // selection.offset is what SAC applies; selectionDefinition.offset alone is ignored
    r.ranges = [
      {
        selectionDefinition: { offset, granularity: g, currentDateOffset: { offset: 0, direction: "BACKWARD", granularity: "YEAR" }, rangeId: r.ranges?.[0]?.selectionDefinition?.rangeId ?? randomUUID() },
        selection: { offset: { ...offset } },
        isSelected: true,
      },
    ];
    return `filter ${f.dimension}: current ${f.dynamic.granularity}${offset.last ? ` −${offset.last}` : ""}${offset.next ? ` +${offset.next}` : ""}`;
  }
  const i = list.findIndex((x) => x.schemaType === "IC_MEMBER" && filterDim(x) === f.dimension);
  if (!f.members?.length) {
    if (i >= 0) list.splice(i, 1);
    return `filter ${f.dimension}: removed`;
  }
  const key = (m: string) => (f.dimension === "Version" && !m.includes(".") ? `public.${m}` : f.hierarchy ? `[${f.dimension}].[${f.hierarchy}].&[${m}]` : m);
  const caption = (m: string) => m.replace(/^public\./, "");
  const values = f.members.map((m) => ({ key: key(m), caption: caption(m), displayId: f.hierarchy ? m : key(m) }));
  const dimId = dimEntity(ctx, f.dimension, f.hierarchy);
  const entry = {
    display: { showApplySelectionsButton: true },
    icProps: { isViewerAllowedToDeleteIC: false, isViewerAllowedToChangeSelection: false, isViewerAllowedToChangeICHierarchy: false },
    extendedSelection: {
      isCascadedOut: false,
      targetEntity: {
        datasetEntityId: viz.datasetEntityId,
        dimensionEntityId: dimId,
        attributeEntityId: JSON.stringify([...JSON.parse(dimId), { attributeId: f.hierarchy ? `[${f.dimension}].key` : `${f.dimension}.ID` }]),
      },
      isAllowReset: true,
    },
    lovInfo: { isUseDefaultReadMode: false, isDisableMemberSelectorCascade: false, selectionMode: "dynamic", staticMembers: values },
    schemaType: "IC_MEMBER",
    icElementStringId: i >= 0 ? list[i].icElementStringId : randomUUID(),
    selection: { isAllSelected: false, isDeselection: false, selectedValues: values },
    userSelection: { isAllSelected: false, selections: values.map((v) => [v.key, { selected: true, displayId: v.displayId, caption: v.caption, children: [], depth: 0 }]) },
  };
  if (i >= 0) list[i] = entry;
  else list.push(entry);
  return `filter ${f.dimension}: ${f.members.join(", ")}`;
}

/** Bring axes, dimension repo, measure filter and used dimensions/measures in line with the feeds. */
function syncQuery(ctx: Ctx, dropped: string[] = []) {
  const { viz } = ctx;
  const q = viz.ffQuery;
  const items = viz.bindings.flatMap((b: Json) => (b.source ?? []).map(parseSource).filter(Boolean)) as Item[];
  const rows = [...new Set(items.filter((i) => i.kind === "dimension").map((i) => i.id))];
  const measures = items.filter((i) => i.kind !== "dimension");

  // axes: axis charts keep the feed dimensions on Rows, donut/pie on Columns in front of the measures
  // (recorded: donut color dimension on Columns); measures on Columns; everything else Free
  const dimAxis = viz.type === "donut" || viz.type === "pie" ? "Columns" : "Rows";
  const layout: Record<string, string[]> = { Rows: dimAxis === "Rows" ? rows : [], Columns: [...(dimAxis === "Columns" ? rows : []), "CustomDimension1"] };
  const axes = q.Query.AxesLayout;
  const all = axes.flatMap((a: Json) => a.OrderedDimensionNames).filter((d: string) => !d.startsWith("$$") && d !== "CustomDimension1");
  for (const name of ["Columns", "Rows"])
    if (layout[name].length && !axes.some((a: Json) => a.Axis === name))
      axes.splice(axes.findIndex((a: Json) => a.Axis === "Technical"), 0, { Axis: name, OrderedDimensionNames: [] });
  for (const ax of axes) {
    if (layout[ax.Axis]) ax.OrderedDimensionNames = layout[ax.Axis];
    else if (ax.Axis === "Free") ax.OrderedDimensionNames = all.filter((d: string, i: number) => !rows.includes(d) && all.indexOf(d) === i);
  }
  q.Query.AxesLayout = axes.filter((a: Json) => a.Axis !== "Rows" || layout.Rows.length);
  const repoAxes = q.Query.AxesRepo.Elements;
  for (const [name, type] of [["Columns", 2], ["Rows", 1]] as const) {
    let el = repoAxes.find((e: Json) => e.Axis === name);
    if (!el) repoAxes.push((el = { Axis: name, CType: "Axis", Layout: [], ResultStructureRepo: { CType: "Totals", ResultAlignment: "Default", Visibility: "Default" }, Type: type, ZeroSuppressionType: 0 }));
    el.Layout = layout[name];
  }

  const els = q.DimensionsRepo.Elements;
  for (const e of els) if (e.Name !== "CustomDimension1" && e.Axis !== "None" && !rows.includes(e.Name)) e.Axis = "None";
  for (const d of rows) {
    const e = els.find((x: Json) => x.Name === d);
    if (e) e.Axis = dimAxis;
    // SAC completes the remaining fields of a minimal element when it loads the query
    else els.push({ Axis: dimAxis, CType: "Dimension", Name: d, FieldLayoutType: "FieldBased", FieldSettings: [], ReadMode: "BookedAndSpaceAndState", SelectorReadMode: "Booked" });
  }

  // measures: member of the measure structure + measure filter + used measures
  const mDim = els.find((e: Json) => e.Name === "CustomDimension1");
  const mFilter = (q.FilterRepo?.DynamicFilter?.FilterRoot?.SubSelections ?? []).find((s: Json) => s.FieldName === "[Measures].[Measures]");
  // variances (sac_story_add_variance) are members of the measure structure too: keep those whose reference measure
  // is still plotted (T07: changing the measures dropped the variance from the measure filter), remove the others
  const keptVariances: string[] = [];
  if (mDim && measures.length) {
    const plotted = new Set(measures.map((m) => m.id));
    for (const v of (mDim.MembersRepo ?? []).filter((r: Json) => r.MemberType === "VarianceMeasure")) {
      if (plotted.has(v.ReferenceMeasureName)) {
        keptVariances.push(v.Name);
        continue;
      }
      mDim.MembersRepo = mDim.MembersRepo.filter((r: Json) => r !== v);
      mDim.OrderedStructureMemberNames = (mDim.OrderedStructureMemberNames ?? []).filter((n: string) => n !== v.Name);
      viz.variances = (viz.variances ?? []).filter((x: Json) => !(x.calculations ?? []).some((c: Json) => c.id === JSON.stringify([{ calculationId: v.Name }])));
    }
  }
  if (mDim && measures.length) {
    for (const id of dropped) {
      const i = mDim.OrderedStructureMemberNames.indexOf(id);
      if (i >= 0) mDim.OrderedStructureMemberNames.splice(i, 1);
      mDim.MembersRepo = (mDim.MembersRepo ?? []).filter((r: Json) => r.KeyRef?.ObjectName !== id);
      if (mDim.VisibilityOverride) delete mDim.VisibilityOverride[id];
    }
    for (const m of measures) {
      if (!mDim.OrderedStructureMemberNames.includes(m.id)) {
        mDim.OrderedStructureMemberNames.push(m.id);
        mDim.MembersRepo ??= [];
        mDim.MembersRepo.push(
          m.kind === "calculation"
            ? { CType: "MemberRestricted", KeyRef: { GroupName: "primaryStructure", ObjectName: m.id } }
            : { CType: "BasicMeasure", KeyRef: { GroupName: "CustomDimension1", ObjectName: m.id, StorageName: "main" } },
        );
        (mDim.VisibilityOverride ??= {})[m.id] = "Visible";
      }
    }
    if (mFilter) {
      const op = (v: string) => ({ CType: "FilterOperation", Comparison: "=", Exactness: 0, FieldName: "[Measures].[Measures]", HasDepth: false, HasLevelOffset: false, Id: randomUUID(), IsExcluding: false, Values: [{ Value: v, ValueType: "String" }] });
      const keep = new Map(mFilter.Elements.map((e: Json) => [e.Values?.[0]?.Value, e]));
      mFilter.Elements = [...measures.map((m) => keep.get(m.id) ?? op(m.id)), ...keptVariances.map((id) => keep.get(id) ?? op(id))];
    }
  }
  const ext = (viz.initialUQMExternalState ??= {});
  if (measures.length) {
    ext.usedMeasures = measures.map((m) => sourceOf(ctx, m));
    // a variance also needs its base measure in the query, even when only the reference is plotted
    for (const v of viz.variances ?? []) {
      const base = v.base?.measureId;
      if (base && !ext.usedMeasures.includes(base)) ext.usedMeasures.push(base);
    }
  }
  const used = (ext.usedDimensions ??= {});
  // keep existing entries: they carry the hierarchy ({"hierarchyId":"H_KAT"})
  const prev: string[] = [...(used.rowAxis ?? []), ...(used.columnAxis ?? [])];
  const entry = (d: string) => {
    const plain = sourceOf(ctx, { kind: "dimension", id: d });
    return prev.find((s) => s === plain || s.startsWith(plain.slice(0, -1) + ",")) ?? plain;
  };
  used.rowAxis = layout.Rows.map(entry);
  used.columnAxis = layout.Columns.map(entry);
}

/** measure/calculation behind an entity id ([{"calculationId":…}] or […{"measureId":…}]) as shown to the user */
function refLabel(ctx: Ctx, ref: string): string {
  const it = parseSource(ref);
  return it ? label(ctx, it) : ref;
}

/** measure to rank/sort by: given name, else the first plotted measure */
function measureItem(ctx: Ctx, by: string | undefined): Item {
  if (by) return resolve(ctx, by, true);
  const role = FEEDS[ctx.viz.type];
  const first = ctx.viz.bindings.find((b: Json) => b.feed === role?.measures)?.source?.map(parseSource).find(Boolean);
  if (!first) throw new Error("The chart plots no measure to sort or rank by — pass 'by'");
  return first;
}

/**
 * Sort by a measure (recorded 2026-11-09, Sort → measure → Highest to Lowest): SortRepo element on the query,
 * sorts[] in the external state, isDynamicSecondaryMeasureSort on the chart.
 */
function setSort(ctx: Ctx, sort: ChartSpec["sort"]): string {
  const { viz } = ctx;
  const q = viz.ffQuery;
  const ext = (viz.initialUQMExternalState ??= {});
  q.SortRepo ??= { CType: "Sorting", Elements: [] };
  if (!sort) {
    q.SortRepo.Elements = [];
    ext.sorts = [];
    delete viz.isDynamicSecondaryMeasureSort;
    return "sort: none";
  }
  const it = measureItem(ctx, sort.by);
  const ref = sourceOf(ctx, it);
  q.SortRepo.Elements = [
    {
      CType: "SortOperation",
      Collator: { CaseSensitive: false, Locale: null },
      Direction: sort.direction === "asc" ? "Asc" : "Desc",
      PreserveGrouping: false,
      SortTuple: [{ FieldName: "[Measures].[Measures]", Value: it.id }],
      SortType: "Datacell",
    },
  ];
  ext.sorts = [{ id: ref, direction: sort.direction === "asc" ? "ASCENDING" : "DESCENDING", breakGrouping: true, isSortByMeasure: true, type: "DataCellValue" }];
  viz.isDynamicSecondaryMeasureSort = { [ref]: true };
  return `sort: ${label(ctx, it)} ${sort.direction}`;
}

/**
 * Top/Bottom N (recorded 2026-11-09, Rank → All Dimensions → Top 5): RANKING_CONDITION in the query's
 * ConditionsRepo, ranks[] in the external state, others below; the column subset widens to 10000.
 */
function setTop(ctx: Ctx, top: ChartSpec["top"]): string {
  const { viz } = ctx;
  const q = viz.ffQuery;
  const ext = (viz.initialUQMExternalState ??= {});
  if (!top) {
    if (q.ConditionsRepo?.Elements) q.ConditionsRepo.Elements = q.ConditionsRepo.Elements.filter((c: Json) => c.Name !== "RANKING_CONDITION");
    ext.ranks = [];
    delete ext.hadRankConditions;
    return "top: none";
  }
  if (!Number.isInteger(top.n) || top.n < 1) throw new Error("top.n must be a whole number ≥ 1");
  const it = measureItem(ctx, top.by);
  const role = FEEDS[viz.type];
  const dim =
    top.dimension ??
    viz.bindings.find((b: Json) => b.feed === role?.dimensions)?.source?.map(parseSource).find((x: Item | undefined) => x?.kind === "dimension")?.id;
  if (!dim) throw new Error("No dimension to rank — pass top.dimension");
  if (!ctx.dims.has(dim)) throw new Error(`Unknown dimension '${dim}'`);
  const dimRef = JSON.stringify([{ datasetId: ctx.datasetId }, { dimensionId: dim }]);
  const cond = {
    Active: true,
    AfterVisibilityFilter: true,
    CType: "Condition",
    EvaluateOnDimensions: "givenList",
    EvaluateOnDimensionsList: [dim],
    IsBackendCondition: false,
    Name: "RANKING_CONDITION",
    Threshold: [{ CType: "ConditionThreshold", Comparison: top.bottom ? "BOTTOM_N" : "TOP_N", Low: top.n, MeasureCoordinate: [{ DimensionName: "CustomDimension1", MemberName: it.id }] }],
  };
  q.ConditionsRepo = { CType: "ConditionsManager", Elements: [...(q.ConditionsRepo?.Elements ?? []).filter((c: Json) => c.Name !== "RANKING_CONDITION"), cond] };
  if (q.SubSetDescription) q.SubSetDescription.ColumnTo = Math.max(q.SubSetDescription.ColumnTo ?? 0, 10000);
  ext.ranks = [{ primaryMeasureId: sourceOf(ctx, it), direction: top.bottom ? "ASCENDING" : "DESCENDING", limit: top.n, rankDimensions: [dimRef] }];
  ((ext.othersOptions ??= { isOthersDetailsChecked: false, isOthersDetailsAvailable: false, othersAlignment: {} }).othersAlignment ??= {})[dimRef] = "BOTTOM";
  ext.hadRankConditions = true;
  viz.groupRemainingInfos ??= [];
  return `${top.bottom ? "bottom" : "top"} ${top.n} ${dim} by ${label(ctx, it)}`;
}

/** Bar/column orientation (recorded 2026-11-09, Builder → Chart Orientation). */
function setOrientation(ctx: Ctx, o: "horizontal" | "vertical"): string {
  const { viz } = ctx;
  if (viz.type !== "barcolumn" && viz.type !== "stackedbar") throw new Error(`Orientation applies to bar/column charts, not ${viz.type}`);
  ((viz.properties ??= {}).general ??= {}).inverted = o === "horizontal";
  const up = ((viz.userPreferences ??= {}).general ??= {});
  up.orientation = o;
  (up.label ??= {}).disableDiagonal = o === "vertical";
  return `orientation: ${o}`;
}
