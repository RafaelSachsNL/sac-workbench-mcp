/**
 * Story CSS (Edit CSS on story level): app.cssStyles[""].script. Theme CSS lives in the theme and is not touched here.
 *
 * SAC wraps every widget; style it through a class on the widget plus the widget's inner element, e.g.
 *   .my-class .sap-custom-panel-widget { … }      panels         .my-class .sap-custom-flow-panel-widget { … }
 *   .my-class .sap-custom-text-widget { … }       text           .my-class .sap-custom-default-* (charts/tables)
 * Classes written by this module are fenced with marker comments so they can be updated in place.
 */

import { appEntity } from "./content.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export const WIDGET_SELECTORS: Record<string, string> = {
  panel: ".sap-custom-panel-widget",
  flowpanel: ".sap-custom-flow-panel-widget",
  text: ".sap-custom-text-widget",
  button: ".sap-custom-button",
  chart: ".sap-custom-chart-widget",
  table: ".sap-custom-table-widget",
  any: "",
};

export function getStoryCss(content: Json): string {
  return appEntity(content).app.cssStyles?.[""]?.script ?? "";
}

/** Global Default Class Name (Outline → Global Settings), recorded 2026-11-13: story entity themingReference.globalCssClassName. */
export function getGlobalCssClass(content: Json): string {
  return content.entities.find((e: Json) => e?.type === "story")?.data?.themingReference?.globalCssClassName ?? "";
}

/** Set ("" removes) the Global Default Class Name; returns the other CSS classes widgets carry (they skip the global one). */
export function setGlobalCssClass(content: Json, className: string): string[] {
  if (className && !/^[A-Za-z_][\w-]*$/.test(className)) throw new Error(`Invalid CSS class name '${className}'`);
  const story = content.entities.find((e: Json) => e?.type === "story").data;
  const ref = (story.themingReference ??= {});
  if (className) ref.globalCssClassName = className;
  else delete ref.globalCssClassName;
  const own = new Set<string>();
  for (const m of JSON.stringify(content).matchAll(/"cssClassName"\s*:\s*"([^"]+)"/g)) if (m[1] !== className) own.add(m[1]);
  return [...own];
}

export function setStoryCss(content: Json, css: string) {
  const app = appEntity(content).app;
  (app.cssStyles ??= {})[""] = { script: css, invalid: false };
}

/** Insert or replace one class definition (fenced by marker comments). */
export function upsertCssClass(content: Json, className: string, widget: keyof typeof WIDGET_SELECTORS | string, declarations: string): string {
  if (!/^[A-Za-z_][\w-]*$/.test(className)) throw new Error(`Invalid CSS class name '${className}'`);
  // several widget types in one rule: "chart, table" → .cls .sap-custom-chart-widget, .cls .sap-custom-table-widget
  const selector = widget
    .split(",")
    .map((w) => w.trim())
    .map((w) => WIDGET_SELECTORS[w] ?? w)
    .map((inner) => (inner ? `.${className} ${inner}` : `.${className}`))
    .join(", ");
  // one fenced block per class and widget type, so "card/panel" and "card/text" do not replace each other
  const key = widget && widget !== "any" ? `${className}|${widget.replace(/\s+/g, "")}` : className;
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = declarations.trim().replace(/^\{|\}$/g, "").trim();
  const block = `/* mcp:${key} */\n${selector} {\n  ${body.split(/;\s*/).filter(Boolean).join(";\n  ")};\n}\n/* /mcp:${key} */`;
  const re = new RegExp(`/\\* mcp:${esc} \\*/[\\s\\S]*?/\\* /mcp:${esc} \\*/`);
  const css = getStoryCss(content);
  const next = re.test(css) ? css.replace(re, block) : `${css.trimEnd()}${css.trim() ? "\n\n" : ""}${block}\n`;
  setStoryCss(content, next);
  return block;
}
