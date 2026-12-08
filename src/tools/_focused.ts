/**
 * Focus mode (toolMode "focused", the idea of dnic-dev/bw-modeling-mcp 2.0): instead of ~200 tools the client sees
 * ~20 focused tools. Each stands for a group of full tools and picks one through its `operation` parameter; the call is
 * handed to that full tool unchanged — same parameters, same checks, same behaviour. The parameters of a focused tool
 * are the union of its members' parameters (each marked with the operations that use it, a parameter defined differently
 * per operation as anyOf of its variants); only texts are shortened — the structure stays complete (folding nested
 * schemas cost correct calls in the test of 2026-12-01). sac_describe(tool, operation) returns the full description.
 *
 * Done on the protocol level: every full tool stays registered on the McpServer, only tools/list and tools/call are
 * replaced. A full tool name therefore stays callable (allowlists, scripts), and full mode is the plain server.
 * Tool names in texts (descriptions, results, hints) are translated to the focused form.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { config } from "../config.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

interface Spec {
  name: string;
  purpose: string;
  /** operation value → full tool */
  ops: Record<string, string>;
}

export const FOCUSED_TOOLS: Spec[] = [
  {
    name: "sac_find",
    purpose: "Find and look up things in SAC (read-only): models and their dimensions/measures, Datasphere models, folders and files, stories, insights, design assets, fragments",
    ops: {
      models: "sac_models_list",
      model: "sac_model_metadata",
      datasphere: "sac_datasphere_search",
      files: "sac_files_list",
      filerepository: "sac_filerepository_list",
      resources: "sac_resources_list",
      resource: "sac_resources_get",
      repositories: "sac_repositories_list",
      stories: "sac_stories_list",
      metadata: "sac_metadata_get",
      insights: "sac_insight_list",
      design_assets: "sac_design_assets",
      fragments: "sac_fragment_list",
      contentlib: "sac_contentlib",
    },
  },
  {
    name: "sac_files",
    purpose: "Change files and folders: create folders, move, rename, delete (to Deleted Files), copy stories, Excel add-in workbooks (list, download, save)",
    ops: {
      folder_create: "sac_folder_create",
      move: "sac_resource_move",
      rename: "sac_resource_rename",
      delete: "sac_resource_delete",
      story_copy: "sac_stories_copy",
      story_rename: "sac_stories_rename",
      story_delete: "sac_stories_delete",
      addin_workbooks: "sac_addin_workbooks",
    },
  },
  {
    name: "sac_story_build",
    purpose: "Create a whole story in one call: dashboard on a model, story from a template, empty canvas, planning story, forecast planning story, table story",
    ops: {
      dashboard: "sac_story_generate_dashboard",
      from_template: "sac_story_create_from_template",
      canvas: "sac_story_canvas_create",
      planning: "sac_planning_story_create",
      forecast: "sac_planning_forecast_story_create",
      table_story: "sac_story_create_table",
    },
  },
  {
    name: "sac_story_read",
    purpose: "Read a story (read-only): content and widgets, chart and table definitions, scripts, the values widgets show, layout check, runtime errors, diff against a snapshot",
    ops: {
      story: "sac_story_get",
      chart: "sac_story_chart_get",
      table: "sac_story_table_get",
      scripts: "sac_scripts_get",
      widget_data: "sac_widget_get_data",
      inspect: "sac_story_inspect",
      runtime: "sac_story_check_runtime",
      diff: "sac_story_diff",
    },
  },
  {
    name: "sac_story_widget",
    purpose: "Add, remove and arrange story widgets: generic widgets, KPI tiles, filters, input controls, dropdown/radio/slider/input, buttons, composites, texts, names, layout and position",
    ops: {
      add: "sac_story_add_widget",
      kpi: "sac_story_add_kpi",
      filter: "sac_story_add_filter",
      input_control: "sac_story_add_input_control",
      control: "sac_story_add_control",
      button: "sac_story_add_button",
      composite: "sac_story_add_composite",
      remove: "sac_story_remove_widget",
      duplicate: "sac_story_duplicate",
      text: "sac_story_set_text",
      rename: "sac_story_rename_widgets",
      layout: "sac_story_set_layout",
      position: "sac_story_set_position",
      fragment_extract: "sac_fragment_extract",
    },
  },
  {
    name: "sac_chart",
    purpose: "Define charts and tables: chart type/measures/dimensions/filters, table rows/columns/totals, colours, restricted and calculated measures, thresholds, variances, year and version comparisons",
    ops: {
      chart: "sac_story_chart",
      table: "sac_story_table",
      colors: "sac_story_set_colors",
      calculation: "sac_story_calculation",
      threshold: "sac_story_add_threshold",
      variance: "sac_story_add_variance",
      year_comparison: "sac_story_add_year_comparison",
      version_comparison: "sac_story_add_version_comparison",
    },
  },
  {
    name: "sac_story_style",
    purpose: "Look and feel: story and global CSS, widget styling and number formats, themes (set, apply, create, update, capture), composite header",
    ops: {
      css: "sac_story_css",
      style_widget: "sac_story_style_widget",
      format_widget: "sac_story_format_widget",
      set_theme: "sac_story_set_theme",
      apply_theme: "sac_story_apply_theme",
      theme_create: "sac_theme_create",
      theme_update: "sac_theme_update",
      theme_capture: "sac_theme_capture",
      header_create: "sac_composite_header_create",
    },
  },
  {
    name: "sac_story_script",
    purpose: "Story scripting and planning actions: script variables, functions and events, data action and multi action objects, Data Action Starter, planning actions (new forecast/plan versions, apply target)",
    ops: {
      variable: "sac_script_variable_set",
      function: "sac_script_function_set",
      event: "sac_script_event_set",
      dataaction: "sac_story_add_dataaction",
      dataaction_starter: "sac_story_add_dataaction_starter",
      multiaction: "sac_story_add_multiaction",
      planning_actions: "sac_story_add_planning_actions",
    },
  },
  {
    name: "sac_story_internals",
    purpose: "Story internals for changes no other tool covers: patch, transform by function, snapshot and restore",
    ops: {
      patch: "sac_story_patch",
      transform: "sac_story_transform",
      snapshot: "sac_story_snapshot",
      restore: "sac_story_restore",
    },
  },
  {
    name: "sac_analyzer",
    purpose: "Data Analyzer insights: create, read values, update",
    ops: {
      create: "sac_insight_create",
      get: "sac_insight_get",
      update: "sac_insight_update",
    },
  },
  {
    name: "sac_plan_data",
    purpose: "Plan data in SAC planning models: read, write (distribution, rounding), copy with factors, compare versions, publish, revert, history and undo",
    ops: {
      read: "sac_plan_read",
      write: "sac_plan_write",
      copy: "sac_plan_copy",
      compare: "sac_plan_compare",
      publish: "sac_plan_publish",
      revert: "sac_plan_revert",
      history: "sac_plan_history",
      undo: "sac_plan_undo",
    },
  },
  {
    name: "sac_plan_version",
    purpose: "Versions and data locking: list versions, create (private or public) and delete versions, lock/open periods, lock states",
    ops: {
      list: "sac_plan_versions",
      create: "sac_plan_version_create",
      delete: "sac_plan_version_delete",
      lock: "sac_plan_lock",
      lock_states: "sac_plan_lock_states",
    },
  },
  {
    name: "sac_dataaction",
    purpose: "Data actions and multi actions: create (steps, templates, parameters), read, update, run (with dry run), multi actions create/read/run/status",
    ops: {
      create: "sac_dataaction_create",
      get: "sac_dataaction_get",
      update: "sac_dataaction_update",
      run: "sac_dataaction_run",
      multiaction_create: "sac_multiaction_create",
      multiaction_get: "sac_multiaction_get",
      multiaction_run: "sac_multi_action_execute",
      multiaction_status: "sac_multi_action_get_status",
    },
  },
  {
    name: "sac_model",
    purpose: "Models: create planning models (native or Seamless) and live models, members, dimensions, hierarchies, currency, data reload, expose in Datasphere, public dimensions",
    ops: {
      create: "sac_planning_model_create",
      live: "sac_live_model_create",
      members: "sac_model_members_set",
      dimension: "sac_model_dimension_add",
      hierarchy: "sac_model_hierarchy_set",
      currency: "sac_model_currency_set",
      reload: "sac_model_data_reload",
      expose: "sac_model_expose",
      public_dimension_create: "sac_public_dimension_create",
      public_dimension_members: "sac_public_dimension_members_set",
    },
  },
  {
    name: "sac_import",
    purpose: "Load data: a CSV/Excel file in one call (csv), and the public Data Import API (models, jobs, public dimensions, currency and unit conversions)",
    ops: {
      csv: "sac_import_csv",
      oneclick: "sac_import_oneclick",
      list_models: "sac_import_list_models",
      get_model: "sac_import_get_model",
      get_model_metadata: "sac_import_get_model_metadata",
      create_job: "sac_import_create_job",
      list_jobs: "sac_import_list_jobs",
      upload_data: "sac_import_upload_data",
      validate_job: "sac_import_validate_job",
      run_job: "sac_import_run_job",
      job_status: "sac_import_get_job_status",
      invalid_rows: "sac_import_get_invalid_rows",
      delete_job: "sac_import_delete_job",
      list_public_dimensions: "sac_import_list_public_dimensions",
      get_public_dimension: "sac_import_get_public_dimension",
      public_dimension_metadata: "sac_import_get_public_dimension_metadata",
      public_dimension_job: "sac_import_create_public_dimension_job",
      list_currency_conversions: "sac_import_list_currency_conversions",
      get_currency_conversion: "sac_import_get_currency_conversion",
      currency_conversion_metadata: "sac_import_get_currency_conversion_metadata",
      currency_conversion_job: "sac_import_create_currency_conversion_job",
      list_unit_conversions: "sac_import_list_unit_conversions",
      get_unit_conversion: "sac_import_get_unit_conversion",
      unit_conversion_metadata: "sac_import_get_unit_conversion_metadata",
      unit_conversion_job: "sac_import_create_unit_conversion_job",
    },
  },
  {
    name: "sac_export",
    purpose: "Read data through the public Data Export API (read-only): namespaces, providers, fact and master data, aggregation, differences, subscriptions, audit, currency tables",
    ops: {
      namespaces: "sac_export_list_namespaces",
      namespace: "sac_export_get_namespace",
      providers: "sac_export_list_providers",
      provider_metadata: "sac_export_get_provider_metadata",
      provider_entities: "sac_export_get_provider_entities",
      fact_data: "sac_export_get_fact_data",
      fact_data_aggregation: "sac_export_get_fact_data_aggregation",
      fact_data_difference: "sac_export_get_fact_data_difference",
      master_data: "sac_export_get_master_data",
      dimension_master: "sac_export_get_dimension_master",
      dimension_hierarchy: "sac_export_get_dimension_master_hierarchy",
      public_dimension_data: "sac_export_get_public_dimension_data",
      data: "sac_export_get_data",
      audit_data: "sac_export_get_audit_data",
      currency_table: "sac_export_get_currency_table",
      conversion_rates: "sac_export_get_conversion_rates",
      admin_metadata: "sac_export_admin_metadata",
      subscriptions: "sac_export_list_subscriptions",
      subscription: "sac_export_get_subscription",
      provider_subscriptions: "sac_export_list_provider_subscriptions",
      subscription_create: "sac_export_create_subscription",
      subscription_delete: "sac_export_delete_subscription",
    },
  },
  {
    name: "sac_admin",
    purpose: "Administration through the public APIs: users and teams (SCIM), content transport, schedules, calendar events and tasks, translation, audit export, monitoring",
    ops: {
      users: "sac_users_list",
      user: "sac_users_get",
      user_create: "sac_users_create",
      user_update: "sac_users_update",
      user_patch: "sac_users_patch",
      user_delete: "sac_users_delete",
      users_bulk: "sac_users_bulk",
      teams: "sac_teams_list",
      team_create: "sac_teams_create",
      team_patch: "sac_teams_patch",
      transport_export: "sac_transport_create_export_job",
      transport_import: "sac_transport_create_import_job",
      transport_status: "sac_transport_get_job_status",
      transport_item: "sac_transport_get_content_item",
      transport_delete: "sac_transport_delete_content",
      transport_permissions: "sac_transport_get_permissions",
      transport_move: "sac_transport_move_item",
      schedule_template: "sac_schedule_get_template",
      schedule_create: "sac_schedule_create",
      schedule_update: "sac_schedule_update",
      schedule_delete: "sac_schedule_delete",
      calendar_event: "sac_calendar_get_event",
      calendar_update: "sac_calendar_update_event",
      calendar_copy: "sac_calendar_copy_event",
      calendar_task_create: "sac_calendar_create_task",
      calendar_task_delete: "sac_calendar_delete_task",
      translation_artifacts: "sac_translation_list_artifacts",
      translation_artifact: "sac_translation_get_artifact",
      translation_xliff: "sac_translation_download_xliff",
      translation_xliff_bulk: "sac_translation_download_xliff_bulk",
      audit_export: "sac_audit_export",
      monitoring: "sac_monitoring_get",
    },
  },
  {
    name: "sac_session",
    purpose: "Browser session and recording: login, status, close, screenshot, record what the SAC UI sends (capture start/stop/list/get/save)",
    ops: {
      login: "sac_browser_login",
      status: "sac_browser_status",
      close: "sac_browser_close",
      screenshot: "sac_browser_screenshot",
      ui: "sac_browser_ui",
      capture_start: "sac_capture_start",
      capture_stop: "sac_capture_stop",
      capture_list: "sac_capture_list",
      capture_get: "sac_capture_get",
      capture_save: "sac_capture_save",
      capture_saved: "sac_capture_saved",
    },
  },
];

