/**
 * Content tools — Stories, Resources, FileRepository, Repositories, WidgetQuery
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sacGet, sacPost, sacPatch, sacDelete } from "../auth/sac-client.js";
import { getConfig, toolSuccess, toolError, buildODataQuery } from "./_helpers.js";
import { browser } from "../browser/session.js";
import { loadStory, outlineNames } from "../story/content.js";
import { forecastView, gridToRows } from "../story/griddata.js";
import { downloadAddinWorkbook, listAddinWorkbooks } from "../story/addinworkbook.js";
import { config } from "../config.js";

export function registerContentTools(server: McpServer): void {
  server.tool(
    "sac_addin_workbooks",
    `Workbooks of the SAP Analytics Cloud add-in for Microsoft Excel stored on the tenant (Files type "Add-in Workbook").
action list: resource id, name, description, folder, owner, changed at (folderId / search to narrow). action download:
writes the workbook (.xlsx, or .xlsm with VBA macros) to a local file and returns the path — hand it to an Excel tool
to read or change it. Saving back to the tenant is not available yet (only the add-in itself saves).`,
    {
      action: z.enum(["list", "download"]),
      folderId: z.string().optional().describe("list: only this folder (and below)"),
      search: z.string().optional().describe("list: text in name or description"),
      resourceId: z.string().optional().describe("download: the workbook's resource id"),
      target: z.string().optional().describe("download: file path or folder (default ~/Downloads, file name from SAC)"),
    },
    async ({ action, folderId, search, resourceId, target }) => {
      try {
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        if (action === "list") {
          const workbooks = await listAddinWorkbooks({ folderId, search });
          return toolSuccess({ count: workbooks.length, workbooks });
        }
        if (!resourceId) throw new Error("download needs resourceId (from action list)");
        return toolSuccess(await downloadAddinWorkbook(resourceId, target));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/stories ─────────────────────────────────────────
  server.tool(
    "sac_stories_list",
    `List stories via GET /api/v1/stories.
WARNING: This endpoint does NOT support OData filtering. All query parameters ($filter, $top, $orderby, etc.) are silently ignored by the SAC API — it always returns every story on the tenant (3000+). The response does NOT include an 'owner' field.
Response fields per story: storyId, name, createdBy, changedBy (and optionally model metadata).
TO FILTER STORIES BY USER OR TYPE use sac_filerepository_list instead, which supports real OData $filter on createdBy, modifiedBy, resourceType, createdTime, etc.`,
    {
      includeModels: z.boolean().optional().describe("Include model metadata for each story"),
    },
    async (args) => {
      try {
        const cfg = getConfig();
        const params = new URLSearchParams();
        if (args.includeModels) params.append("include", "models");
        const qs = params.toString() ? `?${params.toString()}` : "";
        const result = await sacGet(cfg, `/api/v1/stories${qs}`);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── POST /api/v1/stories?copyFrom=<id> ─────────────────────────
  server.tool(
    "sac_stories_copy",
    "Copy a story.",
    {
      sourceStoryId: z.string().describe("Source story ID"),
      copyToFolder: z.string().optional().describe("Target folder"),
      newName: z.string().optional().describe("Name for copy"),
      allowalteration: z.boolean().optional().describe("Must be true to execute"),
    },
    async ({ sourceStoryId, copyToFolder, newName, allowalteration }) => {
      if (!allowalteration) {
        return toolError("Security Requirement: This operation changes data. Please confirm by calling again with 'allowalteration=true'.");
      }
      try {
        const cfg = getConfig();
        let path = `/api/v1/stories?copyFrom=${encodeURIComponent(sourceStoryId)}`;
        if (copyToFolder) path += `&copyTo=${encodeURIComponent(copyToFolder)}`;
        const body = newName ? { name: newName } : undefined;
        const result = await sacPost(cfg, path, body);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── PATCH /api/v1/stories/<id> ──────────────────────────────────
  server.tool(
    "sac_stories_rename",
    "Rename a story.",
    {
      storyId: z.string().describe("Story ID"),
      newName: z.string().describe("New name"),
      allowalteration: z.boolean().optional().describe("Must be true to execute"),
    },
    async ({ storyId, newName, allowalteration }) => {
      if (!allowalteration) {
        return toolError("Security Requirement: This operation changes data. Please confirm by calling again with 'allowalteration=true'.");
      }
      try {
        const cfg = getConfig();
        const result = await sacPatch(cfg, `/api/v1/stories/${encodeURIComponent(storyId)}`, { name: newName });
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── DELETE /api/v1/stories/<id> ─────────────────────────────────
  server.tool(
    "sac_stories_delete",
    "Delete a story.",
    {
      storyId: z.string().describe("Story ID"),
      allowalteration: z.boolean().optional().describe("Must be true to execute"),
    },
    async ({ storyId, allowalteration }) => {
      if (!allowalteration) {
        return toolError("Security Requirement: This operation changes data. Please confirm by calling again with 'allowalteration=true'.");
      }
      try {
        const cfg = getConfig();
        await sacDelete(cfg, `/api/v1/stories/${encodeURIComponent(storyId)}`);
        return toolSuccess({ deleted: true });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/$metadata ───────────────────────────────────────
  server.tool(
    "sac_metadata_get",
    "Get OData metadata document for the SAC REST API.",
    {},
    async () => {
      try {
        const cfg = getConfig();
        const result = await sacGet(cfg, "/api/v1/$metadata");
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/Resources ───────────────────────────────────────
  server.tool(
    "sac_resources_list",
    "List resources via GET /api/v1/Resources (OData v2, returns XML/Atom format — not recommended for filtering). Use sac_filerepository_list for JSON responses with working OData $filter support.",
    {
      $top: z.number().optional().default(20).describe("Max results (default 20)"),
      $skip: z.number().optional().describe("Skip N results"),
      $filter: z.string().optional().describe("OData filter"),
      $orderby: z.string().optional().describe("e.g. 'name desc'"),
      $select: z.string().optional().describe("Comma-separated fields"),
      $expand: z.string().optional().describe("Expand related entities"),
      $inlinecount: z.enum(["allpages", "none"]).optional().describe("Include total count"),
      $format: z.enum(["json", "xml"]).optional().describe("Response format"),
    },
    async (args) => {
      try {
        const cfg = getConfig();
        const top = args.$top ?? 20;
        const queryArgs = { ...args, $top: top };
        const qs = buildODataQuery(queryArgs as Record<string, string | number | boolean | undefined>);
        const result = await sacGet(cfg, `/api/v1/Resources${qs}`);

        if (Array.isArray(result) && result.length > top) {
          return toolSuccess(result.slice(0, top));
        }
        if (result && typeof result === 'object' && 'value' in result && Array.isArray((result as any).value)) {
          const val = (result as any).value;
          if (val.length > top) {
            return toolSuccess({ ...result, value: val.slice(0, top) });
          }
        }

        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/Resources('<id>') ───────────────────────────────
  server.tool(
    "sac_resources_get",
    "Get a single resource by ID.",
    {
      resourceId: z.string().describe("Resource ID"),
    },
    async ({ resourceId }) => {
      try {
        const cfg = getConfig();
        const result = await sacGet(cfg, `/api/v1/Resources('${encodeURIComponent(resourceId)}')`);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/filerepository/Resources ────────────────────────
  server.tool(
    "sac_filerepository_list",
    `List story types, enumerate content types, and filter file repository resources via GET /api/v1/filerepository/Resources.
Use to list all story types (standard story, story template, analytic application), enumerate design experiences (Classic vs Optimized), or filter stories/apps by user, date, or type. OData $filter, $top, $orderby, $select, $count all work.
IMPORTANT — visibility scope:
  By default (applyManagePrivilege=false), only content the service account has Read access to is returned (typically a small subset of tenant content).
  Set applyManagePrivilege=true to get ALL tenant content (all users' private folders, public folders, workspaces) — requires the service account to have the "Manage" permission for Private Files and Public Files.
  Always use applyManagePrivilege=true when the user wants to search/list across the whole tenant.
Response fields: resourceId, objectId, name, description, resourceType, resourceSubtype, createdTime, createdBy, modifiedTime, modifiedBy, folderType, workspaceId, workspaceName, openURL, isMobile, isFeatured.
Filterable fields: resourceType (values: STORY, APPLICATION, DATAACTION, PLANNINGSEQUENCE, MULTIACCOUNT, DIMENSION, ANALYTIC_MODEL), createdBy (exact username/ID), modifiedBy, createdTime, modifiedTime, name, folderType (PUBLIC, PRIVATE, SYSTEM, INPUT_SCHEDULE).
STORY TYPES — resourceSubtype and objectId encoding:
  resourceSubtype="" (empty)  → standard story (covers both Classic and Optimized design experience)
  resourceSubtype="TEMPLATE"  → story template
  resourceSubtype="APPLICATION" → Analytic Application (scripted, code-based)
  Design experience is NOT in resourceSubtype — it is encoded in the objectId prefix:
    objectId prefix "t.D:" → Classic design experience (legacy)
    objectId prefix "t.B:" → Optimized design experience (recommended, newer)
  To list story types: $select=name,resourceSubtype,objectId and $orderby=resourceSubtype asc — groups stories by subtype and lets you read the objectId prefix for design experience.
Filter examples:
  $filter=resourceType eq 'STORY' — all stories
  $filter=resourceType eq 'STORY' and createdBy eq 'USERNAME' — stories by a specific user
  $filter=resourceType eq 'STORY' and modifiedBy eq 'USERNAME' — stories last modified by user
  $filter=resourceType eq 'STORY' and createdTime gt 2024-01-01T00:00:00Z — recently created
WORKSPACE / TEAM FILES: To list all workspaces (team files spaces), filter by folderType eq 'INPUT_SCHEDULE' and workspaceId ne null. This returns exactly one entry per workspace with its workspaceId and workspaceName. Example: $filter=folderType eq 'INPUT_SCHEDULE' and workspaceId ne null with $select=workspaceId,workspaceName and $orderby=workspaceName asc.`,
    {
      applyManagePrivilege: z.boolean().optional().default(true).describe("true = return all tenant content (requires Manage permission); false = return only service account's own content. Default true for tenant-wide queries."),
      $top: z.number().optional().default(20).describe("Max results (default 20)"),
      $skip: z.number().optional().describe("Skip N results"),
      $filter: z.string().optional().describe("OData filter expression. Filterable fields: resourceType, createdBy, modifiedBy, createdTime, modifiedTime, name, folderType"),
      $orderby: z.string().optional().describe("e.g. 'createdTime desc' or 'name asc'"),
      $select: z.string().optional().describe("Comma-separated fields to return"),
      $count: z.boolean().optional().describe("Include total count in response (@odata.count)"),
    },
    async (args) => {
      try {
        const cfg = getConfig();
        const top = args.$top ?? 20;
        // Build query string manually using encodeURIComponent (%20 for spaces)
        // URLSearchParams encodes spaces as '+' which breaks OData $filter expressions
        const parts: string[] = [];
        const enc = encodeURIComponent;
        parts.push(`applyManagePrivilege=${(args.applyManagePrivilege ?? true).toString()}`);
        parts.push(`$top=${top}`);
        if (args.$skip) parts.push(`$skip=${args.$skip}`);
        if (args.$filter) parts.push(`$filter=${enc(args.$filter)}`);
        if (args.$orderby) parts.push(`$orderby=${enc(args.$orderby)}`);
        if (args.$select) parts.push(`$select=${enc(args.$select)}`);
        if (args.$count) parts.push(`$count=true`);
        const result = await sacGet(cfg, `/api/v1/filerepository/Resources?${parts.join("&")}`);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/Repositories ────────────────────────────────────
  server.tool(
    "sac_repositories_list",
    "List repositories. Supports OData query params.",
    {
      $top: z.number().optional().default(20).describe("Max results (default 20)"),
      $skip: z.number().optional().describe("Skip N results"),
      $filter: z.string().optional().describe("OData filter"),
      $orderby: z.string().optional().describe("e.g. 'name desc'"),
      $select: z.string().optional().describe("Comma-separated fields"),
      $expand: z.string().optional().describe("Expand related entities"),
      $inlinecount: z.enum(["allpages", "none"]).optional().describe("Include total count"),
      $format: z.enum(["json", "xml"]).optional().describe("Response format"),
    },
    async (args) => {
      try {
        const cfg = getConfig();
        const top = args.$top ?? 20;
        const queryArgs = { ...args, $top: top };
        const qs = buildODataQuery(queryArgs as Record<string, string | number | boolean | undefined>);
        const result = await sacGet(cfg, `/api/v1/Repositories${qs}`);

        if (Array.isArray(result) && result.length > top) {
          return toolSuccess(result.slice(0, top));
        }
        if (result && typeof result === 'object' && 'value' in result && Array.isArray((result as any).value)) {
          const val = (result as any).value;
          if (val.length > top) {
            return toolSuccess({ ...result, value: val.slice(0, top) });
          }
        }
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  // ── GET /api/v1/widgetquery/getWidgetData ───────────────────────
  server.tool(
    "sac_widget_get_data",
    `Values a story shows: opens the story (view mode) in the browser and returns the result set each widget received —
rows, columns (measures / column members) and values, with all story, page and input-control filters (and filters set
by startup scripts) applied. widgets: outline names (e.g. TA_ABWEICHUNG_JE_REGION_001); omitted = all data widgets.
Read-only; use it to check dashboards against sac_plan_read instead of screenshots.`,
    {
      storyId: z.string().describe("Story ID"),
      widgets: z.array(z.string()).optional().describe("Outline names; default all"),
      maxRows: z.number().int().min(1).max(5000).optional().describe("Rows per widget (default 100)"),
      raw: z.boolean().optional().describe("Also return the raw InA grid (debugging)"),
    },
    async ({ storyId, widgets, maxRows, raw }) => {
      try {
        const story = await loadStory(storyId);
        const names = outlineNames(story.content);
        const wanted = widgets?.length
          ? widgets.map((n) => {
              const hit = [...names.entries()].find(([, v]) => v.name === n);
              if (!hit) throw new Error(`No widget named '${n}'`);
              return hit[0];
            })
          : undefined;
        const grids = await browser.storyData(storyId, { waitFor: wanted });
        const want = wanted
          ? wanted
          : // SAC's own helper queries (e.g. "udm") have no widget; input controls only list their members
            [...grids.keys()].filter((id) => names.has(id) && !/^C?IC_/.test(names.get(id)!.name));
        const out: Record<string, unknown> = {};
        for (const id of want) {
          const name = names.get(id)?.name ?? id;
          const g = grids.get(id);
          if (!g) {
            out[name] = { error: "no data received (not a data widget, hidden, or did not load)" };
            continue;
          }
          const parsed = gridToRows(g);
          // forecast layout tables: the visible columns (actual before the cut-over, then forecast) and the year's sum
          const layout = forecastLayoutOf(story.content, id);
          if (layout) {
            const view = forecastView(parsed, layout);
            out[name] = { ...view, rows: view.rows.slice(0, maxRows ?? 100), ...(raw ? { raw: g } : {}) };
            continue;
          }
          const { columnKeys: _keys, ...rest } = parsed;
          void _keys;
          // variance members come back under their calculation id — name them like the chart does
          const vnames = varianceNames(story.content, id);
          const rename = (s: string) => vnames.get(s) ?? s;
          out[name] = {
            ...rest,
            columns: rest.columns.map(rename),
            rows: parsed.rows.slice(0, maxRows ?? 100).map((r) => ({ ...r, values: Object.fromEntries(Object.entries(r.values).map(([k, v]) => [rename(k), v])) })),
            ...(raw ? { raw: g } : {}),
          };
        }
        return toolSuccess({ storyId, widgets: out });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}

/** forecastLayout settings of a table widget (by widget id), if it uses SAC's forecast layout. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function forecastLayoutOf(content: any, widgetId: string): unknown {
  for (const page of content.entities.find((e: { type?: string }) => e?.type === "story")?.data?.pages ?? []) {
    const reg = page?.content?.widgets?.find((w: { id?: string }) => w?.id === widgetId);
    if (!reg) continue;
    const entity = content.entities.find((e: { id?: string }) => e?.id === reg.definition?.entityId);
    for (const seg of entity?.data?.content?.segments ?? []) if (seg?.dataRegion?.forecastLayout?.type === "forecast") return seg.dataRegion.forecastLayout;
  }
  return undefined;
}

/** Calculation id → readable name for the variances of a chart ("Abweichung % (A vs B)"). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function varianceNames(content: any, widgetId: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const page of content.entities.find((e: { type?: string }) => e?.type === "story")?.data?.pages ?? []) {
    const reg = page?.content?.widgets?.find((w: { id?: string }) => w?.id === widgetId);
    for (const v of reg?.definition?.vizDefinition?.variances ?? []) {
      for (const c of v.calculations ?? []) {
        const id = JSON.parse(c.id ?? "[{}]")[0]?.calculationId;
        if (id) out.set(id, `Abweichung${c.calculationType === "percentage" ? " %" : ""} (${v.reference?.measureCaption ?? "A"} vs ${v.base?.measureCaption ?? "B"})`);
      }
    }
  }
  return out;
}
