/**
 * Formatting of chart/KPI widgets (vizDefinition in the page widget registry): title, subtitle, number scale, decimals.
 * Recorded from the styling panel: htmlTitle/htmlSubtitle + headerProperties flags; userDefinedNumberScales
 * ({valueAxis} for axis charts, {measureSelections} for numeric points) and userDefinedDecimalFormat.
 */

import { storyEntity, outlineNames } from "./content.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export type Scale = "Default" | "Unformatted" | "Thousand" | "Million" | "Billion" | "Auto-Formatted";

/**
 * Stored value per UI label (recorded from the styling panel). "Default" is no entry at all;
 * any other unknown text is rendered literally as the unit ("49.1 Unformatted"). undefined = remove.
 */
const SCALE_KEY: Record<Scale, string | undefined> = {
  Default: undefined,
  Unformatted: "",
  Thousand: "Thousand",
  Million: "Million",
  Billion: "Billion",
  "Auto-Formatted": "auto",
};

/**
 * Scale for one KPI/chart: its own value, else Default for percentages (name/caption with %, PCT, PERCENT — a
 * margin of 49 % must not become "0.0 Million"), else the dashboard-wide scale.
 */
export function scaleFor(item: { measure: string; label?: string; scale?: Scale }, global: Scale, caption?: string): Scale {
  if (item.scale) return item.scale;
  return [item.measure, item.label, caption].some((t) => t && /%|PCT|PERCENT|PROZENT/i.test(t)) ? "Default" : global;
}