export const DESCRIBE_TOOL = "sac_describe";
const DISCRIMINATOR = "operation";
/** Parameter descriptions longer than this are cut to whole leading sentences. */
const DESCRIPTION_LIMIT = 120;

export function toolMode(): "focused" | "full" {
  return config.toolMode;
}

const memberIndex = new Map<string, { tool: string; op: string }>(); // full tool → focused call
for (const s of FOCUSED_TOOLS) for (const [op, full] of Object.entries(s.ops)) memberIndex.set(full, { tool: s.name, op });

/** Full tool names in a text → `sac_x(operation: "y")`. */
export function translateToolNames(text: string): string {
  return text.replace(/\bsac_[a-z_]+\b/g, (name) => {
    const m = memberIndex.get(name);
    return m ? `${m.tool}(${DISCRIMINATOR}: "${m.op}")` : name;
  });
}

const SENTENCE_END = "(?<!\\b(?:e\\.g|i\\.e|z\\.B|vs))[.!?](?=\\s|$)";

function firstSentence(text: string, max = 160): string {
  const cut = text.replace(/\s+/g, " ").trim();
  const end = cut.search(new RegExp(SENTENCE_END));
  const sentence = end > 0 ? cut.slice(0, end + 1) : cut;
  return sentence.length > max ? `${sentence.slice(0, max - 1).trimEnd()}…` : sentence;
}

