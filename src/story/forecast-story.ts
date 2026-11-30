/**
 * Planning story with forecast layouts, generated from a recorded story (templates/planning_forecast_story.json,
 * built in the SAC editor on MCP_SP_DEMOCOOKIE and stored without query caches):
 *
 *   header composite (title) · filter bar with the calculation input control CIC_PLANVERSION
 *   card 1  Forecast layout, months: Actual up to today (cut-over), plan version up to year end, sum of the year
 *   card 2  Forecast layout, quarters + 1 year look-ahead: the current year's quarters hidden (date-only hidden
 *           tuples), so only "<year> (actual + plan)" and the next year's quarters (expanded) remain
 *
 * Both tables take Look Ahead On from CIC_PLANVERSION; Actual stays fixed. The recorded story is re-targeted by text
 * substitution: model, data source, rows dimension, measure, titles and years (relative to the recorded year).
 * Seamless planning models only for now (the recorded data source is a Datasphere one).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dirOf } from "../paths.js";
import { substitute } from "./fragments.js";
import type { PlanningModel } from "./planwrite.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const TEMPLATE = resolve(dirOf(import.meta.url), "..", "..", "templates", "planning_forecast_story.json");

/** Shift years that stand in date member ids, captions and names (never inside hex ids or timestamps). */
function shiftYears(text: string, delta: number): string {
  if (!delta) return text;
  return text.replace(/(?<![0-9A-Fa-f-])(20\d\d)(?=\d{0,2}[\]\)\s_"\\,.])/g, (y) => String(Number(y) + delta));
}

/**
 * Queries list every model dimension (and attribute) on the Free axis. After re-targeting, the recorded rows dimension
 * may now collide with a dimension already listed there, or a dimension of the recorded model may not exist in the
 * target model — either makes the query invalid (e.g. the version control shows "no longer usable").
 */
function normalizeAxes(node: Json, dims: Set<string>): Json {
  if (typeof node === "string") {
    if (!node.includes("OrderedDimensionNames")) return node;
    try {
      return JSON.stringify(normalizeAxes(JSON.parse(node), dims));
    } catch {
      return node;
    }
  }
  if (Array.isArray(node)) return node.map((n) => normalizeAxes(n, dims));
  if (!node || typeof node !== "object") return node;
  for (const k of Object.keys(node)) node[k] = normalizeAxes(node[k], dims);
  if (Array.isArray(node.AxesLayout)) {
    const placed = new Set(node.AxesLayout.filter((a: Json) => a.Axis !== "Free").flatMap((a: Json) => a.OrderedDimensionNames ?? []));
    const known = (n: string) => n.startsWith("$$") || n.startsWith("CustomDimension") || dims.has(n.split(".")[0]);
    for (const a of node.AxesLayout)
      if (a.Axis === "Free" && Array.isArray(a.OrderedDimensionNames)) {
        const free = [...new Set<string>(a.OrderedDimensionNames)].filter((n) => known(n) && !placed.has(n));
        // dimensions of the target model that no axis mentions any more (e.g. the recorded rows dimension's partner)
        const missing = [...dims].filter((d) => !placed.has(d) && !free.includes(d) && free.some((n) => n.startsWith(`${d}.`) || dims.has(n)));
        a.OrderedDimensionNames = [...missing, ...free];
      }
  }
  return node;
}

export function buildForecastStoryContent(opts: {
  model: PlanningModel;
  title: string;
  rowDimension: string;
  measure: string;
  year?: number;
  /** version shown after the cut-over and in the version control by default (recorded: Plan) */
  version?: string;
  /** parent-child hierarchy of the rows dimension: tables show its nodes, expanded (e.g. Europe > Germany) */
  hierarchy?: string;
  /** rows the tables must show without inner scrolling (members incl. nodes); recorded cards fit 3 */
  rows?: number;
  /** one table: this year and next year by month (a forecast layout has one granularity, so no month/quarter mix) */
  single?: boolean;
  /** texts in the story (card titles, sum column, version control); default en */
  language?: "en" | "de";
}): { content: Json; cards: string[]; tables: string[] } {
  const { recorded: r, content } = JSON.parse(readFileSync(TEMPLATE, "utf8"));
  const m = opts.model;
  if (!m.dataSource?.System) throw new Error(`'${m.name}' is not a Seamless planning model — this story type is recorded on Seamless planning only`);
  if (m.timeDimension !== "Date") throw new Error(`Time dimension of '${m.name}' is '${m.timeDimension}', the recorded story needs 'Date'`);
  if (!m.dimensions.some((d) => d.name === "Version")) throw new Error(`'${m.name}' has no Version dimension`);
  const dim = m.dimensions.find((d) => d.name === opts.rowDimension || d.description === opts.rowDimension);
  if (!dim) throw new Error(`Dimension '${opts.rowDimension}' not found. Available: ${m.dimensions.map((d) => d.name).join(", ")}`);
  const meas = m.measures.find((x) => x.name === opts.measure || x.description === opts.measure);
  if (!meas) throw new Error(`Measure '${opts.measure}' not found. Available: ${m.measures.map((x) => x.name).join(", ")}`);

  const year = opts.year ?? new Date().getFullYear();
  const delta = year - r.year;
  const vName = (opts.version ?? "Plan").replace(/^public\./i, "");
  const en = (opts.language ?? "en") === "en";
  const cardMonths = opts.single
    ? en
      ? `Rolling Forecast ${year}–${year + 1}: Actual to date, ${vName} after`
      : `Rolling Forecast ${year}–${year + 1}: Ist bis heute, danach ${vName}`
    : en
      ? `Forecast ${year}: Actual to date, ${vName} to year end`
      : `Forecast ${year} – Ist bis heute, ${vName} bis Jahresende`;
  const cardQuarters = en ? `Planning ${year + 1}: quarters` : `Planung ${year + 1} – Quartale`;
  const sumCaption = en ? `${year} (Actual + ${vName})` : `${year} (Ist + ${vName})`;
  const versionLabel = en ? "Version" : "Planversion";
  const shifted = (s: string) => shiftYears(s, delta);

  let text = shiftYears(JSON.stringify(content), delta);
  text = substitute(text, [
    [r.objectName, m.dataSource.ObjectName],
    [r.cubeId, m.cubeId],
    [r.schema, m.dataSource.SchemaName],
    [r.system, m.dataSource.System],
    [r.modelDescription, m.description || m.name],
    [r.storyName, opts.title],
    [r.title, opts.title],
    [shifted(r.cardMonths), cardMonths],
    [shifted(r.cardMonthsStem), "FORECAST_LAUFENDES_JAHR"],
    [shifted(r.cardQuarters), cardQuarters],
    [shifted(r.cardQuartersStem), "PLANUNG_FOLGEJAHR"],
    [shifted(r.sumCaption), sumCaption],
    [r.measureCaption, meas.description || meas.name],
    [r.rowDimensionCaption, dim.description || dim.name],
    [`"${r.model}"`, `"${m.name}"`],
    [`\\"${r.model}\\"`, `\\"${m.name}\\"`],
    // names inside InA JSON strings and member keys: "Cookie", Cookie.ID, [Cookie]
    [`"${r.rowDimension}"`, `"${dim.name}"`],
    [`\\"${r.rowDimension}\\"`, `\\"${dim.name}\\"`],
    [`${r.rowDimension}.`, `${dim.name}.`],
    [`[${r.rowDimension}]`, `[${dim.name}]`],
    [`"${r.measure}"`, `"${meas.name}"`],
    [`\\"${r.measure}\\"`, `\\"${meas.name}\\"`],
  ]);
  // default version of the version control and the tables (recorded: public.Plan)
  if (vName !== "Plan") {
    text = text.split("public.Plan").join(`public.${vName}`);
    // the version control also stores the member's caption ("Plan") — otherwise it keeps showing "Plan" (T14)
    text = text.replace(/(\\?"(?:caption|displayCaption|desc)\\?":\s*\\?")Plan(\\?")/g, `$1${vName}$2`);
    text = text.split("Planversion (Plan)").join(`Planversion (${vName})`);
  }
  // caption of the version control (calculation input control)
  if (versionLabel !== "Planversion") text = text.split("Planversion").join(versionLabel);
  const out = normalizeAxes(JSON.parse(text), new Set(m.dimensions.map((d) => d.name)));
  if (opts.single) lookAheadNextYear(out, "Date.CALMONTH");
  if (opts.hierarchy) setRowHierarchy(out, dim.name, opts.hierarchy);
  if (opts.rows && opts.rows > 3) growCards(out, (opts.rows - 3) * ROW_HEIGHT);
  return {
    content: out,
    cards: [`PA_CARD_FORECAST_LAUFENDES_JAHR_001`, `PA_CARD_PLANUNG_FOLGEJAHR_001`],
    tables: [`TA_FORECAST_${year}_001`, `TA_PLAN_${year + 1}_001`],
  };
}

/**
 * Forecast layouts with this granularity also cover next year (Forecast layout → Look Ahead + 1 year). SAC shows next
 * year as one collapsed year column after this year's months (expandable to quarters by the user). Tested 2026-11-29:
 * expanding it up front (drill operation as in the recorded quarter table) gives 18 columns, too many to read at 1600 px.
 */
function lookAheadNextYear(content: Json, granularity: string) {
  for (const e of content.entities ?? [])
    for (const seg of e?.data?.content?.segments ?? []) {
      const f = seg?.dataRegion?.forecastLayout;
      if (f?.granularity !== granularity) continue;
      f.lookAheadAdditionalValue = 1;
      f.lookAheadAdditionalGranularity = "Date.YEAR";
      // 12 months + next year + sum: too wide for Auto Resize (no horizontal scrolling — columns were cut).
      // Styling → Column Width → Manual Resize (recorded 2026-11-29): the widget's theme override responsiveness: false,
      // the widths in content.userDefinedColumnWidths (+ the grid's column sizes, which the recording changed as well)
      const width = (index: number) => (index === 0 ? 150 : SINGLE_COLUMN_WIDTH);
      e.data.content.userDefinedColumnWidths = Array.from({ length: 40 }, (_, index) => ({ index, size: width(index) }));
      e.data.content.columns = Array.from({ length: 40 }, (_, index) => ({ size: width(index) }));
      const story = content.entities.find((x: Json) => x?.type === "story")?.data;
      for (const page of story?.pages ?? [])
        for (const w of page?.content?.widgets ?? [])
          if (w?.definition?.entityId === e.id) w.definition.themeOverrideSettings = { ...(w.definition.themeOverrideSettings ?? {}), responsiveness: false };
    }
}

/** column width of the single table: 12 months + next year + sum (100 px) and the row header (150 px, hierarchy indent) fit at 1600 px */
const SINGLE_COLUMN_WIDTH = 100;

const ROW_HEIGHT = 35;
const TABLE_HIERARCHY_AS_TREE = true;

/** Tables of the story: rows dimension on its hierarchy, all levels expanded (like Hierarchy → Expand All). */
function setRowHierarchy(content: Json, dim: string, hierarchy: string) {
  for (const e of content.entities ?? []) {
    for (const seg of e?.data?.content?.segments ?? []) {
      const region = seg?.dataRegion;
      if (!region?.ffQuery) continue;
      const q = JSON.parse(region.ffQuery);
      const el = q.DimensionsRepo?.Elements?.find((x: Json) => x.Name === dim);
      if (!el) continue;
      const level = 1;
      // tables (2026-11-29): nodes with their members, expanded two levels (Europe > Germany …) — the chart
      // pattern below (leaf level with parents in the external state) showed leaves only plus a "Member ID" column
      el.HierarchyRepo = { ...(el.HierarchyRepo ?? {}), CType: "Hierarchy", ExpandBottomUp: false, HierarchyActive: true, HierarchyName: hierarchy, Name: hierarchy, InitialDrillLevel: 2, SelectorInitialDrillLevel: 0 };
      // with an active hierarchy the ID field becomes an own "Member ID" column — the tree shows the descriptions
      if (TABLE_HIERARCHY_AS_TREE) el.ResultSetFields = [];
      region.ffQuery = JSON.stringify(q);
      if (TABLE_HIERARCHY_AS_TREE) continue;
      // like charts (recorded from a demo story): the leaf level with its parents shown, in the widget's external state
      const datasetId = region.dataSource?.queryId ?? e.data.content.dataSource?.queryId;
      const isDim = (s: unknown) => typeof s === "string" && s.includes(`{"dimensionId":"${dim}"}`);
      const ent = JSON.stringify([{ datasetId }, { dimensionId: dim }, { hierarchyId: hierarchy }]);
      for (const ext of [region.initialUQMExternalState, e.data.content.initialUQMExternalState].filter(Boolean)) {
        const levels: Json[] = (ext.hierarchyLevels ??= []);
        const entry = { dimensionId: ent, level, includeParents: true, isDefaultLevel: false };
        const li = levels.findIndex((x) => isDim(x.dimensionId));
        if (li >= 0) levels[li] = entry;
        else levels.push(entry);
        const hopts: Json[] = (ext.hierarchyOptions ??= []);
        const oi = hopts.findIndex((x) => isDim(x.entityId));
        if (oi >= 0) hopts[oi].entityId = ent;
        else hopts.push({ entityId: ent, showLeavesOnly: false });
        const used = ext.usedDimensions ?? {};
        for (const k of Object.keys(used)) if (Array.isArray(used[k])) used[k] = used[k].map((x: string) => (isDim(x) ? ent : x));
      }
    }
  }
}

/**
 * Make the recorded cards taller by `delta` px so every row fits (the recording shows 3 rows and scrolls inside;
 * T13 dress rehearsal: 3 of 5 stores visible). Card 1: holder 340 / card 330 / table 264; card 2: 300 / 290 / 224,
 * card 2 holder starts at y 340.
 */
function growCards(content: Json, delta: number) {
  const story = content.entities?.find((e: Json) => e?.type === "story")?.data;
  const walk = (o: Json) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== "object") return;
    if (o.sectionId && o.definition) {
      const d = o.definition;
      const w = o.widgets?.[0]?.definition;
      // the body flow panel (y 88, 680 px) holds both cards
      if (d.height === 680 && d.y === 88) {
        d.height += 2 * delta;
        if (w) w.height = (w.height ?? 680) + 2 * delta;
      }
      const grow = [340, 300, 330, 290, 264, 224].includes(d.height) && (d.width ?? 0) > 1000;
      if (grow) {
        if (d.height === 300 && d.y === 340) d.y += delta;
        d.height += delta;
        if (w) {
          w.height = (w.height ?? d.height - delta) + delta;
          if (w.dynamicLayout?.heightUnit === "pixel" && [340, 300].includes(w.dynamicLayout.height)) w.dynamicLayout.height += delta;
        }
      }
    }
    for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
  };
  walk(story?.pages);
}
