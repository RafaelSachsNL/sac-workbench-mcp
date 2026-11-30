/**
 * Scripting tools: global variables, script objects (functions) and event scripts, following the naming
 * convention (gv_camelCase, SO_<PURPOSE>, functions camelCase by purpose).
 */

import { findByName } from "../story/dataaction.js";
import { followStartedMultiActions } from "../story/planeffect.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assertWritable, config } from "../config.js";
import { browser } from "../browser/session.js";
import { loadStory, saveStory } from "../story/content.js";
import { addDataActionObject, addMultiActionObject, ensureStartupScriptsRun, listScripts, removeFunction, removeGlobalVariable, setEvent, setFunction, setGlobalVariable } from "../story/scripting.js";
import { contentlib, ensureTenantPackage, outlineNames } from "../story/content.js";
import { addButton, addControl, addDataActionStarter } from "../story/buttons.js";
import { addPlanningActions } from "../story/planningactions.js";
import { conventionName } from "../story/naming.js";
import { ALTERATION_MSG, toolError, toolSuccess } from "./_helpers.js";


const conventionFlag = z.boolean().optional().describe("Set false to allow names outside the convention (existing stories)");

export function registerScriptingTools(server: McpServer): void {
  server.tool(
    "sac_scripts_get",
    "All scripting of a story: global variables, script objects with their functions (signature + code) and event scripts per page/widget.",
    { storyId: z.string() },
    async ({ storyId }) => {
      try {
        return toolSuccess(listScripts((await loadStory(storyId)).content));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_script_variable_set",
    "Create or update a global script variable (convention gv_camelCase, e.g. gv_CountryArray). Types: string, boolean, integer, number or an SAC type.",
    {
      storyId: z.string(),
      name: z.string(),
      type: z.string().default("string"),
      isArray: z.boolean().optional(),
      defaultValue: z.string().optional(),
      description: z.string().optional(),
      remove: z.boolean().optional().describe("Delete the variable instead"),
      enforceConvention: conventionFlag,
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, remove, enforceConvention, allowalteration, ...v }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("set script variable");
        const story = await loadStory(storyId);
        if (remove) removeGlobalVariable(story.content, v.name);
        else setGlobalVariable(story.content, v, { enforceConvention });
        const saved = await saveStory(story);
        return toolSuccess({ variable: v.name, removed: Boolean(remove), updateCounter: saved.updateCounter });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_script_function_set",
    `Create or update a function in a script object (created if missing; convention SO_<PURPOSE>, functions camelCase by
purpose, e.g. SO_KPI.setKPIValues). Argument/return types: string, boolean, integer, number, void or widget types such
as Panel, Chart, Table, Button (written as "+Panel" internally).`,
    {
      storyId: z.string(),
      scriptObject: z.string(),
      name: z.string(),
      returnType: z.string().optional(),
      args: z.array(z.object({ name: z.string(), type: z.string(), optional: z.boolean().optional(), isArray: z.boolean().optional() })).optional(),
      body: z.string().describe("Function body (script code)"),
      remove: z.boolean().optional().describe("Delete the function instead"),
      enforceConvention: conventionFlag,
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, scriptObject, remove, enforceConvention, allowalteration, ...fn }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("set script function");
        const story = await loadStory(storyId);
        if (remove) removeFunction(story.content, scriptObject, fn.name);
        else setFunction(story.content, scriptObject, fn, { enforceConvention });
        const note = ensureStartupScriptsRun(story.content);
        const saved = await saveStory(story);
        return toolSuccess({ function: `${scriptObject}.${fn.name}`, removed: Boolean(remove), updateCounter: saved.updateCounter, ...(note ? { note } : {}) });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_script_event_set",
    `Set the event script of a page or widget by outline name, e.g. PAGE_1 onInitialization, a button's onClick, a
chart's onSelect, an input control's onSelect. An empty body removes the script.`,
    {
      storyId: z.string(),
      target: z.string().describe("Outline name of the page or widget"),
      event: z.string().describe("e.g. onInitialization, onActive, onClick, onSelect, onResultChanged"),
      body: z.string(),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, target, event, body, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("set event script");
        const story = await loadStory(storyId);
        setEvent(story.content, target, event, body);
        const note = ensureStartupScriptsRun(story.content);
        const saved = await saveStory(story);
        return toolSuccess({ target, event, removed: !body.trim(), updateCounter: saved.updateCounter, ...(note ? { note } : {}) });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_check_runtime",
    `Debug a story: open it in the browser (view mode by default), wait until it has loaded and return script errors,
console errors/warnings, uncaught page errors and the error notifications SAC displays. Use after changing scripts.
click: outline names of buttons to press after loading (in order) — reports per click what the onClick script threw or
logged (it really runs: a button that writes or publishes data does so). A click that starts a multi action waits for
its end and reports status, steps and the versions left with unpublished changes.`,
    {
      storyId: z.string(),
      mode: z.enum(["view", "edit"]).optional(),
      timeoutMs: z.number().optional(),
      onlyErrors: z.boolean().optional().describe("Drop console warnings (default true)"),
      click: z.array(z.string()).optional().describe("Buttons (outline names) to press after loading"),
    },
    async ({ storyId, mode, timeoutMs, onlyErrors, click }) => {
      try {
        let ids: string[] | undefined;
        const content = (await loadStory(storyId)).content;
        const names = outlineNames(content);
        // startup scripts in a story with viewport loading stall at getDataSource() of widgets below the fold
        const startup = listScripts(content).events.some((e: { scripts: Record<string, string> }) => e.scripts.onInitialization || e.scripts.onActive);
        const viewportLoading = content.entities.find((e: { type?: string }) => e?.type === "story")?.data?.viewportLoadingEnabled !== false;
        const warnings = startup && viewportLoading
          ? ["Viewport loading is on: onInitialization/onActive stops at getDataSource() of a widget below the visible area until the user scrolls (filters set there apply late or not at all). Saving the startup script again with sac_script_event_set turns it off."]
          : [];
        if (click?.length) {
          ids = click.map((n) => {
            const hit = [...names.entries()].find(([, v]) => v.name === n);
            if (!hit) throw new Error(`No widget named '${n}'`);
            return hit[0];
          });
        }
        const r0 = await browser.runStory(storyId, { mode, timeoutMs, click: ids });
        const r = r0.clicks
          ? {
              ...r0,
              clicks: await Promise.all(
                r0.clicks.map(async ({ planningCalls, ...c }) => {
                  // a button that starts a multi action: wait for its end and report status and touched versions
                  const multiActions = planningCalls?.length ? await followStartedMultiActions(planningCalls) : [];
                  const failed = multiActions.some((x) => x.started === false || /fail|error|cancel/i.test(String(x.status ?? "")));
                  return { ...c, ok: c.ok && !failed, widget: names.get(c.widgetId)?.name ?? c.widgetId, ...(multiActions.length ? { multiActions } : {}) };
                }),
              ),
            }
          : r0;
        // SAC logs this once per widget on every load of a story saved via API; it is harmless
        const noise = (m: { text: string }) => /marked as dirty during load/.test(m.text);
        const ignored = r.console.filter(noise).length;
        const kept = r.console.filter((m) => !noise(m));
        const consoleMsgs = (onlyErrors ?? true) ? kept.filter((m) => m.type === "error") : kept;
        return toolSuccess({
          ...r,
          console: consoleMsgs,
          ...(ignored ? { ignoredDirtyOnLoad: ignored } : {}),
          ...(warnings.length ? { warnings } : {}),
          // information strips ("Some content is still loading …") are no errors
          ok: !r.pageErrors.length && !consoleMsgs.some((m) => m.type === "error") && !warnings.length && !r.notifications.some((n) => !/^Message Strip Information/i.test(n)) && !(r.clicks ?? []).some((c) => !c.ok),
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_inspect",
    `Layout check: open the story at one or more widths (e.g. [1280, 760, 420]; below ~616 px use mode "present",
the SAC shell has a min width) and report per widget: scrollbars inside containers (content larger than the box),
widgets sticking out of their parent, widgets covering each other, SAC error messages inside a widget, widgets that never finish
loading, tables cut off without scrollbar, and runtime errors. widget = outline name → PNG of that widget (hover: with
mouse over it), page = PNG of the whole story. Read-only; use after layout/CSS changes instead of screenshots by eye.`,
    {
      storyId: z.string(),
      widths: z.array(z.number().int().min(320).max(3840)).min(1).max(5).optional().describe("Default [1600]"),
      height: z.number().int().optional(),
      mode: z.enum(["view", "present"]).optional(),
      widget: z.string().optional().describe("Outline name for a widget screenshot (taken at the last width)"),
      hover: z.boolean().optional(),
      page: z.boolean().optional().describe("PNG of the whole page (at the last width) instead of one widget"),
    },
    async ({ storyId, widths, height, mode, widget, hover, page }) => {
      try {
        const story = await loadStory(storyId);
        const names = outlineNames(story.content);
        const idOf = widget ? [...names.entries()].find(([, n]) => n.name === widget)?.[0] : undefined;
        if (widget && !idOf) throw new Error(`No widget named '${widget}'`);
        const ws = widths ?? [1600];
        const res = await browser.inspectStory(storyId, { widths: ws, height, mode, widget: idOf, hover, page });
        const report = res.map((r) => ({
          width: r.width,
          ok: !r.issues.length,
          issues: r.issues.map((i) => ({ widget: names.get(i.widgetId)?.name ?? i.widgetId, kind: i.kind, detail: i.detail.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, (id) => names.get(id)?.name ?? id) })),
          errors: r.errors,
        }));
        const png = res.at(-1)?.png;
        const text = { type: "text" as const, text: JSON.stringify({ storyId, report }, null, 2) };
        return png ? { content: [text, { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" }] } : { content: [text] };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_add_dataaction_starter",
    `Add a Data Action Starter to a story: a button that runs a data action; on click SAC asks for the target version
and the data action's own prompts (e.g. first/last forecast month, growth %). Results stay unpublished unless
autoPublish (ask the user before that). container: outline name of a panel or the page (e.g. PAGE_1). Without left/top
on a page it goes to the right end of the filter bar below the 40 px header (the canvas layout).`,
    {
      storyId: z.string(),
      dataAction: z.string().describe("Data action name or id"),
      label: z.string().describe("Button text, e.g. 'Forecast anlegen'"),
      container: z.string().describe("Panel or page outline name"),
      name: z.string().optional().describe("Outline name (default DAS_<LABEL>_001)"),
      left: z.number().optional(),
      top: z.number().optional(),
      width: z.number().optional().describe("Default 240"),
      height: z.number().optional().describe("Default 40"),
      autoPublish: z.boolean().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, dataAction, label, container: containerIn, name, left, top, width, height, autoPublish, allowalteration }) => {
      let container = containerIn;
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add data action starter");
        const story = await loadStory(storyId);
        const dataActionId = await findByName("PLANNINGSEQUENCE", dataAction);
        // on a page with the filter bar panel: put the starter into that panel (no overlap, T14)
        const names = [...outlineNames(story.content).values()].map((n) => n.name);
        const intoBar = left === undefined && top === undefined && /^PAGE_\d+$/.test(container) && names.includes("PA_CARD_FILTERBAR");
        if (intoBar) container = "PA_CARD_FILTERBAR";
        const outlineName = name ?? `DAS_${label.toUpperCase().replace(/[ÄÖÜ]/g, (c) => ({ Ä: "AE", Ö: "OE", Ü: "UE" })[c]!).replace(/ß/g, "SS").replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "")}_001`;
        addDataActionStarter(story.content, {
          container,
          outlineName,
          label,
          dataActionId,
          tenantPackage: await ensureTenantPackage(),
          autoPublish,
          position: intoBar ? { left: 1358 - (width ?? 240) - 8, top: 4, width: width ?? 240, height: height ?? 32 } : starterPosition(story.content, container, { left, top, width, height }),
        });
        const saved = await saveStory(story);
        return toolSuccess({ name: outlineName, dataAction, label, updateCounter: saved.updateCounter, note: "Click in view mode: SAC asks for target version and prompts; check with sac_story_check_runtime." });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_add_dataaction",
    `Add a data action to a story as scripting object (e.g. DA_PLAN_COPY) with a fixed target version. Run it from a
script, e.g. sac_script_event_set on a button onClick: DA_PLAN_COPY.execute();`,
    {
      storyId: z.string(),
      name: z.string().describe("Scripting name, e.g. DA_PLAN_COPY"),
      dataActionId: z.string(),
      targetVersion: z.string().describe("e.g. public.Plan"),
      autoPublish: z.boolean().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, name, dataActionId, targetVersion, autoPublish, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add data action object");
        const story = await loadStory(storyId);
        addDataActionObject(story.content, { name, dataActionId, targetVersion, autoPublish, tenantPackage: await ensureTenantPackage() });
        const saved = await saveStory(story);
        return toolSuccess({ name, updateCounter: saved.updateCounter, usage: `${name}.execute();` });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_add_multiaction",
    `Add a multi action to a story as scripting object (e.g. MA_FORECAST_PLAN). Run it from a script, e.g. a button
onClick: MA_FORECAST_PLAN.execute(); TA_….getDataSource().refreshData(); — whether it publishes is set in the multi
action's steps (sac_multiaction_create), not here.`,
    {
      storyId: z.string(),
      name: z.string().describe("Scripting name, e.g. MA_FORECAST_PLAN"),
      multiAction: z.string().describe("Multi action name or id"),
      runInBackground: z.boolean().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, name, multiAction, runInBackground, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add multi action object");
        const multiActionId = await findByName("MULTIACTIONS", multiAction);
        const story = await loadStory(storyId);
        addMultiActionObject(story.content, { name, multiActionId, runInBackground, tenantPackage: await ensureTenantPackage() });
        const saved = await saveStory(story);
        return toolSuccess({ name, multiActionId, updateCounter: saved.updateCounter, usage: `${name}.execute();` });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_add_planning_actions",
    `Planning actions for a planning story in one call (e.g. after sac_planning_forecast_story_create): buttons
"New Forecast (Zero)" / "New Forecast (Copy)" (version F<MM>.<YYYY> for the current month: copy of the source version with
no data / all data, published as a public version, actuals copied in up to the last closed month), "New Plan Next Year"
(P01.<YYYY+1> from the source version) and a Data Action Starter "Apply Target" (SAC asks for version, Change in %,
first/last month and members of one dimension; current values x (1 + %), empty months start from the same month last
year, rounded per measure). Creates the two data actions "<model> Initialize Version" and "<model> Apply Target" in
folderId. Versions can only be created by story scripts — data and multi actions can't. actions picks a subset.`,
    {
      storyId: z.string(),
      folderId: z.string().optional().describe("Folder for the data actions (default: config folder)"),
      table: z.string().optional().describe("Planning table (default: the first TA_… table)"),
      container: z.string().optional().describe("Default PA_CARD_FILTERBAR (action bar)"),
      actions: z.array(z.enum(["forecastZero", "forecastCopy", "planNextYear", "applyTarget"])).optional(),
      source: z.string().optional().describe("Version the buttons copy (default Forecast)"),
      targetDimension: z.string().optional().describe("Dimension whose members Apply Target asks for, e.g. Flavor"),
      measures: z.array(z.string()).optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, folderId, table, container, actions, source, targetDimension, measures, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add planning actions");
        const folder = folderId ?? config.defaults.folderId;
        if (!folder) throw new Error("folderId missing (and no defaults.folderId in the config)");
        const story = await loadStory(storyId);
        const r = await addPlanningActions(story, { folderId: folder, table, container, actions, source, targetDimension, measures });
        const saved = await saveStory(story);
        return toolSuccess({ ...r, updateCounter: saved.updateCounter, note: "Test in view mode: New Forecast (Zero) creates F<MM>.<YYYY>; delete test versions with sac_plan_version_delete public: true." });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_add_control",
    `Add a planning control to a container (page or panel, e.g. the action bar PA_CARD_FILTERBAR): dropdown or radio
(items [{key, text}], selected), slider (min, max, step, value) or input (placeholder; set a start value in
onInitialization with IF_X.setValue(...)). onChange: script run on
select (dropdown, radio) or change (slider, input). Read it in scripts: DD_X.getSelectedKey(), RB_X.getSelectedKey(),
SL_X.getValue(), IF_X.getValue() — e.g. a button that passes the slider value to a data action:
DA_X.setParameterValue("P_PCT", SL_PCT_001.getValue()); DA_X.execute();. Numbers in text need
ConvertUtils.numberToString(). A slider needs about 70 px height (its track sits at the bottom) — put it in a card,
not into the 40 px action bar; there use an input field. A radio group 48 px high or less lists its entries side by
side. Name defaults to DD_/RB_/SL_/IF_<label>_NNN.`,
    {
      storyId: z.string(),
      container: z.string(),
      type: z.enum(["dropdown", "radio", "slider", "input"]),
      label: z.string().optional().describe("For the default name, e.g. 'Month'"),
      name: z.string().optional(),
      items: z.array(z.object({ key: z.string(), text: z.string().optional() })).optional(),
      selected: z.string().optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      step: z.number().optional(),
      value: z.number().optional(),
      placeholder: z.string().optional(),
      onChange: z.string().optional(),
      left: z.number().optional(),
      top: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, container, type, label, name, items, selected, min, max, step, value, placeholder, onChange, left, top, width, height, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add control");
        const story = await loadStory(storyId);
        const outlineName = name ?? conventionName(type, label ?? type, [...outlineNames(story.content).values()].map((n) => n.name));
        const position = Object.fromEntries(Object.entries({ left, top, width, height }).filter(([, v]) => v !== undefined));
        const r = addControl(story.content, { type, container, outlineName, position, items, selected, min, max, step, value, placeholder, onChange });
        const saved = await saveStory(story);
        return toolSuccess({ name: outlineName, type, ...(r.event ? { event: r.event } : {}), updateCounter: saved.updateCounter });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_add_button",
    `Add a button with an onClick script to a container (page outline name or panel), e.g. text "Plan berechnen" and
onClick "DA_PLAN_PLUS5.execute(); TA_PLANUNG_001.getDataSource().refreshData();". Name defaults to BT_<TEXT>_NNN.`,
    {
      storyId: z.string(),
      container: z.string(),
      text: z.string(),
      name: z.string().optional(),
      onClick: z.string().optional(),
      left: z.number().optional(),
      top: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      right: z.number().optional().describe("Anchor to the right edge instead of left (pixels)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ storyId, container, text, name, onClick, left, top, width, height, right, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add button");
        const story = await loadStory(storyId);
        const outlineName = name ?? conventionName("button", text, [...outlineNames(story.content).values()].map((n) => n.name));
        const position = {
          ...Object.fromEntries(Object.entries({ left, top, width, height }).filter(([, v]) => v !== undefined)),
          ...(right !== undefined ? { right, rightUnit: "pixel", leftUnit: "auto" } : {}),
        };
        addButton(story.content, { container, outlineName, text, onClick, position });
        const saved = await saveStory(story);
        return toolSuccess({ name: outlineName, updateCounter: saved.updateCounter });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}

/** Default place of a starter: on a canvas page right-aligned in the filter bar (y 44, 16 px margin), else top left. */
function starterPosition(content: any, container: string, p: { left?: number; top?: number; width?: number; height?: number }) {
  const width = p.width ?? 240;
  const height = p.height ?? 40;
  if (p.left !== undefined || p.top !== undefined) return { left: p.left ?? 0, top: p.top ?? 0, width, height };
  const story = content.entities.find((e: any) => e?.type === "story")?.data;
  const page = (story?.pages ?? []).find((pg: any) => pg?.title === container) ?? story?.pages?.[0];
  const pageWidth = Number(page?.content?.layouts?.[0]?.definition?.width ?? page?.content?.definition?.width ?? 1366);
  const isPage = (story?.pages ?? []).some((pg: any) => pg?.title === container);
  return isPage ? { left: Math.max(0, pageWidth - width - 16), top: 44, width, height } : { left: 8, top: 8, width, height };
}