export interface VizFormat {
  title?: string;
  subtitle?: string;
  scale?: Scale;
  decimals?: number;
  /** tables: where scale and currency are shown — column/row header or every cell (SAC default for calculations) */
  unitIn?: "column" | "row" | "cells" | "none";
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const html = (t: string) => `<p><span>${esc(t)}</span></p>`;

export function findRegistryWidget(content: Json, outlineName: string): Json {
  const hit = [...outlineNames(content).entries()].find(([, n]) => n.name === outlineName);
  if (!hit) throw new Error(`No widget named '${outlineName}'`);
  for (const page of storyEntity(content).data.pages) {
    const w = page.content?.widgets?.find((x: Json) => x.id === hit[0]);
    if (w) return w;
  }
  throw new Error(`Widget '${outlineName}' not found on any page`);
}

/** Measure entity ids used by the widget ([{"datasetId":…},{"dimensionId":"CustomDimension1"},{"measureId":…}]). */
function measureIds(viz: Json): string[] {
  const text = JSON.stringify(viz);
  const re = /\[\{\\"datasetId\\":\\"([^"\\]+)\\"\},\{\\"dimensionId\\":\\"CustomDimension1\\"\},\{\\"measureId\\":\\"([^"\\]+)\\"\}\]/g;
  const ids = new Set<string>();
  for (const m of text.matchAll(re)) ids.add(JSON.stringify([{ datasetId: m[1] }, { dimensionId: "CustomDimension1" }, { measureId: m[2] }]));
  return [...ids];
}

export function formatViz(content: Json, outlineName: string, f: VizFormat) {
  const w = findRegistryWidget(content, outlineName);
  const viz = w.definition?.vizDefinition;
  if (!viz) {
    // tables: number format, unit position and the table's own title (dataRegion.title/titleChunks/titleDom, shown via
    // showTitle/showTitleText — T15: a title used to reject the whole call)
    formatTableNumbers(content, outlineName, undefined, f);
    if (f.unitIn) setTableUnitPosition(content, outlineName, f.unitIn);
    if (f.title !== undefined) {
      const { region } = tableRegion(content, outlineName);
      if (!region) throw new Error(`'${outlineName}' is neither a chart nor a table`);
      Object.assign(region, { title: f.title, titleChunks: [{ type: "string", text: f.title }], titleDom: esc(f.title), showTitle: true, showTitleText: true });
    }
    return;
  }
  viz.headerProperties ??= { isTitleExpanded: true };
  if (f.title !== undefined) {
    viz.htmlTitle = html(f.title);
    viz.headerProperties.hasUserModifiedTitle = true;
  }
  if (f.subtitle !== undefined) {
    viz.htmlSubtitle = html(f.subtitle);
    viz.subtitle = f.subtitle;
    viz.headerProperties.hasUserModifiedSubtitle = true;
  }
  const label = (((viz.userPreferences ??= {}).general ??= {}).label ??= {});
  // charts honour the per-measure entries, KPIs the "all" entry — write both like the styling panel does
  const ids = [...measureIds(viz), "all"];
  // axis charts (bar, line, …) read valueAxis; numeric points read measureSelections
  if (f.scale) {
    const key = SCALE_KEY[f.scale];
    if (key === undefined) delete label.userDefinedNumberScales;
    // Auto-Formatted (recorded 2026-11-11): axis charts take valueAxis "auto" alone — per-measure "auto" entries read as
    // Unformatted there; numeric points read the per-measure entries
    else if (key === "auto" && viz.type !== "metric") label.userDefinedNumberScales = { valueAxis: "auto" };
    else
      label.userDefinedNumberScales = {
        // the styling panel writes valueAxis only for the fixed scales
        ...(key && key !== "auto" ? { valueAxis: key } : {}),
        measureSelections: ids.map((id) => ({ id, scale: key, showCurrencyUnit: true, showScale: true })),
      };
  }
  if (f.decimals !== undefined) {
    const dec = { measureSelections: ids.map((id) => ({ id, decimalPlaces: f.decimals })) };
    label.userDefinedDecimalFormat = dec;
    ((viz.properties ??= {}).general ??= {}).userDefinedDecimalFormat = structuredClone(dec);
  }
}

/**
 * Minimal look: no generic widget information, only the content.
 *   charts/KPIs: subtitle (unit/scale line) hidden — errors and warnings still show; KPIs without measure label
 *   tables:      header area (title, subtitle, details) and dimension headers hidden
 * Recorded from Show/Hide in the story editor.
 */
export function applyMinimalStyle(content: Json, outlineName: string) {
  const w = findRegistryWidget(content, outlineName);
  const viz = w.definition?.vizDefinition;
  if (viz) {
    ((viz.userPreferences ??= {}).subtitle ??= {}).visible = false;
    // numeric point: no measure label under the value (Show/Hide → Primary Value Labels)
    if (viz.type === "metric") (((viz.properties ??= {}).primaryDatapoint ??= {}).categoryAxis ??= {}).visible = false;
    return;
  }
  const entity = content.entities.find((e: Json) => e?.id === w.definition?.entityId);
  const regions = (entity?.data?.content?.segments ?? []).map((s: Json) => s?.dataRegion).filter(Boolean);
  if (!regions.length) throw new Error(`'${outlineName}' is neither a chart nor a table`);
  for (const r of regions) Object.assign(r, { showTitle: false, showTitleText: false, showSubtitle: false, showDetails: false, showDimensionHeaders: false });
}

/**
 * Number scale and decimals of a table, per measure. Recorded from Styling → Data cell → Number Format:
 * a style in the table's styleLib ({number: {scale, decimalPlaces}}) referenced from
 * dataRegion.styles with the measure as member context. The styleHashMap entry only deduplicates styles.
 */
export function formatTableNumbers(content: Json, outlineName: string, measures: string[] | undefined, f: { scale?: Scale; decimals?: number }) {
  const w = findRegistryWidget(content, outlineName);
  const tableContent = content.entities.find((e: Json) => e?.id === w.definition?.entityId)?.data?.content;
  const region = tableContent?.segments?.find((s: Json) => s?.dataRegion)?.dataRegion;
  if (!region) throw new Error(`'${outlineName}' is not a table`);
  // default: the measures the table shows; percentages keep their own scale
  const calcName = new Map(((content.entities.find((e: Json) => e.type === "calculation")?.entities ?? []) as Json[]).map((c) => [c.id?.id, String(c.name ?? "")]));
  const shown: string[] = (region.initialUQMExternalState?.usedMeasures ?? []).map((m: string) => {
    const p = JSON.parse(m);
    return p.find((x: Json) => x.calculationId)?.calculationId ?? p.find((x: Json) => x.measureId)?.measureId;
  });
  const all: string[] = shown.length
    ? shown
    : (JSON.parse(region.ffQuery ?? "{}").DimensionsRepo?.Elements?.find((e: Json) => e?.Name === "CustomDimension1")?.OrderedStructureMemberNames ?? []);
  const targets: string[] = measures ?? all;
  const isPercent = (m: string) => /%|PCT|PERCENT|PROZENT/i.test(`${m} ${calcName.get(m) ?? ""}`);
  // tables call Auto-Formatted "Dynamic" (recorded 2026-11-11); "auto" would read as Default there
  const tableScale = f.scale === undefined ? undefined : f.scale === "Auto-Formatted" ? "Dynamic" : SCALE_KEY[f.scale];
  if (tableScale === undefined && f.decimals === undefined) return;
  const lib = (tableContent.styleLib ??= { key: `styleLib_${Date.now()}`, syncUpdateTime: Date.now(), stylesMeta: {} });
  const meta = lib.stylesMeta;
  meta.stylesKeyHashMap ??= {};
  meta.styleHashMap ??= {};
  lib.styles ??= [];
  region.styles ??= [];
  for (const measure of targets) {
    // a share in % keeps its scale when no measures were named
    const scale = !measures && isPercent(measure) ? undefined : tableScale;
    if (scale === undefined && f.decimals === undefined) continue;
    // one style per measure: replace an earlier one written for the same measure
    const old = region.styles.find((s: Json) => s?.memberContext?.CustomDimension1?.id === measure && Object.keys(s.memberContext).length === 1);
    const style: Json = old ? lib.styles.find((s: Json) => s.key === old.styleKey) : undefined;
    const number = {
      scale: scale ?? null, scaleFormat: null, showSignAs: null, arrowPosition: null, scaleChildren: null,
      scaleFormatChildren: null, showSignAsChildren: null, arrowPositionChildren: null, decimalPlacesChildren: null,
      decimalPlaces: f.decimals ?? null,
    };
    if (style) {
      style.number ??= number;
      if (scale !== undefined) style.number.scale = scale;
      if (f.decimals !== undefined) style.number.decimalPlaces = f.decimals;
      // SAC looks styles up by hash: a changed style keeps showing the old format under its old hash
      const hash = String(javaHash(JSON.stringify({ number: style.number, measure })));
      const entry = meta.stylesKeyHashMap[style.key];
      if (entry && entry.hash !== hash) {
        if (meta.styleHashMap[entry.hash] === style.key) delete meta.styleHashMap[entry.hash];
        entry.hash = hash;
        meta.styleHashMap[hash] = style.key;
      }
      continue;
    }
    const key = `${Date.now()}${String(lib.styles.length).padStart(3, "0")}`;
    const hash = String(javaHash(JSON.stringify({ number, measure })));
    lib.styles.push({ key, wordWrap: false, isNone: false, number, border: { lineStyle: 1, type: [-1], width: 2 }, font: {} });
    meta.stylesKeyHashMap[key] = { index: lib.styles.length - 1, hash, refCount: 1 };
    meta.styleHashMap[hash] = key;
    region.styles.push({ memberContext: { CustomDimension1: { id: measure } }, styleKey: key });
  }
  lib.syncUpdateTime = Date.now();
}

function javaHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

const tableRegion = (content: Json, outlineName: string) => {
  const w = findRegistryWidget(content, outlineName);
  const tableContent = content.entities.find((e: Json) => e?.id === w.definition?.entityId)?.data?.content;
  return { tableContent, region: tableContent?.segments?.find((s: Json) => s?.dataRegion)?.dataRegion };
};

/** Where a table shows scale and currency (dataRegion.showScaleCurrencyOnColumn / OnRow / InCells). */
export function setTableUnitPosition(content: Json, outlineName: string, where: "column" | "row" | "cells" | "none") {
  const { region } = tableRegion(content, outlineName);
  if (!region) throw new Error(`'${outlineName}' is not a table`);
  region.showScaleCurrencyOnColumn = where === "column";
  region.showScaleCurrencyOnRow = where === "row";
  region.showScaleCurrencyInCells = where === "cells";
}

const SCALE_FROM_TABLE: Record<string, Scale> = { Dynamic: "Auto-Formatted", Thousand: "Thousand", Million: "Million", Billion: "Billion", "": "Unformatted" };

/**
 * After the measures of a table changed (sac_story_table measures), give the new measures the number format the table
 * had: the generator formats its measures (Auto-Formatted, 1 decimal) per measure; new ones showed raw values with
 * 2 decimals and "865,800.00" (T10/T11 task 10). Percentages keep their own scale, take the decimals.
 */
export function carryTableFormat(content: Json, outlineName: string): string[] {
  const { tableContent, region } = tableRegion(content, outlineName);
  if (!region?.styles?.length) return [];
  const lib = tableContent.styleLib;
  const numberOf = (key: string) => lib?.styles?.find((s: Json) => s.key === key)?.number;
  const styled = new Map<string, Json>();
  for (const s of region.styles) {
    const id = s?.memberContext?.CustomDimension1?.id;
    if (id && Object.keys(s.memberContext).length === 1 && numberOf(s.styleKey)) styled.set(id, numberOf(s.styleKey));
  }
  const shown: string[] = (region.initialUQMExternalState?.usedMeasures ?? []).map((m: string) => {
    const p = JSON.parse(m);
    return p.find((x: Json) => x.calculationId)?.calculationId ?? p.find((x: Json) => x.measureId)?.measureId;
  });
  const missing = shown.filter((m) => !styled.has(m));
  if (!missing.length) return [];
  // pattern: a format with a scale (absolute values), else any
  const pattern = [...styled.values()].find((n) => n.scale !== null && n.scale !== undefined) ?? [...styled.values()][0];
  const scale = pattern.scale === null || pattern.scale === undefined ? undefined : SCALE_FROM_TABLE[pattern.scale];
  const decimals = pattern.decimalPlaces ?? undefined;
  if (scale === undefined && decimals === undefined) return [];
  const calcName = new Map(((content.entities.find((e: Json) => e.type === "calculation")?.entities ?? []) as Json[]).map((c) => [c.id?.id, String(c.name ?? "")]));
  const isPercent = (m: string) => /%|PCT|PERCENT|PROZENT/i.test(`${m} ${calcName.get(m) ?? ""}`);
  const pct = missing.filter(isPercent);
  const abs = missing.filter((m) => !isPercent(m));
  if (abs.length) formatTableNumbers(content, outlineName, abs, { scale, decimals });
  if (pct.length && decimals !== undefined) formatTableNumbers(content, outlineName, pct, { decimals });
  return missing.map((m) => calcName.get(m) || m);
}
