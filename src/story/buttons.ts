/**
 * Buttons with an onClick script (fragment lifted from the Horizon template, made a plain text button in the
 * theme's lite style — clean, no frame until hover).
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { outlineNames } from "./content.js";
import { insertFragment, type Fragment, type Position } from "./fragments.js";
import { setEvent } from "./scripting.js";
import { dirOf } from "../paths.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const FRAGMENT = resolve(dirOf(import.meta.url), "..", "..", "templates", "fragments", "button.json");

export function addButton(
  content: Json,
  opts: { container: string; outlineName: string; text: string; position?: Position; onClick?: string },
): { widgetId: string } {
  const frag = JSON.parse(readFileSync(FRAGMENT, "utf8")) as Fragment;
  const none = { cubeId: "\u0000none", model: "\u0000none", space: "\u0000none", connection: "\u0000none" };
  const r = insertFragment(content, frag, { container: opts.container, outlineName: opts.outlineName, position: opts.position, model: none, dimensions: [], measures: [], allMeasures: [] });
  const id = [...outlineNames(content).entries()].find(([, n]) => n.name === opts.outlineName)?.[0];
  for (const page of content.entities.find((e: Json) => e?.type === "story").data.pages) {
    const reg = page?.content?.widgets?.find((w: Json) => w?.id === id);
    const entity = reg && content.entities.find((e: Json) => e?.id === reg.definition?.entityId);
    if (entity?.data) Object.assign(entity.data, { text: opts.text });
  }
  if (opts.onClick) setEvent(content, opts.outlineName, "onClick", opts.onClick);
  return r;
}

const STARTER = resolve(dirOf(import.meta.url), "..", "..", "templates", "fragments", "dataaction_starter.json");

/**
 * Data Action Starter (planningSequenceTrigger, recorded 2026-11-14 from Insert → Starters): a button that runs a data
 * action; SAC asks for the target version and the data action's own prompts when it is clicked. Results stay
 * unpublished unless autoPublish.
 */
export function addDataActionStarter(
  content: Json,
  opts: { container: string; outlineName: string; label: string; dataActionId: string; tenantPackage: string; description?: string; position?: Position; autoPublish?: boolean },
): { widgetId: string } {
  const frag = JSON.parse(readFileSync(STARTER, "utf8")) as Fragment;
  const none = { cubeId: "\u0000none", model: "\u0000none", space: "\u0000none", connection: "\u0000none" };
  const r = insertFragment(content, frag, { container: opts.container, outlineName: opts.outlineName, position: opts.position, model: none, dimensions: [], measures: [], allMeasures: [] });
  const id = [...outlineNames(content).entries()].find(([, n]) => n.name === opts.outlineName)?.[0];
  for (const page of content.entities.find((e: Json) => e?.type === "story").data.pages) {
    const reg = page?.content?.widgets?.find((w: Json) => w?.id === id);
    const entity = reg && content.entities.find((e: Json) => e?.id === reg.definition?.entityId);
    const m = entity?.data?.model;
    if (!m) continue;
    m.triggerName = opts.label;
    m.triggerDescription = opts.description ?? "";
    m.planningSequenceId = `PLANNINGSEQUENCE:${opts.dataActionId.includes(":") ? opts.dataActionId : `${opts.tenantPackage}:${opts.dataActionId}`}`;
    m.executionSettings.autoPublish.enabled = Boolean(opts.autoPublish);
    m.parameters = [];
  }
  // canvas pages hold free widgets in sections ({x, y, width, height}); place the section where asked
  const pos = opts.position ?? {};
  const walk = (o: Json) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === "object") {
      if (o.sectionId && Array.isArray(o.widgets) && o.widgets.some((w: Json) => w?.widgetId === id)) {
        const d = (o.definition ??= {});
        if (pos.left !== undefined) d.x = pos.left;
        if (pos.top !== undefined) d.y = pos.top;
        if (pos.width !== undefined) d.width = pos.width;
        if (pos.height !== undefined) d.height = pos.height;
        for (const w of o.widgets) if (w?.widgetId === id) Object.assign((w.definition ??= {}), { x: 0, y: 0, ...(pos.width ? { width: pos.width } : {}), ...(pos.height ? { height: pos.height } : {}) });
        return;
      }
      for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
    }
  };
  walk(content.entities.find((e: Json) => e?.type === "story").data.pages);
  return r;
}

// ── Planning controls: dropdown, radio button group, slider, input field (recorded 2026-11-30) ──

const CONTROL_FRAGMENTS = { dropdown: "dropdown.json", radio: "radio_group.json", slider: "slider.json", input: "input_field.json" } as const;
export type ControlType = keyof typeof CONTROL_FRAGMENTS;

