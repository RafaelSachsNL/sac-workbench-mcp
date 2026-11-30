/**
 * Calendar tools — Get, update, and copy calendar events
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { sacGet, sacPost, sacPatch } from "../auth/sac-client.js";
import { getConfig, toolSuccess, toolError, ALTERATION_MSG } from "./_helpers.js";
import { browser } from "../browser/session.js";
import { assertWritable, config } from "../config.js";
import { createTask, deleteTask, getTask } from "../story/calendar.js";

export function registerCalendarTools(server: McpServer): void {
  server.tool(
    "sac_calendar_get_event",
    "Get a calendar event or task by ID — with assignees, reviewers and the attached stories (task details the public API leaves out).",
    {
      eventId: z.string().describe("Event ID"),
    },
    async ({ eventId }) => {
      try {
        const cfg = getConfig();
        const result = await sacGet(cfg, `/api/v1/calendar/events/${encodeURIComponent(eventId)}`).catch((e) => ({ error: String((e as Error).message ?? e) }));
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        const details = await getTask(eventId).catch(() => undefined);
        return toolSuccess(details ? { ...details, publicApi: result } : result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_calendar_update_event",
    "Update a calendar event (partial).",
    {
      eventId: z.string().describe("Event ID"),
      body: z.record(z.string(), z.unknown()).describe("Fields to update"),
      allowalteration: z.boolean().optional().describe("Must be true to execute"),
    },
    async ({ eventId, body, allowalteration }) => {
      if (!allowalteration) {
        return toolError("Security Requirement: This operation changes data. Please confirm by calling again with 'allowalteration=true'.");
      }
      try {
        const cfg = getConfig();
        const result = await sacPatch(cfg, `/api/v1/calendar/events/${encodeURIComponent(eventId)}`, body);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_calendar_copy_event",
    "Copy an existing calendar event (public API; body needs the source event). To create a new task use sac_calendar_create_task.",
    {
      body: z.record(z.string(), z.unknown()).describe("Event definition"),
      allowalteration: z.boolean().optional().describe("Must be true to execute"),
    },
    async ({ body, allowalteration }) => {
      if (!allowalteration) {
        return toolError("Security Requirement: This operation changes data. Please confirm by calling again with 'allowalteration=true'.");
      }
      try {
        const cfg = getConfig();
        const result = await sacPost(cfg, "/api/v1/calendar/events", body);
        return toolSuccess(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_calendar_create_task",
    `Create a calendar task (General Task) — "Create a planning task 'Review Plan 2027' in the calendar for me due end of
des Monats an". Due date YYYY-MM-DD means the end of that day (timezone default Europe/Berlin). Assignees default to the
current user only; stories are attached as work files the assignee opens from the task. activate (default true) puts it
into the assignees' calendars and notifies them — ask before assigning other people.`,
    {
      name: z.string(),
      due: z.string().describe("Due date: '2026-11-30' (end of day) or '2026-11-30T12:00'"),
      start: z.string().optional().describe("Start, same format; default now"),
      description: z.string().optional(),
      assignees: z.array(z.string()).optional().describe("SAC user ids; default: only you"),
      stories: z.array(z.string()).optional().describe("Stories to attach (name or id), e.g. ['T08_PLAN_STORY']"),
      activate: z.boolean().optional().describe("Default true"),
      timezone: z.string().optional().describe("IANA time zone, default Europe/Berlin"),
      allowalteration: z.boolean().optional(),
    },
    async ({ allowalteration, ...spec }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("create a calendar task");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await createTask(spec));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.tool(
    "sac_calendar_delete_task",
    "Delete a calendar task or event for everyone (what \"Remove → delete and remove from everyone's calendar\" does). Cannot be undone — confirm first.",
    { id: z.string().describe("Calendar item id"), allowalteration: z.boolean().optional() },
    async ({ id, allowalteration }) => {
      if (!allowalteration) return toolError(ALTERATION_MSG);
      try {
        assertWritable("delete a calendar task");
        await browser.ensureLoggedIn({ headless: config.headless, timeoutMs: 30_000 });
        return toolSuccess(await deleteTask(id));
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