function leadingSentences(text: string, max: number): string {
  const cut = text.replace(/\s+/g, " ").trim();
  if (cut.length <= max) return cut;
  let out = "";
  for (const m of cut.matchAll(new RegExp(`.+?${SENTENCE_END}`, "g"))) {
    if (out.length + m[0].length > max) break;
    out += m[0];
  }
  return out.trim() || `${cut.slice(0, max - 1).trimEnd()}…`;
}

function shortDescription(schema: Json): Json {
  if (typeof schema.description !== "string" || schema.description.length <= DESCRIPTION_LIMIT) return schema;
  return { ...schema, description: leadingSentences(schema.description, DESCRIPTION_LIMIT) };
}

interface ToolDef {
  name: string;
  description?: string;
  inputSchema: Json;
  annotations?: Json;
}

export function buildFocusedTools(full: ToolDef[]): ToolDef[] {
  const byName = new Map(full.map((t) => [t.name, t]));
  const covered = new Set<string>();
  const tools: ToolDef[] = [];
  for (const spec of FOCUSED_TOOLS) {
    const members = Object.entries(spec.ops).filter(([, t]) => byName.has(t));
    if (!members.length) continue;
    const properties: Json = {};
    const owners = new Map<string, string[]>();
    const variants = new Map<string, { shape: string; schema: Json; ops: string[] }[]>();
    const lines: string[] = [];
    for (const [op, toolName] of members) {
      covered.add(toolName);
      const def = byName.get(toolName)!;
      const required: string[] = def.inputSchema?.required ?? [];
      const req = required.filter((r) => r !== "allowalteration");
      lines.push(`${op}: ${translateToolNames(firstSentence(def.description ?? "", 64))}${req.length ? ` (${req.join(", ")})` : ""}`);
      for (const [param, schema] of Object.entries<Json>(def.inputSchema?.properties ?? {})) {
        owners.set(param, [...(owners.get(param) ?? []), op]);
        // the structure stays complete (nested objects, enums, item schemas): folding it cost correct calls (test 2026-12-01)
        const { description: _d, ...structure } = schema;
        const shape = JSON.stringify(structure);
        const list = variants.get(param) ?? [];
        const hit = list.find((v) => v.shape === shape);
        if (hit) hit.ops.push(op);
        else list.push({ shape, schema, ops: [op] });
        variants.set(param, list);
      }
    }
    for (const [param, list] of variants) {
      if (list.length === 1) {
        properties[param] = shortDescription(list[0].schema);
        continue;
      }
      // defined differently per operation: every variant, labelled with its operations
      properties[param] = {
        anyOf: list.map((v) => {
          const { description, ...structure } = v.schema;
          const text = typeof description === "string" ? leadingSentences(description, 90) + " " : "";
          return { ...structure, description: `${text}[${v.ops.join(", ")}]` };
        }),
      };
    }
    const ordered: Json = {
      [DISCRIMINATOR]: { type: "string", enum: members.map(([op]) => op), description: `Operation — one of: ${lines.join(" | ")}` },
    };
    for (const [param, schema] of Object.entries<Json>(properties)) {
      const used = owners.get(param) ?? [];
      const def = { ...schema };
      if (typeof def.description === "string") def.description = translateToolNames(def.description);
      if (used.length === 1 && members.length > 2 && typeof def.description === "string") def.description = firstSentence(def.description, 90);
      if (!def.anyOf && used.length < members.length && members.length > 1) {
        const where = used.length <= 3 ? used.join(", ") : `${used.length} of ${members.length} operations`;
        def.description = `${typeof def.description === "string" ? def.description + " " : ""}[${where}]`;
      }
      ordered[param] = def;
    }
    const anyWrite = members.some(([, t]) => !byName.get(t)!.annotations?.readOnlyHint);
    tools.push({
      name: spec.name,
      description:
        `${spec.purpose}. The operation enum lists every operation with what it requires; ` +
        `${DESCRIBE_TOOL}(tool: "${spec.name}", operation: "…") gives the complete description and parameters of one.` +
        (anyWrite ? " Operations that change SAC need allowalteration: true." : ""),
      inputSchema: { type: "object", properties: ordered, required: [DISCRIMINATOR] },
    });
  }
  // tools no group covers (ping, smart_query, expert tools) stay as they are
  for (const t of full) if (!covered.has(t.name)) tools.push({ ...t, description: translateToolNames(t.description ?? "") });
  tools.push({
    name: DESCRIBE_TOOL,
    description:
      "Describe the focused tools: without arguments the catalogue of every tool and its operations; with tool and operation the complete description and parameter schema of that operation (call it before using an operation whose parameters are folded).",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: 'A focused tool name, e.g. "sac_chart".' },
        operation: { type: "string", description: "The operation." },
      },
    },
  });
  return tools;
}