export interface ControlSpec {
  type: ControlType;
  container: string;
  outlineName: string;
  position?: Position;
  /** dropdown / radio: entries; the first selected one (or the first) is preselected */
  items?: { key: string; text?: string }[];
  selected?: string;
  /** slider */
  min?: number;
  max?: number;
  step?: number;
  value?: number;
  /** input field: hint text */
  placeholder?: string;
  /** script for onSelect (dropdown, radio) or onChange (slider, input field) */
  onChange?: string;
}

export function addControl(content: Json, spec: ControlSpec): { widgetId: string; event?: string } {
  const frag = JSON.parse(readFileSync(resolve(dirOf(import.meta.url), "..", "..", "templates", "fragments", CONTROL_FRAGMENTS[spec.type]), "utf8")) as Fragment;
  // recorded on a canvas card without a dynamic layout, so a requested position was ignored: give the widget one
  // (as the button fragment has) — insertFragment then places it in pixels inside panels and flow panels
  const w0 = (frag.parts.section as Json).widgets?.[0]?.definition;
  const dim = (frag.parts.registry as Json).dimension ?? {};
  if (w0 && !w0.dynamicLayout)
    w0.dynamicLayout = { left: 0, top: 0, width: dim.width ?? w0.width, height: dim.height ?? w0.height, leftUnit: "pixel", topUnit: "pixel", widthUnit: "pixel", heightUnit: "pixel", rightUnit: "auto", bottomUnit: "auto", minWidth: 16, minHeight: 16, fixedHeight: false, fixedWidth: false };
  const none = { cubeId: "\u0000none", model: "\u0000none", space: "\u0000none", connection: "\u0000none" };
  const r = insertFragment(content, frag, { container: spec.container, outlineName: spec.outlineName, position: spec.position, model: none, dimensions: [], measures: [], allMeasures: [] });
  const id = [...outlineNames(content).entries()].find(([, n]) => n.name === spec.outlineName)?.[0];
  let data: Json | undefined;
  for (const page of content.entities.find((e: Json) => e?.type === "story").data.pages) {
    const reg = page?.content?.widgets?.find((w: Json) => w?.id === id);
    const entity = reg && content.entities.find((e: Json) => e?.id === reg.definition?.entityId);
    if (entity?.data) data = entity.data;
    // the widget's own size (the recorded fragment carried a fixed x/y there, which overrode the placement)
    if (reg?.dimension) {
      // these widgets keep their place in dimension.x/y as well (recorded): set it to the requested position
      if (spec.position?.left !== undefined) reg.dimension.x = spec.position.left;
      if (spec.position?.top !== undefined) reg.dimension.y = spec.position.top;
      if (spec.position?.width !== undefined) reg.dimension.width = spec.position.width;
      if (spec.position?.height !== undefined) reg.dimension.height = spec.position.height;
    }
  }
  if (!data) throw new Error(`${spec.outlineName}: inserted, but its data was not found`);
  if (spec.type === "dropdown" || spec.type === "radio") {
    const items = spec.items?.length ? spec.items : [{ key: "Value 1" }, { key: "Value 2" }];
    const sel = items.find((i) => i.key === spec.selected) ?? items[0];
    data.dataSource = { type: "manualInput", manualInput: items.map((i) => ({ value: i.key, text: i.text ?? "", selected: i.key === sel.key })) };
    data.selectedValue = { value: sel.key, ...(sel.text ? { text: sel.text } : {}) };
    // a low radio group (e.g. in a 40 px action bar) lists its entries side by side
    if (spec.type === "radio" && (spec.position?.height ?? 112) <= 48) data.layout = { name: "horizontal" };
  } else if (spec.type === "slider") {
    const min = spec.min ?? 0;
    const max = spec.max ?? 100;
    const value = Math.min(max, Math.max(min, spec.value ?? min));
    data.domain = [min, max];
    data.handleValues = [value];
    data.step = spec.step ?? 0;
    data.enableStep = Boolean(spec.step);
    data.displayTooltip = true;
    data.dataSource = { type: "manualInput", manualInput: [{ key: "handleValue-0", val: value }] };
  } else {
    if (spec.placeholder !== undefined) data.hintText = spec.placeholder;
  }
  const event = spec.onChange ? (spec.type === "dropdown" || spec.type === "radio" ? "onSelect" : "onChange") : undefined;
  if (spec.onChange && event) setEvent(content, spec.outlineName, event, spec.onChange);
  return { ...r, ...(event ? { event } : {}) };
}
