/**
 * Plan data directly (no story, no UI): read and set values of SAC planning models (incl. Seamless Planning).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { browser } from "../browser/session.js";
import { assertWritable, config } from "../config.js";
import {
  compareVersions,
  createPrivateVersion, createPublicVersion,
  deletePrivateVersion,
  listVersions,
  publishVersion,
  previewVersion,
  readPlanCell,
  revertVersion,
  undoVersion,
  versionHistory,
  writePlanCell,
  writePlanCells,
} from "../story/planwrite.js";
import { lockStates, setLock } from "../story/datalocking.js";
import { copyPlanData } from "../story/plancopy.js";
import { ALTERATION_MSG, toolError, toolSuccess } from "./_helpers.js";

const cell = {
  model: z.string().describe("Planning model: name or id (C…)"),
  version: z.string().describe("Version, e.g. F01.2025, Plan, Actual (description or id)"),
  measure: z.string().describe("Measure, e.g. Quantity_Sold or its description"),
  members: z
    .record(z.string(), z.union([z.string(), z.array(z.string())]))
    .default({})
    .describe("Dimension → member (id or description), e.g. {DJ_State: 'California', DJ_Product_Category: 'Carbonated Drinks'}; a list = their total; a hierarchy node (e.g. DE) stands for its leaves (written proportionally); omitted dimensions = all"),
  period: z.string().optional().describe("Time of the planning time dimension: 'Q1 2025', 'H2 2025', '2025', '2025-03'"),
};

export function registerPlanningDataTools(server: McpServer): void {
  server.tool(
    "sac_plan_read",
    "Read the current value of a (possibly aggregated) planning cell — e.g. Quantity_Sold for California, Carbonated Drinks, F01.2025, Q1 2025. Works on public and private versions (private: name or id from sac_plan_versions). compareTo reads the same cell in another version and returns the difference and %.",
    { ...cell, compareTo: z.string().optional().describe("Second version for a comparison, e.g. 'Plan' when reading a scenario") },
    async ({ compareTo, ...args }) => {
      try {
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        if (compareTo) {
          const a = await readPlanCell(args);
          const b = await readPlanCell({ ...args, version: compareTo });
          const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
          return toolSuccess({ ...a, compareTo: { version: b.cell.version, value: b.value }, diff: r6(a.value - b.value), percent: b.value ? r6(((a.value - b.value) / Math.abs(b.value)) * 100) : null });
        }
        return toolSuccess(await readPlanCell(args));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_write",
    `Plan a value without opening a story: set an (aggregated) cell to a value, change it by a percentage or by a delta.
SAC distributes it to the detail level like a table entry (proportionally to existing values, e.g. a quarter to its
months and a category to its products). Public versions are put into edit mode; the change stays UNPUBLISHED (visible
to the user only) until it is published in SAC. Use dryRun to preview before/after first.
Choose the distribution with distributeBy + mode: "DE to 1.2 million in the ratio of the actuals" → members {Region: 'DE'},
value 1200000, distributeBy ['Region'], mode reference, referenceVersion 'Actual', referencePeriod '2026';
"−20,000 evenly over the months of Q3" → delta -20000, period 'Q3 2027', distributeBy ['Date'], mode even, decimals 0.
Use decimals 0 for whole amounts/pieces. dryRun lists the parts before writing (compact: changed parts, largest
first; verbose for all).
Several cells of one measure in ONE call: cells [{members, period, value|percent|delta}, …] — e.g. Nov and Dec of five
stores = 10 cells; members/period at top level are shared, each cell adds or overrides them. Leaf cells are written as
one data action (one undo step).
Examples: value 5000000 for Q1 2025 / California / Carbonated Drinks; percent 10 on all quantities of Nevada in 2025.`,
    {
      ...cell,
      value: z.number().optional().describe("Target value of the cell"),
      percent: z.number().optional().describe("Change in %, e.g. 10 or -5"),
      delta: z.number().optional().describe("Absolute change"),
      distributeBy: z
        .array(z.string())
        .optional()
        .describe("Split the value explicitly across these dimensions, each part written as its own cell, e.g. ['Region'] or ['Date'] (= months of period). Several = their combinations; all dimensions = leaf cells"),
      mode: z
        .enum(["proportional", "even", "reference"])
        .optional()
        .describe("With distributeBy: proportional to current values (default), even (equal parts), reference (shares of referenceVersion, e.g. last year's Actual)"),
      referenceVersion: z.string().optional().describe("mode reference: version whose values give the shares, e.g. 'Actual'"),
      referencePeriod: z.string().optional().describe("mode reference: time range of the reference, e.g. '2026' when planning 2027 (months matched by position); default = period"),
      decimals: z.number().int().min(0).max(7).optional().describe("Round to n decimals (0 = whole numbers): values (value/percent) or changes (delta), down to the leaf cells below the parts; parts and total stay exact (rest spread by largest remainder)"),
      cells: z
        .array(
          z.object({
            members: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
            period: z.string().optional(),
            value: z.number().optional(),
            percent: z.number().optional(),
            delta: z.number().optional(),
          }),
        )
        .optional()
        .describe("Several cells in one call (instead of value/percent/delta): each {members, period, value|percent|delta}; shared members/period from the top level"),
      verbose: z.boolean().optional().describe("distributeBy: list every part (default: compact — changed parts only, largest first, at most 15)"),
      dryRun: z.boolean().optional().describe("Only compute before/target (and the parts with distributeBy), write nothing"),
      allowalteration: z.boolean().optional(),
    },
    async ({ value, percent, delta, distributeBy, mode, referenceVersion, referencePeriod, decimals, cells, verbose, dryRun, allowalteration, ...c }) => {
      if (!dryRun && !allowalteration) return toolError(ALTERATION_MSG);
      try {
        if (!dryRun) assertWritable("plan data");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        const note = dryRun ? "Preview – nothing written." : "Written, NOT published yet (visible to you only). Publish in SAC: Publish Data.";
        if (cells?.length) {
          if (value !== undefined || percent !== undefined || delta !== undefined || distributeBy?.length) return toolError("cells replaces value/percent/delta and cannot be combined with distributeBy");
          return toolSuccess({ ...(await writePlanCells(c, cells, dryRun, decimals)), note });
        }
        const r = await writePlanCell(c, { value, percent, delta }, dryRun, { distributeBy, mode, referenceVersion, referencePeriod, decimals });
        if (r.parts && !verbose && r.parts.length > 15) {
          const total = r.parts.length;
          const changed = r.parts.filter((p) => p.change !== 0).sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
          const shown = changed.slice(0, 15);
          const partsSummary = { total, changed: changed.length, unchanged: total - changed.length, shown: shown.length, hint: "verbose: true lists every part" };
          return toolSuccess({ ...r, parts: shown, partsSummary, note });
        }
        return toolSuccess({ ...r, note: dryRun ? "Preview – nothing written." : "Written, NOT published yet (visible to you only). Publish in SAC: Publish Data." });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_publish",
    `Publish the unpublished planning changes of a version (what "Publish Data" does) — makes them visible to everyone.
Always call with dryRun: true first and show the user the result (changed cells, published → new per measure and per
member, largest changes); publish only after the user explicitly agreed. dryRun writes nothing.`,
    {
      model: z.string(),
      version: z.string(),
      dryRun: z.boolean().optional().describe("Only list what publishing would change (edit copy vs. published data, cell by cell)"),
      period: z.string().optional().describe("dryRun: limit to a time range, e.g. '2027' or 'Q3 2027'"),
      by: z.string().optional().describe("dryRun: dimension for the breakdown (default: first non-time dimension)"),
      top: z.number().optional().describe("dryRun: number of largest cell changes to list (default 10)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, version, dryRun, period, by, top, allowalteration }) => {
      if (dryRun) {
        try {
          await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
          return toolSuccess({ dryRun: true, ...(await previewVersion(model, version, { period, by, top })) });
        } catch (err) {
          return toolError(err);
        }
      }
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("publish plan data");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await publishVersion(model, version));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_versions",
    "List the versions of a planning model: public ones (with unpublishedChanges) and the user's private versions (scenarios), with id, category, owner and source.",
    { model: z.string() },
    async ({ model }) => {
      try {
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await listVersions(model));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_version_create",
    `Create a version as a copy of another version (all data). Default private (scenario, visible only to its owner) —
what "Copy Data to Private Version" does. public: true creates a new public version for everyone (private copy, then
"Publish As"), e.g. plan version P01.2027 from forecast F11.2026, category Planning. Plan it with sac_plan_copy /
sac_plan_write (version = the new name), compare with sac_plan_read compareTo / sac_plan_compare. Example: "Szenario
optimistisch" = Plan + 10 %: create it from Plan, then sac_plan_copy from Plan to the new version with factor 1.1.`,
    {
      model: z.string(),
      name: z.string().describe("Name of the new version, e.g. 'Szenario optimistisch' or 'P01.2027'"),
      source: z.string().describe("Version to copy, e.g. 'Plan' or 'F11.2026'"),
      category: z.enum(["Planning", "Forecast", "Budget", "Actuals", "Rolling Forecast"]).optional().describe("Default: category of the source"),
      public: z.boolean().optional().describe("New public version (visible to everyone) instead of a private one"),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, name, source, category, public: isPublic, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable(isPublic ? "create a public version" : "create a private version");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        if (isPublic) return toolSuccess(await createPublicVersion(model, source, name, category));
        return toolSuccess(await createPrivateVersion(model, source, name, category));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_copy",
    `Copy plan data from one version/period to another with a factor, in one fast server-side step — "Plan 2027 =
Ist 2026 + 5 %", "Forecast H1 2027 = Ist H1 2026, H2 = Plan H2" (two calls), "Budget = Plan". Use this instead of
sac_plan_write for whole versions or years, and instead of writing an advanced formula yourself. Copies cell by cell
(all products, regions … keep their own values), optionally only some measures or members. replace (default true)
clears the target range first. groups: several member groups with their own factor in ONE run, e.g. "Plan 2027 =
2026, Left Bank +25 %, Right Bank +10 %" → groups [{members: {Store: "LEFT_BANK"}, factor: 1.25}, {members: {Store:
"RIGHT_BANK"}, factor: 1.1}] (nodes = their leaves; groups must not overlap). The result stays unpublished; it is one
history step (sac_plan_undo takes it back). Always run with dryRun: true first and show the user source, target now
and target after (per group). Two calls in total — don't plan year-from-year with sac_plan_write.`,
    {
      model: z.string(),
      from: z.object({ version: z.string().describe("Public version, e.g. Actual"), period: z.string().describe("e.g. '2026', 'H1 2026', 'Q3 2026', '2026-03'") }),
      to: z.object({ version: z.string().describe("Public or private version, e.g. Plan"), period: z.string().describe("Same number of months as from, e.g. '2027'") }),
      factor: z.number().positive().optional().describe("Multiply, e.g. 1.05 for +5 %, 0.98 for −2 % (default 1)"),
      measures: z.array(z.string()).optional().describe("Default: all plannable measures"),
      members: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional().describe("Only these members, e.g. {Region: 'DE'} (nodes = their leaves)"),
      groups: z
        .array(z.object({ members: z.record(z.string(), z.union([z.string(), z.array(z.string())])), factor: z.number().positive(), label: z.string().optional() }))
        .optional()
        .describe("Instead of members/factor: member groups with their own factor in one run"),
      decimals: z
        .union([z.number().int().min(0).max(6), z.record(z.string(), z.number().int().min(0).max(6))])
        .optional()
        .describe("Round the target cells, e.g. 0 for whole pieces, or per measure {Menge: 0} (Umsatz stays exact); totals stay exact (largest remainder)"),
      replace: z.boolean().optional().describe("Clear the target range first (default true)"),
      dryRun: z.boolean().optional().describe("Only show source, current and expected target totals and the formula"),
      allowalteration: z.boolean().optional(),
    },
    async (args) => {
      if (!args.dryRun && !args.allowalteration) return toolError(ALTERATION_MSG);
      try {
        if (!args.dryRun) assertWritable("copy plan data");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await copyPlanData(args));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_compare",
    `Compare versions side by side — "compare best case and worst case with the forecast per store": one measure, one
period, optionally split by a dimension (hierarchy nodes get their sum), the first version is the base; returns the
values per version and the difference to the base (absolute and %). Works with private scenarios (sac_plan_version_create)
and unpublished changes. Read-only.`,
    {
      model: z.string(),
      measure: z.string(),
      versions: z.array(z.string()).min(2).describe("First = base, e.g. ['Forecast', 'Best Case', 'Worst Case']"),
      period: z.string().optional().describe("e.g. '2026', 'Q4 2026'"),
      by: z.string().optional().describe("Dimension for the rows, e.g. Filiale"),
    },
    async (args) => {
      try {
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await compareVersions(args));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_version_delete",
    "Delete a version: a private one (scenario), or a public one (e.g. P01.2027) with public: true. Its data is gone for good — confirm with the user first, naming what is in it; for a public version say that it disappears for everyone and from stories filtered to it (its unpublished changes are discarded first). Actual is never deleted.",
    {
      model: z.string(),
      version: z.string().describe("Version name or id"),
      public: z.boolean().optional().describe("Required to delete a public version (after the user confirmed)"),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, version, public: allowPublic, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("delete a version");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await deletePrivateVersion(model, version, { allowPublic }));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_history",
    "Processing steps of a version (Version History): each write, data action or copy with user, time and rows — for a private version or the unpublished changes of a public one. stateId is what sac_plan_undo can go back to.",
    { model: z.string(), version: z.string() },
    async ({ model, version }) => {
      try {
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await versionHistory(model, version));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_undo",
    `Undo the last change(s) of a version step by step — "That was wrong, undo the last change". Default: one
step back — right after a sac_plan_write or sac_plan_copy the whole write, even if it wrote many cells (remembered
across server restarts; if the last change is not known, e.g. made in SAC, it takes back one step and says so). steps counts history steps. redo: true goes forward again; stateId jumps to a state from sac_plan_history (sac_plan_write returns undo.stateIdBefore). Works on private versions and
on the unpublished changes of public versions (sac_plan_revert instead drops ALL unpublished changes). Needs allowalteration: true.`,
    {
      model: z.string(),
      version: z.string(),
      steps: z.number().int().min(1).optional().describe("How many steps (default 1)"),
      redo: z.boolean().optional().describe("Redo instead of undo"),
      stateId: z.string().optional().describe("Jump to this state from sac_plan_history"),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, version, steps, redo, stateId, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("undo plan data");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await undoVersion(model, version, { steps, redo, stateId }));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_lock",
    `Lock (or open again) a public version for a year, quarter or month with SAC data locking — "Lock Actual
2026 against changes". Writes into a locked slice are then refused by SAC. If the model has no data locking yet, it is
switched on and Version + Date become driving dimensions — this changes the model settings; tell the user.
state: locked (nobody writes) or open. "Restricted" (only lock owners write) needs lock owners and is not supported yet.`,
    {
      model: z.string(),
      version: z.string().describe("Public version, e.g. Actual"),
      period: z.string().describe("Year, quarter or month: '2026', 'Q1 2026', '2026-03'"),
      state: z.enum(["locked", "open"]).optional().describe("Default locked"),
      allowalteration: z.boolean().optional(),
    },
    async ({ model, version, period, state, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("data locking");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await setLock(model, version, period, state ?? "locked"));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_lock_states",
    "Data locking states of a version: per year (locked / open / restricted / mixed = parts differ), with period also per quarter of that year.",
    { model: z.string(), version: z.string(), period: z.string().optional().describe("A year, e.g. '2026', for its quarters") },
    async ({ model, version, period }) => {
      try {
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await lockStates(model, version, period));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_plan_revert",
    "Discard all unpublished planning changes of a version (what \"Revert Data\" does). To take back only the last step use sac_plan_undo.",
    { model: z.string(), version: z.string(), allowalteration: z.boolean().optional() },
    async ({ model, version, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("revert plan data");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await revertVersion(model, version));
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