function describe(args: Json, full: ToolDef[]): string {
  const byName = new Map(full.map((t) => [t.name, t]));
  const spec = FOCUSED_TOOLS.find((s) => s.name === args?.tool);
  if (!spec) {
    return FOCUSED_TOOLS.map((s) => `${s.name} — ${s.purpose}\n  operations: ${Object.keys(s.ops).filter((op) => byName.has(s.ops[op])).join(", ")}`).join("\n");
  }
  const op = args?.operation;
  if (!op || !spec.ops[op]) return `${spec.name}: operation must be one of ${Object.keys(spec.ops).join(", ")}`;
  const def = byName.get(spec.ops[op]);
  if (!def) return `${spec.name}(operation: "${op}") is not available here.`;
  return `${spec.name}(operation: "${op}")  [full tool: ${def.name}]\n\n${translateToolNames(def.description ?? "")}\n\nParameters (JSON schema):\n${JSON.stringify({ ...def.inputSchema, $schema: undefined }, null, 1)}`;
}

function translateDeep(v: Json): Json {
  if (typeof v === "string") return translateToolNames(v);
  if (Array.isArray(v)) return v.map(translateDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, translateDeep(x)]));
  return v;
}

/** JSON results: translate the string values and serialise again (a translation adds quotes that would break the JSON) */
function translateText(text: string): string {
  const t = text.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      const indent = /\n( +)"/.exec(text)?.[1].length ?? (text.includes("\n") ? 2 : 0);
      return JSON.stringify(translateDeep(JSON.parse(text)), null, indent || undefined);
    } catch {
      /* not JSON after all */
    }
  }
  return translateToolNames(text);
}

