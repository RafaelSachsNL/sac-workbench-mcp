/**
 * Planning actions for a planning story in one call (built and tested 2026-11-29):
 *
 *   data action "Initialize Version"  copies all actuals into the target version — actuals exist only up to the last
 *                                      closed month, so a new version is cut there automatically
 *   data action "Apply Target"         prompts Change in %, First/Last Month, members of one dimension (e.g. Flavor);
 *                                      step "Prepare Empty Months" creates empty cells that have a previous-year value
 *                                      (an advanced-formula IF only runs on cells that exist), step "Apply Target":
 *                                      current value × (1 + %), empty cells from the same month last year, rounded
 *                                      per measure
 *   buttons                            New Forecast (Zero) / New Forecast (Copy): version F<MM>.<YYYY> for the current
 *                                      month as a copy of the source version with no data / all data, published as a
 *                                      public version, then Initialize Version; New Plan Next Year: P01.<YYYY+1>
 *   starter                            Data Action Starter "Apply Target" (SAC asks for the version and the prompts)
 *
 * Data actions and multi actions cannot create versions — only story scripts can (copy → publishAs).
 */

import { createDataAction, measureScales, type ParameterSpec, type StepSpec } from "./dataaction.js";
import { addDataActionObject } from "./scripting.js";
import { addButton, addDataActionStarter } from "./buttons.js";
import { ensureTenantPackage, outlineNames, type LoadedStory } from "./content.js";
import { storyModel } from "./fragments.js";
import { planningModel } from "./planwrite.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export type PlanningAction = "forecastZero" | "forecastCopy" | "planNextYear" | "applyTarget";

export interface PlanningActionsSpec {
  folderId: string;
  /** outline name of the planning table the scripts refresh and read versions from (default: the first TA_… table) */
  table?: string;
  /** panel the controls go into (default PA_CARD_FILTERBAR, the action bar) */
  container?: string;
  actions?: PlanningAction[];
  /** version the New Forecast / New Plan buttons copy (default Forecast) */
  source?: string;
  /** dimension whose members Apply Target asks for (default: the first generic dimension without hierarchy … any) */
  targetDimension?: string;
  /** measures (default: all plannable) */
  measures?: string[];
  /** button row start (px from the left of the container) and starter position; defaults fit the forecast story bar */
  left?: number;
  starterLeft?: number;
  /** names of the data actions (default "<model> Initialize Version" / "<model> Apply Target") */
  names?: { initialize?: string; applyTarget?: string };
}

const q = (s: string) => `"${s}"`;

