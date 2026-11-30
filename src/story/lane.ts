/**
 * Responsive lanes (gridlane): children sit on a grid of 36 columns; rows are 18 px (recorded in the SAC editor, T04_DASH_RESP
 * 2026-11-09: 3 rows = 50 px, 7 = 122, 14 = 248 → rows × 18 − 4 gap). The lane itself has a pixel height in its own
 * layout entry; content below it is cut off, so the lane has to grow with its children.
 */

import { outlineNames, storyEntity } from "./content.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export const LANE_COLUMNS = 36;
export const LANE_ROW_PX = 18;

export interface GridPos {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
}

interface Lane {
  name: string;
  /** the lane's own layout entry (pixel height) */
  entry: Json;
  /** sections of the lane's inner layout = its children */
  sections: Json[];
}

function layoutEntryOf(content: Json, widgetId: string): Json | undefined {
  for (const page of storyEntity(content).data.pages ?? [])
    for (const l of page?.content?.layouts ?? [])
      for (const s of l?.definition?.page?.sections ?? []) for (const w of s?.widgets ?? []) if (w?.widgetId === widgetId) return w.definition;
  return undefined;
}

function innerSections(content: Json, laneId: string): Json[] {
  for (const page of storyEntity(content).data.pages ?? []) {
    const reg = page?.content?.widgets?.find((w: Json) => w?.id === laneId);
    const layoutId = reg?.definition?.layoutIds?.[0];
    const layout = layoutId && page.content.layouts?.find((l: Json) => l?.id === layoutId);
    if (layout) return layout.definition?.page?.sections ?? [];
  }
  return [];
}

/** The lane a widget sits in (directly), if any. */
export function laneOf(content: Json, widgetId: string): Lane | undefined {
  for (const [id, n] of outlineNames(content)) {
    if (n.kind !== "gridlane") continue;
    const sections = innerSections(content, id);
    if (sections.some((s) => s?.widgets?.some((w: Json) => w?.widgetId === widgetId)))
      return { name: n.name, entry: layoutEntryOf(content, id), sections };
  }
  return undefined;
}

/** The lane with this outline name, if it is one. */
export function laneByName(content: Json, name: string): Lane | undefined {
  const hit = [...outlineNames(content).entries()].find(([, n]) => n.name === name && n.kind === "gridlane");
  return hit ? { name, entry: layoutEntryOf(content, hit[0]), sections: innerSections(content, hit[0]) } : undefined;
}

const dynOf = (s: Json): Json => s?.widgets?.[0]?.definition?.dynamicLayout;
const bottomOf = (d: Json) => (d?.top ?? 0) + (d?.height ?? 0);

/** First free row below all children of the lane. */
export function nextFreeRow(lane: Lane, except?: string): number {
  return Math.max(0, ...lane.sections.filter((s) => s?.widgets?.[0]?.widgetId !== except).map((s) => bottomOf(dynOf(s))));
}

/** Pixel size (e.g. of a fragment recorded on a canvas) → grid cells. */
export function pxToGrid(px: { width?: number; height?: number }, laneWidthPx = 1176): { width?: number; height?: number } {
  const colPx = laneWidthPx / LANE_COLUMNS;
  return {
    width: px.width === undefined ? undefined : Math.min(LANE_COLUMNS, Math.max(1, Math.round(px.width / colPx))),
    height: px.height === undefined ? undefined : Math.max(1, Math.round((px.height + 4) / LANE_ROW_PX)),
  };
}

const overlaps = (a: Json, b: Json) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/**
 * Place a lane child in grid units. With shift, children that would overlap move down (and push the ones below them),
 * so "put the table at the top" inserts a row instead of covering the KPIs.
 */
export function placeInLane(content: Json, lane: Lane, widgetId: string, pos: GridPos, shift = true): Json {
  const sec = lane.sections.find((s) => s?.widgets?.[0]?.widgetId === widgetId);
  if (!sec) throw new Error("Widget is not in the lane");
  const d = (sec.widgets[0].definition.dynamicLayout ??= {});
  for (const k of ["left", "top", "width", "height"] as const) if (pos[k] !== undefined) d[k] = pos[k];
  d.left ??= 0;
  d.top ??= nextFreeRow(lane, widgetId);
  d.width ??= LANE_COLUMNS;
  d.height ??= 14;
  if (d.width > LANE_COLUMNS) throw new Error(`A lane has ${LANE_COLUMNS} columns; width ${d.width} is too wide`);
  if (d.left + d.width > LANE_COLUMNS) throw new Error(`left ${d.left} + width ${d.width} exceeds the ${LANE_COLUMNS} columns of the lane`);
  Object.assign(d, { leftUnit: "grid", topUnit: "grid", widthUnit: "grid", heightUnit: "grid", rightUnit: "auto", bottomUnit: "auto" });
  delete d.right;
  delete d.bottom;
  delete d.minOccupiedWidth;
  delete d.minOccupiedHeight;
  const moved: string[] = [];
  if (shift) {
    const settled: Json[] = [d];
    const others = lane.sections.map(dynOf).filter((o) => o && o !== d).sort((a, b) => (a.top ?? 0) - (b.top ?? 0));
    for (const o of others) {
      let hit = settled.find((s) => overlaps(s, o));
      const before = o.top;
      while (hit) {
        o.top = hit.top + hit.height;
        hit = settled.find((s) => overlaps(s, o));
      }
      if (o.top !== before) moved.push(String(o.top));
      settled.push(o);
    }
  }
  fitLane(lane);
  return { left: d.left, top: d.top, width: d.width, height: d.height, unit: "grid", ...(moved.length ? { movedDown: moved.length } : {}) };
}

/** Grow the lane's pixel height so no child is cut off (never shrinks it). */
export function fitLane(lane: Lane): void {
  const d = lane.entry?.dynamicLayout;
  if (!d) return;
  const need = nextFreeRow(lane) * LANE_ROW_PX + 2 * LANE_ROW_PX;
  if (d.heightUnit === "pixel" && (d.height ?? 0) < need) {
    d.height = need;
    if (lane.entry.height !== undefined) lane.entry.height = Math.max(lane.entry.height, need);
  }
}