function translateResult(res: Json): Json {
  if (!res?.content) return res;
  return { ...res, content: res.content.map((c: Json) => (c?.type === "text" && typeof c.text === "string" ? { ...c, text: translateText(c.text) } : c)) };
}

/** Replace tools/list and tools/call on the low-level server with the focused surface (after all tools are registered). */
export function installFocusedSurface(mcp: McpServer): void {
  if (toolMode() !== "focused") return;
  const low: Json = mcp.server;
  const handlers: Map<string, Json> = low._requestHandlers;
  const origList = handlers.get("tools/list");
  const origCall = handlers.get("tools/call");
  if (!origList || !origCall) return;
  let fullCache: ToolDef[] | undefined;
  let focusedCache: ToolDef[] | undefined;
  const fullTools = async (extra: Json): Promise<ToolDef[]> => (fullCache ??= (await origList({ method: "tools/list", params: {} }, extra)).tools);
  low.setRequestHandler(ListToolsRequestSchema, async (_req: Json, extra: Json) => ({ tools: (focusedCache ??= buildFocusedTools(await fullTools(extra))) }));
  low.setRequestHandler(CallToolRequestSchema, async (req: Json, extra: Json) => {
    const name: string = req.params.name;
    const args: Json = req.params.arguments ?? {};
    if (name === DESCRIBE_TOOL) return { content: [{ type: "text", text: describe(args, await fullTools(extra)) }] };
    const spec = FOCUSED_TOOLS.find((s) => s.name === name);
    if (!spec) return translateResult(await origCall(req, extra));
    const op = args[DISCRIMINATOR];
    const target = typeof op === "string" ? spec.ops[op] : undefined;
    if (!target) {
      return { content: [{ type: "text", text: `${name}: operation must be one of ${Object.keys(spec.ops).join(", ")} (got ${JSON.stringify(op)}).` }], isError: true };
    }
    const rest = { ...args };
    delete rest[DISCRIMINATOR];
    return translateResult(await origCall({ ...req, params: { ...req.params, name: target, arguments: rest } }, extra));
  });
}