export async function addPlanningActions(story: LoadedStory, spec: PlanningActionsSpec): Promise<Json> {
  const content = story.content;
  const ref = storyModel(content);
  if (!ref.sac) throw new Error("Planning actions need an SAC planning model (native or Seamless) in the story");
  const m = await planningModel(ref.cubeId);
  const names = [...outlineNames(content).values()].map((n) => n.name);
  const table = spec.table ?? names.find((n) => /^TA_/.test(n));
  if (!table || !names.includes(table)) throw new Error(`Planning table '${spec.table ?? "TA_…"}' not found. Widgets: ${names.join(", ")}`);
  const container = spec.container ?? "PA_CARD_FILTERBAR";
  if (!names.includes(container)) throw new Error(`Container '${container}' not found — pass container (a panel or PAGE_1)`);
  const actions = spec.actions?.length ? spec.actions : (["forecastZero", "forecastCopy", "planNextYear", "applyTarget"] as PlanningAction[]);
  const source = (spec.source ?? "Forecast").replace(/^public\./, "");
  const versionDim = m.dimensions.find((d) => d.type === "VersionDim")?.name ?? "Version";
  const measures = (spec.measures?.length ? spec.measures : m.measures.filter((x) => !x.calculated).map((x) => x.name)).map((w) => {
    const hit = m.measures.find((x) => x.name.toLowerCase() === w.toLowerCase() || (x.description ?? "").toLowerCase() === w.toLowerCase());
    if (!hit) throw new Error(`Measure '${w}' not in ${m.name}`);
    return hit.name;
  });
  const scales = await measureScales(m.cubeId).catch(() => ({}) as Record<string, number>);
  const round = (meas: string, expr: string) => ((scales[meas] ?? 7) < 7 ? `ROUND(${expr}, ${scales[meas]})` : expr);
  const ms = `MEMBERSET [d/Measures] = (${measures.map(q).join(",")})`;
  const pkg = await ensureTenantPackage();
  const created: Json = { model: m.name, table, container, dataActions: {}, widgets: [] };

  const needInit = actions.some((a) => a !== "applyTarget");
  if (needInit) {
    const name = spec.names?.initialize ?? `${m.name} Initialize Version`;
    const r = await createDataAction({
      name,
      description: "Copies all actuals into the target version (new forecast/plan version): months with actuals get them, later months keep their values",
      folderId: spec.folderId,
      cubeId: m.cubeId,
      steps: [{ type: "formula", name: "Copy Actuals", script: ["// all actuals into the target version: up to the last actual month; later months keep zero or the copied values", ms, `DATA() = RESULTLOOKUP([d/${versionDim}] = "public.Actual")`].join("\n") }],
    });
    if (!r.validation?.ok) throw new Error(`Initialize Version is not valid: ${JSON.stringify(r.validation).slice(0, 600)}`);
    created.dataActions.initialize = { name, id: r.dataActionId };
    addDataActionObject(content, { name: "DA_INIT_VERSION", dataActionId: r.dataActionId, tenantPackage: pkg, targetVersion: `public.${source}` });
  }

  if (actions.includes("applyTarget")) {
    const generic = m.dimensions.filter((d) => d.name !== versionDim && d.name !== m.timeDimension && d.type !== "VersionDim" && d.type !== "DateDim");
    const dim = spec.targetDimension
      ? generic.find((d) => d.name.toLowerCase() === spec.targetDimension!.toLowerCase() || (d.description ?? "").toLowerCase() === spec.targetDimension!.toLowerCase())
      : generic[generic.length - 1];
    if (!dim) throw new Error(`Dimension '${spec.targetDimension}' not found. Available: ${generic.map((d) => d.name).join(", ")}`);
    const t = m.timeDimension;
    const scope = [`MEMBERSET [d/${t}] = %P_FROM% TO %P_TO%`, `MEMBERSET [d/${dim.name}] = %P_TARGET%`, ms];
    const lines: string[] = [];
    for (const meas of measures) {
      const f = "(1 + %P_PCT% / 100)";
      lines.push(
        `IF RESULTLOOKUP([d/Measures] = ${q(meas)}) != 0 THEN`,
        `\tDATA([d/Measures] = ${q(meas)}) = ${round(meas, `RESULTLOOKUP([d/Measures] = ${q(meas)}) * ${f}`)}`,
        "ELSE",
        `\tDATA([d/Measures] = ${q(meas)}) = ${round(meas, `RESULTLOOKUP([d/Measures] = ${q(meas)}, [d/${t}] = PREVIOUS(12)) * ${f}`)}`,
        "ENDIF",
      );
    }
    const steps: StepSpec[] = [
      {
        type: "formula",
        name: "Prepare Empty Months",
        script: [...scope, "// empty cells with a previous-year value become 0, so the next step sees them (IF only runs on existing cells); filled cells keep their value", `DATA() = RESULTLOOKUP() + RESULTLOOKUP([d/${t}] = PREVIOUS(12)) * 0`].join("\n"),
      },
      { type: "formula", name: "Apply Target", script: [...scope, "// current value x (1 + %); empty cells start from the same month of the previous year", ...lines].join("\n") },
    ];
    const parameters: ParameterSpec[] = [
      { type: "number", id: "P_PCT", prompt: "Change in %", default: 10 },
      { type: "member", id: "P_FROM", prompt: "First Month", dimension: t },
      { type: "member", id: "P_TO", prompt: "Last Month", dimension: t },
      { type: "member", id: "P_TARGET", prompt: dim.description || dim.name, dimension: dim.name, multiple: true },
    ];
    const name = spec.names?.applyTarget ?? `${m.name} Apply Target`;
    const r = await createDataAction({ name, description: `Target in %: current values of the chosen months and ${dim.description || dim.name} x (1 + %); empty cells start from the same month of the previous year`, folderId: spec.folderId, cubeId: m.cubeId, steps, parameters });
    if (!r.validation?.ok) throw new Error(`Apply Target is not valid: ${JSON.stringify(r.validation).slice(0, 600)}`);
    created.dataActions.applyTarget = { name, id: r.dataActionId, dimension: dim.name };
    const starterLeft = spec.starterLeft ?? 1358 - 240 - 8;
    addDataActionStarter(content, { container, outlineName: "DAS_APPLY_TARGET_001", label: "Apply Target", dataActionId: r.dataActionId, tenantPackage: pkg, position: { left: starterLeft, top: 4, width: 240, height: 32 } });
    created.widgets.push("DAS_APPLY_TARGET_001");
  }

  // button scripts (tested 2026-11-29): version ids F<MM>.<YYYY> (forecast from that month), P01.<YYYY>
  const refresh = `${table}.getDataSource().refreshData();`;
  const create = (idExpr: string, option: "NoData" | "AllData", category: "Forecast" | "Planning", done: string) =>
    [
      idExpr,
      `var planning = ${table}.getPlanning();`,
      "if (planning.getPublicVersion(id)) {",
      '\tApplication.showMessage(ApplicationMessageType.Warning, "Version " + id + " already exists.");',
      "} else {",
      '\tApplication.showBusyIndicator("Creating version " + id);',
      `\tplanning.getPublicVersion(${q(source)}).copy(id, PlanningCopyOption.${option}, PlanningCategory.${category});`,
      `\tplanning.getPrivateVersion(id).publishAs(id, PlanningCategory.${category});`,
      '\tDA_INIT_VERSION.setParameterValue("TargetVersion", "public." + id);',
      "\tDA_INIT_VERSION.execute();",
      `\t${refresh}`,
      "\tApplication.hideBusyIndicator();",
      `\tApplication.showMessage(ApplicationMessageType.Success, "Version " + id + ${q(done)});`,
      "}",
    ].join("\n");
  const monthId = 'var today = new Date(Date.now()).toJSON();\nvar id = "F" + today.slice(5, 7) + "." + today.slice(0, 4);';
  const planId = 'var year = ConvertUtils.stringToInteger(new Date(Date.now()).toJSON().slice(0, 4)) + 1;\nvar id = "P01." + ConvertUtils.numberToString(year);';
  const buttons: [PlanningAction, string, string, string][] = [
    ["forecastZero", "BT_NEW_FORECAST_ZERO_001", "New Forecast (Zero)", create(monthId, "NoData", "Forecast", " created: actuals up to the last closed month, the rest is zero. Publish to save.")],
    ["forecastCopy", "BT_NEW_FORECAST_COPY_001", "New Forecast (Copy)", create(monthId, "AllData", "Forecast", ` created: actuals up to the last closed month, the rest from ${source}. Publish to save.`)],
    ["planNextYear", "BT_NEW_PLAN_001", "New Plan Next Year", create(planId, "AllData", "Planning", ` created from ${source}. Use Apply Target for next year's targets. Publish to save.`)],
  ];
  let left = spec.left ?? 220;
  for (const [action, outlineName, text, onClick] of buttons) {
    if (!actions.includes(action)) continue;
    if (names.includes(outlineName)) throw new Error(`${outlineName} already exists in the story — remove it first`);
    addButton(content, { container, outlineName, text, onClick, position: { left, top: 4, width: 170, height: 32 } });
    created.widgets.push(outlineName);
    left += 178;
  }
  return created;
}
