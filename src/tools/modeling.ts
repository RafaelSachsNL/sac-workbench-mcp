/**
 * Modeling tools: SAC planning models and dimension members.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { browser } from "../browser/session.js";
import { assertWritable, config } from "../config.js";
import { ensureTenantPackage, loadStory, saveStory } from "../story/content.js";
import { removeWidget, storyModel } from "../story/fragments.js";
import { addButton } from "../story/buttons.js";
/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;
import { applyTable, readTable } from "../story/table.js";
import { formatViz } from "../story/format.js";
import { addModelDimension, exposeModelInDatasphere, setHierarchy, setModelCurrency, versionMember, createPlanningModel, createPublicDimension, upsertMembers, upsertPublicMembers } from "../story/model-create.js";
import { findAsset, listDesignAssets } from "../story/assets.js";
import { createStoryFromTemplate } from "../story/template.js";
import { stripToBlankCanvasPage } from "../story/canvas.js";
import { buildCanvasSkeleton, buildPlanningCanvas } from "../story/canvas-dashboard.js";
import { bindPlanningDataSource } from "../story/planning.js";
import { dimensionMembers, hierarchyChildren, monthRange, planningModel, storyModelMetadata } from "../story/planwrite.js";
import { describeModel } from "../story/insight.js";
import { PAGE_NAME } from "../story/naming.js";
import { resolveUser } from "./story.js";
import { createDataAction, getDataAction, hierarchyNameOf, roundingWarnings, rollingForecastSpec, runDataAction, updateDataAction, validateDataAction } from "../story/dataaction.js";
import { browser as daBrowser } from "../browser/session.js";
import { createMultiAction, validateMultiAction } from "../story/multiaction.js";
import { getMultiAction, runDataActionWithEffect } from "../story/planeffect.js";
import { compositePropertyValues } from "../story/composite.js";
import { buildForecastStoryContent } from "../story/forecast-story.js";
import { reloadWithColumn } from "../story/data-reload.js";
import { dropMissingDependencies } from "../story/dependencies.js";
import { ALTERATION_MSG, toolError, toolSuccess } from "./_helpers.js";


async function ready() {
  await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
  await ensureTenantPackage();
}

export function registerModelingTools(server: McpServer): void {
  server.tool(
    "sac_model_expose",
    `Expose a Seamless planning model in its SAP Datasphere space (Modeler: "Exposure in SAP Datasphere"): its data
foundation becomes a fact table Datasphere users can consume in views and analytic models — no replication. expose:
false removes it. businessName / technicalName default to the model's (technical: letters, digits, underscore).`,
    {
      model: z.string().describe("Model id (C…) or name"),
      expose: z.boolean().optional().describe("Default true"),
      businessName: z.string().optional(),
      technicalName: z.string().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, expose, businessName, technicalName, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("expose model");
        await ready();
        const m = await planningModel(model);
        return toolSuccess(await exposeModelInDatasphere(m.cubeId, { expose, businessName, technicalName }));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_planning_model_create",
    `Create a new SAC planning model (stored in SAC) in a folder: the given measures and generic dimensions plus Date
(month granularity) and Version (Actual plus versions, e.g. ["Plan", "Forecast"]). Technical names: letters, digits,
underscore. Members of the generic dimensions can be added with sac_model_members_set; data from a CSV file with
sac_import_csv. With datasphereSpace (Seamless) the model is also exposed in that space as a fact table (Datasphere
users can consume it) unless exposeInDatasphere: false; sac_model_expose changes it later.`,
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string(),
      measures: z.array(z.object({ name: z.string(), description: z.string().optional(), decimals: z.number().int().min(0).max(7).optional() })).min(1),
      dimensions: z.array(z.object({ name: z.string(), description: z.string().optional() })).default([]),
      planVersion: z.boolean().optional(),
      versions: z.array(z.string()).optional().describe("Public versions next to Actual, e.g. ['Plan', 'Forecast'] (category from the name; default ['Plan'])"),
      datasphereSpace: z.string().optional().describe("Seamless Planning: Datasphere space for the data (e.g. DEMO_SPACE); omitted = data in SAC"),
      fromYear: z.number().int().optional().describe("First year of the time dimension (default last year)"),
      toYear: z.number().int().optional().describe("Last year of the time dimension (default two years ahead)"),
      exposeInDatasphere: z.boolean().optional().describe("Seamless only: expose the data as a fact table in the space (default true)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ allowalteration, exposeInDatasphere, ...spec }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("create planning model");
        await ready();
        const r = await createPlanningModel(spec);
        const exposed = spec.datasphereSpace && exposeInDatasphere !== false ? await exposeModelInDatasphere(r.cubeId).catch((e: Error) => ({ exposed: false, error: e.message })) : undefined;
        return toolSuccess({ ...r, name: spec.name, ...(exposed ? { datasphere: exposed } : {}), openURL: `/sap/fpa/ui/app.html#/modeler&/m/model/${r.cubeId}` });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_model_members_set",
    "Add or update members (ID + description, optional further properties) of a dimension of an SAC model. Version: just {id: 'Forecast'} — public. prefix, VERSION and CATEGORY (from the name) are filled in.",
    {
      cubeId: z.string().describe("Model id (C…)"),
      dimension: z.string(),
      members: z.array(z.object({ id: z.string(), description: z.string().optional() }).catchall(z.string())).min(1),
      allowalteration: z.boolean().optional(),
    },
    async ({ cubeId, dimension, members, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("set members");
        await ready();
        // Version members need VERSION/CATEGORY (SAC: 500 "Property VERSION is mandatory")
        const isVersion = /^version$/i.test(dimension);
        const rows = isVersion
          ? members.map((m) => {
              const { id, description, ...rest } = m as Record<string, string>;
              const base = versionMember(id, description, rest.CATEGORY);
              return { ...rest, ...Object.fromEntries(Object.entries(base).filter(([k]) => !["ID", "_DESCRIPTION"].includes(k))), id: base.ID, description: base._DESCRIPTION };
            })
          : members;
        const res = await upsertMembers(cubeId, dimension, rows as typeof members);
        return toolSuccess({ dimension, members: members.length, response: res });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_model_dimension_add",
    `Add a generic dimension (own dimension table) to an existing SAC model, like + Dimension in the modeler. Existing
data is booked on defaultMember ("#" unassigned) for the new dimension — reload it with the new column to split it.
Optional members right away. Seamless models get the dimension table in their Datasphere space.`,
    {
      cubeId: z.string().describe("Model id (C…)"),
      name: z.string().describe("Technical name: letters, digits, _"),
      description: z.string().optional(),
      members: z.array(z.object({ id: z.string(), description: z.string().optional() })).optional(),
      defaultMember: z.string().optional().describe('Member for the existing data rows (default "#"); must be one of members if not "#"'),
      allowalteration: z.boolean().optional(),
    },
    async ({ cubeId, name, description, members, defaultMember, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("add model dimension");
        await ready();
        if (defaultMember && defaultMember !== "#" && !members?.some((m) => m.id === defaultMember))
          throw new Error(`defaultMember '${defaultMember}' must be one of the members`);
        const r = await addModelDimension(cubeId, { name, description, defaultMember, members });
        return toolSuccess({ ...r, name, members: members?.length ?? 0 });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_model_currency_set",
    `Switch on currency conversion for an SAC planning model and give measures a currency: rate table (currency
conversion table id, see sac_import_list_currency_conversions or the Modeler → Conversions), and per measure a fixed
currency, e.g. {Umsatz: "CHF", Umsatz_EUR: "EUR"}. Then a data action step type "conversion" converts between them.`,
    {
      model: z.string().describe("Model name or id (C…)"),
      rateTable: z.string().describe("Currency conversion table id (C…, or <package>:<id>)"),
      measures: z.record(z.string(), z.string()).optional().describe("Measure → ISO currency, e.g. {Umsatz: 'CHF'}"),
      timeDimension: z.string().optional().describe("Date dimension for rates (default: planning date dimension)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, rateTable, measures, timeDimension, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("model currency settings");
        await ready();
        const m = await planningModel(model);
        return toolSuccess({ model: m.name, ...(await setModelCurrency(m.cubeId, { rateTableId: rateTable, measures, timeDimension })) });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_model_hierarchy_set",
    `Parent-child hierarchy on a dimension of an SAC model: creates the hierarchy if missing and sets the parents.
nodes in display order: [{id, description?, parent?}] — parent omitted/"" = top node; parents that are new members are
listed as nodes too (e.g. categories COOKIES/DRINKS, then the products under them). Other member columns are kept.`,
    {
      cubeId: z.string(),
      dimension: z.string(),
      hierarchy: z.string().describe("Hierarchy id, e.g. H_KAT"),
      description: z.string().optional(),
      nodes: z.array(z.object({ id: z.string(), description: z.string().optional(), parent: z.string().optional() })).min(1),
      makeDefault: z.boolean().optional().describe("Make it the default hierarchy (automatic for the first one)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ cubeId, dimension, hierarchy, description, nodes, makeDefault, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("set hierarchy");
        await ready();
        const r = await setHierarchy(cubeId, dimension, { id: hierarchy, description, nodes, makeDefault });
        return toolSuccess({ hierarchy, dimension, ...r });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_model_data_reload",
    `Reload the fact data of an SAC model with a derived column, e.g. after sac_model_dimension_add: export all facts
(backup CSV in captures/backups), set column = map[from] (otherwise "#"), CleanAndReplace per version, then compare
rows and totals per version. Empty dimension values become "#". dryRun: backup + distribution only, nothing changes.`,
    {
      cubeId: z.string(),
      column: z.string().describe("Dimension to fill, e.g. Kategorie"),
      from: z.string().describe("Dimension the value is derived from, e.g. Produkt"),
      map: z.record(z.string(), z.string()).describe("Source member → target member"),
      otherwise: z.string().optional().describe('Target for unmapped source members (default "#")'),
      dryRun: z.boolean().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ cubeId, column, from, map, otherwise, dryRun, allowalteration }) => {
      if (!allowalteration && !dryRun) return toolError(ALTERATION_MSG);
      try {
        if (!dryRun) assertWritable("reload model data");
        await ready();
        return toolSuccess(await reloadWithColumn(cubeId, { column, from, map, otherwise }, { dryRun }));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_planning_story_create",
    `Create a planning story on an SAC planning model: canvas schablone (header + card) with an input-ready
table — in one call, e.g. "input table Region × month for Plan 2027": rowDimension Region, columns ["Date"],
version Plan, period "2027", measures ["Umsatz"]. Without template the tool returns the available templates (ask the user).`,
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string(),
      cubeId: z.string().describe("SAC planning model id (C…), e.g. from sac_planning_model_create"),
      title: z.string().describe("Header title; '\\n' starts a subtitle"),
      rowDimension: z.string(),
      rowCaption: z.string().optional(),
      measures: z.array(z.string()).min(1).max(4).describe("Measures in the table, e.g. ['Umsatz'] or ['Umsatz','Menge']"),
      columns: z.array(z.string()).optional().describe("Dimensions in the columns next to the measures, e.g. ['Date'] for months"),
      version: z.string().optional().describe("Version to plan, e.g. Plan (filter on the table)"),
      period: z.string().optional().describe("Months shown, e.g. '2027', 'H1 2027', 'Q3 2027'"),
      totals: z.boolean().optional().describe("Totals for rows and columns, on top (default true)"),
      tableTitle: z.string().optional().describe("Title row of the table card"),
      template: z.string().optional(),
      headerInverted: z.boolean().optional(),
      headerComposite: z.string().optional().describe("Id of a header composite (40 px, title only) instead of the built-in header"),
      allowalteration: z.boolean().optional(),
    },
    async (args) => {
      if (!args.allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("create planning story");
        await ready();
        const assets = await listDesignAssets();
        if (!args.template)
          return toolSuccess({
            needsInput: true,
            note: "Story was NOT created. Please agree on the template with the user.",
            questions: [{ field: "template", question: "Which story template?", options: assets.templates.map((t) => ({ name: t.name, recommended: t.recommended })) }],
          });
        const t = findAsset(assets.templates, args.template, "Template");
        const model = await describeModel(args.cubeId);
        if (model.live) throw new Error("This is a live model; planning needs an SAC planning model");
        const user = await resolveUser(args.folderId);
        let widgets: string[] = [];
        const headerComposite = args.headerComposite
          ? { compositeId: args.headerComposite, interfaceProperty: await compositePropertyValues(args.headerComposite, { Title: args.title.split("\n")[0] }) }
          : undefined;
        // a freshly created model is not usable for stories for a few seconds (createTempContent answers 500)
        const create = async (attempt = 0): Promise<{ storyId: string }> => {
          try {
            return await createStoryFromTemplate(opts);
          } catch (e) {
            if (attempt >= 8 || !String(e).includes("createTempContent failed (500)")) throw e;
            await new Promise((r) => setTimeout(r, 5000));
            return create(attempt + 1);
          }
        };
        const opts: Parameters<typeof createStoryFromTemplate>[0] = {
          templateId: t.resourceId,
          name: args.name,
          description: args.description,
          folderId: args.folderId,
          user,
          prepare: async (_id, content) => {
            stripToBlankCanvasPage(content, PAGE_NAME(1));
            widgets = buildPlanningCanvas(content, PAGE_NAME(1), {
              title: args.title,
              headerInverted: args.headerInverted ?? false,
              headerComposite,
              model: { cubeId: args.cubeId, name: model.name },
              row: { name: args.rowDimension, caption: args.rowCaption },
              measures: [args.measures[0], args.measures[1] ?? args.measures[0]],
              tableLabel: args.tableTitle,
            });
          },
        };
        const { storyId } = await create();
        // layout of the table in the same call (T10/T11 task 9 needed a second sac_story_table call for Region × Monat)
        const table = widgets.find((w) => w.startsWith("TA_"));
        let layout: unknown;
        const wantsLayout = args.columns?.length || args.version || args.period || args.measures.length !== 2 || args.totals !== undefined;
        if (table && wantsLayout) {
          const story = await loadStory(storyId);
          const dims = (await storyModelMetadata(storyModel(story.content))).allDimensionNames;
          const filters: { dimension: string; members: string[] }[] = [];
          if (args.version) filters.push({ dimension: "Version", members: [args.version.replace(/^public\./i, "")] });
          if (args.period) {
            const [from, to] = monthRange(args.period);
            const months: string[] = [];
            for (let y = Number(from.slice(0, 4)), mo = Number(from.slice(4)); `${y}${String(mo).padStart(2, "0")}` <= to; mo === 12 ? ((mo = 1), y++) : mo++) months.push(`${y}${String(mo).padStart(2, "0")}`);
            filters.push({ dimension: (await planningModel(args.cubeId)).timeDimension || "Date", members: months });
          }
          const showTotals = args.totals ?? true;
          const totalDims = [args.rowDimension, ...(args.columns ?? [])];
          applyTable(
            story.content,
            table,
            {
              measures: args.measures,
              ...(args.columns ? { columns: args.columns } : {}),
              ...(filters.length ? { filters } : {}),
              totals: Object.fromEntries(totalDims.map((d) => [d, showTotals])),
              ...(showTotals ? { totalsPosition: "top" as const } : {}),
            },
            dims,
          );
          // default: Auto-Formatted numbers (raw planning values show 7 decimals)
          formatViz(story.content, table, { scale: "Auto-Formatted", decimals: 1 });
          await saveStory(story);
          layout = readTable(story.content, table, dims);
        }
        return toolSuccess({ storyId, name: args.name, widgets, ...(layout ? { table: layout } : {}), openURL: `/sap/fpa/ui/app.html#/story2&/s2/${storyId}/?mode=view` });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_public_dimension_create",
    "Create a public (shared) generic dimension in a folder, optionally with members. Reusable across SAC models.",
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string(),
      members: z.array(z.object({ id: z.string(), description: z.string().optional() })).optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ allowalteration, ...opts }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("create public dimension");
        await ready();
        return toolSuccess(await createPublicDimension(opts));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_public_dimension_members_set",
    "Add or update members of a public dimension (resource id D…).",
    {
      resourceId: z.string(),
      members: z.array(z.object({ id: z.string(), description: z.string().optional() }).catchall(z.string())).min(1),
      allowalteration: z.boolean().optional(),
    },
    async ({ resourceId, members, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("set public dimension members");
        await ready();
        await upsertPublicMembers(resourceId, members);
        return toolSuccess({ resourceId, members: members.length });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const filters = z.record(z.string(), z.string()).optional().describe("Restrict the step: dimension → member, e.g. {Region: 'AT'} or {Date: '2026'}");
  const stepSchema = z.union([
    z.object({
      type: z.literal("formula").optional(),
      name: z.string(),
      description: z.string().optional(),
      script: z.string().describe("Advanced formula, e.g. DATA() = RESULTLOOKUP([d/Version] = \"public.Actual\") * 1.1; parameters as %P_FAKTOR%; round with ROUND(<expr>, 0) for whole pieces (a factor like 0.98 otherwise leaves decimals)"),
    }),
    z.object({
      type: z.literal("copy"),
      name: z.string(),
      description: z.string().optional(),
      rules: z
        .array(z.object({ dimension: z.string(), from: z.string(), to: z.union([z.string(), z.array(z.string())]) }))
        .min(1)
        .describe("Copy rules inside the target version, e.g. [{dimension: 'Date', from: '2026', to: '2027'}]; time as '2026', 'Q1 2026', '2026-03'"),
      filters,
      factor: z.number().optional().describe("Copy factor, e.g. 1.05 for +5 %"),
      writeMode: z.enum(["overwrite", "append"]).optional(),
      aggregate: z.array(z.string()).optional().describe("Dimensions to aggregate before copying"),
    }),
    z.object({
      type: z.literal("crossModelCopy"),
      name: z.string(),
      description: z.string().optional(),
      sourceModel: z.string().describe("Source model (name or id); dimensions are mapped by identical names"),
      sourceVersion: z.string().describe("Version of the source model, e.g. 'Plan'"),
      filters,
      writeMode: z.enum(["overwrite", "append"]).optional(),
    }),
    z.object({
      type: z.literal("allocation"),
      name: z.string(),
      description: z.string().optional(),
      source: z.object({ dimension: z.string(), member: z.string() }).describe("What is distributed, e.g. {dimension: 'Produkt', member: '#'}"),
      driver: z.string().describe("Driver measure, e.g. 'Menge'"),
      target: z.object({ dimension: z.string(), members: z.array(z.string()) }).describe("Where it goes, e.g. {dimension: 'Produkt', members: ['P_A','P_B']}"),
      reference: z.array(z.string()).optional().describe("Dimensions the driver is read per (default: Date)"),
      keepSource: z.boolean().optional(),
      overwriteTarget: z.boolean().optional(),
      filters,
    }),
    z.object({
      type: z.literal("conversion"),
      name: z.string(),
      description: z.string().optional(),
      rules: z
        .array(z.object({ from: z.string(), to: z.string() }))
        .min(1)
        .describe("Currency conversion source measure → target measure, e.g. [{from: 'Umsatz', to: 'Umsatz_EUR'}] (model with currency conversion; rates of the booking month)"),
      filters,
      writeMode: z.enum(["overwrite", "append"]).optional(),
    }),
    z.object({
      type: z.literal("dataAction"),
      name: z.string(),
      description: z.string().optional(),
      dataAction: z.string().describe("Data action to embed (id or name); it runs on the same target version"),
    }),
  ]);
  const paramSchema = z.union([
    z.object({ type: z.literal("member"), id: z.string(), prompt: z.string(), dimension: z.string(), multiple: z.boolean().optional(), anyLevel: z.boolean().optional().describe("Allow hierarchy nodes (default: leaf members only, needed in MEMBERSET)"), description: z.string().optional() }),
    z.object({ type: z.literal("number"), id: z.string(), prompt: z.string(), default: z.number().optional(), description: z.string().optional() }),
  ]);

  server.tool(
    "sac_dataaction_create",
    `Create a data action (planning sequence) on an SAC planning model. Step types:
- formula: advanced formulas, e.g. DATA() = RESULTLOOKUP([d/Version] = "public.Actual") * 1.1 (ROUND(…, 0) / ROUND(…, 2) for whole pieces / cents). For a plain copy between versions/years with a factor sac_plan_copy needs no data action at all
- copy: copy inside the target version without formulas, e.g. rules [{dimension: "Date", from: "2026", to: "2027"}], factor 1.05
- crossModelCopy: copy from another model/version (dimensions mapped by identical names)
- allocation: distribute a source member to target members by a driver measure
- dataAction: embed another data action
- conversion: currency conversion from one measure into another (model needs currency conversion, see sac_model_currency_set)
Rolling forecast in one call: template {type: "rollingForecast", growth, newMembers}. The target version is chosen when the data action runs (never on the left side of a formula). parameters adds prompts
(member or number; use number parameters in formulas as %ID%). Everything is validated first; validateOnly only checks.`,
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string(),
      cubeId: z.string().describe("Default model (SAC planning model id C… or name)"),
      steps: z.array(stepSchema).optional().describe("Required unless template is given"),
      parameters: z.array(paramSchema).optional(),
      template: z
        .object({
          type: z.literal("rollingForecast"),
          growth: z.number().optional().describe("Default growth % in the prompt"),
          actualYear: z.number().int().optional().describe("Year whose actuals go into the forecast first (default current year)"),
          newMembers: z.array(z.object({ dimension: z.string(), member: z.string(), reference: z.string(), share: z.number().describe("e.g. 0.6") })).optional(),
          measures: z.array(z.string()).optional(),
          language: z.enum(["en", "de"]).optional().describe("Step names and prompts, default en (Copy Actuals, Calculate Forecast, First/Last Forecast Month, Growth in %)"),
        })
        .optional()
        .describe("Ready data action instead of steps. rollingForecast: copies the year's actuals into the target version, then projects the prompted months (first/last month) from the previous year's month plus growth %, rounded per measure; new members without history as a share of a reference member"),
      validateOnly: z.boolean().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ validateOnly, allowalteration, template, ...rest }) => {
      try {
        await ready();
        const built = template ? await rollingForecastSpec(rest.cubeId, template) : undefined;
        if (!built && !rest.steps?.length) throw new Error("Give steps or a template");
        const spec = { ...rest, steps: [...(built?.steps ?? []), ...(rest.steps ?? [])], parameters: [...(built?.parameters ?? []), ...(rest.parameters ?? [])] };
        if (validateOnly) {
          const warnings = await roundingWarnings(spec.cubeId, spec.steps);
          return toolSuccess({ validation: await validateDataAction(spec), ...(warnings.length ? { warnings } : {}) });
        }
        if (!allowalteration) return toolError(ALTERATION_MSG);
        assertWritable("create data action");
        const created = await createDataAction(spec);
        // what was built, so the answer can show it: steps and the prompts SAC will ask for
        const da = await getDataAction(created.dataActionId).catch(() => undefined);
        return toolSuccess({
          ...created,
          ...(da
            ? {
                steps: (da.steps ?? []).map((s: { name: string; type: string; script?: string }) => ({ name: s.name, type: s.type, ...(s.script ? { script: s.script } : {}) })),
                prompts: (da.parameters ?? []).map((p: { id: string; prompt: string; type: string; default?: unknown }) => ({ id: p.id, prompt: p.prompt || (p.id === "TargetVersion" ? "Target Version" : p.id), type: p.type === "DOUBLE" ? "number" : p.type === "MEMBER" ? "member" : p.type, ...(p.default !== undefined && p.default !== "" ? { default: p.default } : {}) })),
                run: "sac_dataaction_run with parameters {id: value}; months e.g. 'Nov 2026'",
              }
            : {}),
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_dataaction_get",
    "Read a data action: its steps (type, formula / copy rules / source / allocation rules / embedded data action) and parameters.",
    { dataAction: z.string().describe("Id or name") },
    async ({ dataAction }) => {
      try {
        await ready();
        return toolSuccess(await getDataAction(dataAction));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_dataaction_update",
    "Change an existing data action: add steps (same step types as sac_dataaction_create; at the end or at position), remove steps by name, add parameters, rename. Validated before saving.",
    {
      dataAction: z.string().describe("Id or name"),
      addSteps: z.array(stepSchema).optional(),
      position: z.number().int().min(0).optional().describe("Insert added steps at this index (default: at the end)"),
      removeSteps: z.array(z.string()).optional().describe("Step names to remove"),
      parameters: z.array(paramSchema).optional().describe("Parameters to add"),
      name: z.string().optional(),
      description: z.string().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ dataAction, allowalteration, ...change }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("change data action");
        await ready();
        return toolSuccess(await updateDataAction(dataAction, change));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_dataaction_run",
    `Run a data action on a target version and show what it changed: totals per measure and year before → after.
dryRun: true calculates on a temporary private copy of the target version and deletes it again — nothing changes;
use it first and show the user the changes. autoPublish=true writes straight into the public version (ask first);
otherwise the result stays unpublished (sac_plan_undo takes the run back in one step). parameters: values for the data
action's own prompts.`,
    {
      dataActionId: z.string().describe("Data action name or id"),
      targetVersion: z.string().describe("Version name or id, e.g. Plan or public.Plan"),
      parameters: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.number()])).optional().describe("Prompt values, e.g. {P_REGION: 'AT', P_FAKTOR: 1.05}"),
      autoPublish: z.boolean().optional(),
      dryRun: z.boolean().optional().describe("Preview on a temporary private copy (default false)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ dataActionId, targetVersion, parameters, autoPublish, dryRun, allowalteration }) => {
      if (!allowalteration && !dryRun) return toolError(ALTERATION_MSG);
      try {
        // a dry run creates and deletes a private version — still a write
        assertWritable("run data action");
        await ready();
        return toolSuccess(await runDataActionWithEffect({ dataAction: dataActionId, targetVersion, parameters, autoPublish, dryRun }));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_multiaction_get",
    "Steps of a multi action: which data action runs on which target version and whether a step publishes directly. Check this before running a multi action or wiring it to a button.",
    { multiAction: z.string().describe("Multi action name or id") },
    async ({ multiAction }) => {
      try {
        await ready();
        return toolSuccess(await getMultiAction(multiAction));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_multiaction_create",
    `Create a multi action whose steps run data actions one after another, each on a fixed target version
(e.g. copy Actual→Plan, then Plan +5 %). SAC validates the steps first; validateOnly=true only checks.
Run it afterwards with sac_multi_action_execute (id is returned; public API access is on by default); see its steps with sac_multiaction_get.`,
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string().optional().describe("Default: defaults.folderId from the config"),
      steps: z
        .array(
          z.object({
            name: z.string().describe("Step label"),
            dataActionId: z.string().describe("Data action name or id"),
            targetVersion: z.string().describe("e.g. public.Plan"),
            autoPublish: z.boolean().optional(),
          }),
        )
        .min(1),
      publicApi: z.boolean().optional(),
      validateOnly: z.boolean().optional(),
      allowalteration: z.boolean().optional(),
    },
    async ({ name, description, folderId, steps, publicApi, validateOnly, allowalteration }) => {
      try {
        await ready();
        if (validateOnly) return toolSuccess(await validateMultiAction(steps));
        if (!allowalteration) return toolError(ALTERATION_MSG);
        assertWritable("create multi action");
        const folder = folderId ?? config.defaults.folderId;
        if (!folder) throw new Error("folderId missing (and no defaults.folderId in the config)");
        return toolSuccess(await createMultiAction({ name, description, folderId: folder, steps, publicApi }));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_story_canvas_create",
    `Empty canvas schablone for content added afterwards (planning tables, charts): header (40 px composite via
headerComposite, or classic), optional 40 px filter bar (container FP_FILTERBAR_ITEMS for input controls), and full-width
cards with a title row (heights in px). Optionally binds a planning model (native or Seamless) as data source.`,
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string().optional(),
      title: z.string(),
      template: z.string().optional(),
      headerComposite: z.string().optional(),
      headerInverted: z.boolean().optional(),
      filterBar: z.boolean().optional(),
      cards: z.array(z.object({ title: z.string(), height: z.number().optional() })).min(1),
      model: z.string().optional().describe("Planning model (name or C… id) to bind as data source"),
      allowalteration: z.boolean().optional(),
    },
    async (args) => {
      if (!args.allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("create story");
        await ready();
        const folderId = args.folderId ?? config.defaults.folderId;
        if (!folderId) throw new Error("folderId missing (and no defaults.folderId in the config)");
        const assets = await listDesignAssets();
        if (!args.template)
          return toolSuccess({ needsInput: true, note: "Story wurde NICHT angelegt.", questions: [{ field: "template", question: "Welches Story-Template?", options: assets.templates.map((t) => t.name) }] });
        const t = findAsset(assets.templates, args.template, "Template");
        const user = await resolveUser(folderId);
        const headerComposite = args.headerComposite
          ? { compositeId: args.headerComposite, interfaceProperty: await compositePropertyValues(args.headerComposite, { Title: args.title }) }
          : undefined;
        const model = args.model ? await planningModel(args.model) : undefined;
        let out: { widgets: string[]; filterBar?: string; cards: string[] } = { widgets: [], cards: [] };
        const { storyId } = await createStoryFromTemplate({
          templateId: t.resourceId,
          name: args.name,
          description: args.description,
          folderId,
          user,
          prepare: async (_id, content) => {
            stripToBlankCanvasPage(content, PAGE_NAME(1));
            if (model) bindPlanningDataSource(content, model);
            out = buildCanvasSkeleton(content, PAGE_NAME(1), { title: args.title, headerInverted: args.headerInverted, headerComposite, filterBar: args.filterBar, cards: args.cards });
          },
        });
        return toolSuccess({ storyId, name: args.name, ...out, openURL: `/sap/fpa/ui/app.html#/story2&/s2/${storyId}/?mode=edit` });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_planning_forecast_story_create",
    `Planning story with forecast layouts on a Seamless planning model, in one call, on the story template (Horizon theme):
header (title), action bar with the version control (CIC_PLANVERSION — Actual stays fixed) and, with buttons, Publish and
Revert. layout "single" (one table): Actual up to today, the chosen version after the cut-over, by month for this year,
next year as one column (expandable to quarters by the user) and the year's sum; manual column widths so all columns fit
at 1600 px — keep measure descriptions short (e.g. "Revenue", unit in the model), they are the column headers. layout "two":
card 1 this year by month with the year's sum, card 2 "<year> (Actual + version)" plus next year's quarters. Texts
English by default (language "de" for German). Rows: one dimension; one measure.`,
    {
      name: z.string(),
      description: z.string().optional(),
      folderId: z.string().optional(),
      title: z.string().describe("Page title in the header"),
      model: z.string().describe("Seamless planning model (name or C… id)"),
      rowDimension: z.string().describe("Dimension in the rows (name or description)"),
      measure: z.string().describe("Measure to plan (name or description)"),
      version: z.string().optional().describe("Version after the cut-over and preselected in the version control, e.g. Forecast (default Plan)"),
      hierarchy: z.boolean().optional().describe("Rows on the dimension's hierarchy as a tree: nodes with subtotals, members indented (e.g. Europe > Germany) — default flat"),
      layout: z.enum(["single", "two"]).optional().describe("single = one table (this + next year by month); two = month card + quarter card (default)"),
      buttons: z.boolean().optional().describe("Publish and Revert buttons in the action bar (publish/revert all changed public versions of the table)"),
      language: z.enum(["en", "de"]).optional().describe("Texts in the story, default en"),
      allowalteration: z.boolean().optional(),
    },
    async (args) => {
      if (!args.allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("create story");
        await ready();
        const folderId = args.folderId ?? config.defaults.folderId;
        if (!folderId) throw new Error("folderId missing (and no defaults.folderId in the config)");
        const model = await planningModel(args.model);
        // all members incl. hierarchy nodes must fit without scrolling; nodes shown when the dimension has a hierarchy
        const rowDim = model.dimensions.find((d) => d.name === args.rowDimension || d.description === args.rowDimension)?.name ?? args.rowDimension;
        const members = (await dimensionMembers(model, rowDim).catch(() => [])).filter((x) => x.id !== "#");
        // hierarchy as a tree (nodes + members) only when asked for
        const hierarchy = args.hierarchy ? ((await hierarchyNameOf(model.cubeId, rowDim)) ?? undefined) : undefined;
        const children = await hierarchyChildren(model, rowDim).catch(() => undefined);
        const leaves = hierarchy ? members.length : members.filter((x) => !children?.get(x.id)?.length).length;
        const single = args.layout === "single";
        const built = buildForecastStoryContent({ model, title: args.title, rowDimension: args.rowDimension, measure: args.measure, version: args.version, hierarchy, rows: leaves + 1, single, language: args.language });
        const table = built.tables[0];
        const en = (args.language ?? "en") === "en";
        const assets = await listDesignAssets();
        if (!assets.templates.length) throw new Error("No story template found");
        const user = await resolveUser(folderId);
        let dropped: string[] = [];
        const { storyId } = await createStoryFromTemplate({
          templateId: assets.templates[0].resourceId,
          name: args.name,
          description: args.description,
          folderId,
          user,
          prepare: async (_id, content) => {
            // keep the template's theme (Horizon Template: built-in Morning Horizon + global class saptheme)
            const templateTheme = content.entities?.find((e: Json) => e?.type === "story")?.data?.themingReference;
            for (const k of Object.keys(content)) delete content[k];
            Object.assign(content, built.content, { title: args.name });
            const story = content.entities.find((e: Json) => e?.type === "story").data;
            if (templateTheme) story.themingReference = structuredClone(templateTheme);
            if (single) removeWidget(content, built.cards[1]);
            if (args.buttons) {
              // right part of the action bar; the data action starter (sac_story_add_dataaction_starter) goes right of them
              const loop = (call: string) => `var versions = ${table}.getPlanning().getPublicVersions();\nfor (var i = 0; i < versions.length; i++) {\n\tif (versions[i].isDirty()) {\n\t\tversions[i].${call}();\n\t}\n}\n${table}.getDataSource().refreshData();`;
              const right = 1358 - 240 - 8;
              addButton(content, { container: "PA_CARD_FILTERBAR", outlineName: "BT_PUBLISH_001", text: en ? "Publish" : "Veröffentlichen", position: { left: right - 2 * 128, top: 4, width: 120, height: 32 }, onClick: loop("publish") });
              addButton(content, { container: "PA_CARD_FILTERBAR", outlineName: "BT_REVERT_001", text: en ? "Revert" : "Zurücksetzen", position: { left: right - 128, top: 4, width: 120, height: 32 }, onClick: loop("revert") });
            }
            // the recorded template's theme/header composite may not exist on this tenant
            dropped = await dropMissingDependencies(content);
          },
        });
        return toolSuccess({
          ...(dropped.length ? { dropped } : {}),
          storyId,
          name: args.name,
          tables: single ? [table] : built.tables,
          versionControl: "CIC_PLANVERSION",
          ...(args.buttons ? { buttons: ["BT_PUBLISH_001", "BT_REVERT_001"] } : {}),
          note: "Erste Anzeige kann bei Datasphere einige Sekunden dauern.",
          openURL: `/sap/fpa/ui/app.html#/story2&/s2/${storyId}/?mode=view`,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
