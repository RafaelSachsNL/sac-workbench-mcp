/**
 * Calendar tasks (General Task), recorded from the SAC calendar (2026-11-11). The public calendar API
 * can only copy existing events; the calendar UI uses fpa/calendar:
 *
 *   createItem    {name, desc, type 1, subType "Task", utcStartDate/utcDueDate …}  → item id, inactive (status 101)
 *   updateItem    {files: {add: [story]}, assignees: {add: [user]}, selectedItemIds: [id]}
 *   updateStatus  {id, action 4 (activate), type 1, previousStatus 0}               → status open; assignees are notified
 *   deleteObject  {ids, cancelItem true, deleteForAll true}
 */

import { browser } from "../browser/session.js";
import { contentlib } from "./content.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

async function cal(action: string, data: Json): Promise<Json> {
  const tenant = browser.tenantId;
  const res = await browser.request("POST", `/sap/fpa/services/rest/fpa/calendar?action=${action}&tenant=${encodeURIComponent(tenant ?? "")}`, { action, data });
  if (res.status >= 400) throw new Error(`Calendar ${action} failed (${res.status}): ${JSON.stringify(res.body).slice(0, 800)}`);
  return (res.body as Json)?.data ?? res.body;
}

/** Offset of a time zone at a given instant, in minutes (Europe/Berlin in November → 60). */
function tzOffset(tz: string, at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 60000);
}

/** "2026-11-30" (end of that day) or "2026-11-30T12:00" in the given zone → ISO UTC. */
function toUtc(value: string, tz: string, endOfDay: boolean): string {
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/);
  if (!m) throw new Error(`Date '${value}' not understood — use YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
  const [h, mi] = m[4] ? [Number(m[4]), Number(m[5])] : endOfDay ? [23, 59] : [8, 0];
  const naive = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), h, mi);
  const off = tzOffset(tz, new Date(naive));
  return new Date(naive - off * 60000).toISOString();
}

async function resolveStory(story: string): Promise<{ id: string; name: string; isStory2: boolean }> {
  if (/^[0-9A-F]{32}$/.test(story)) {
    const hits: Json[] = await contentlib("getSearchList", { type: "STORY", value: "*", recentlyAccessed: 500, bIncTemporary: false, spaceId: null });
    const h = (hits ?? []).find((x) => x.resourceId === story);
    return { id: story, name: h?.name ?? story, isStory2: h?.resourceSubtype ? h.resourceSubtype !== "STORY" : true };
  }
  const hits: Json[] = await contentlib("getSearchList", { type: "STORY", value: story, bIncTemporary: false, spaceId: null });
  const exact = (hits ?? []).filter((x) => String(x.name).toLowerCase() === story.toLowerCase());
  if (exact.length !== 1) throw new Error(exact.length ? `Story name '${story}' is ambiguous — pass the story id` : `Story '${story}' not found`);
  return { id: exact[0].resourceId, name: exact[0].name, isStory2: exact[0].resourceSubtype ? exact[0].resourceSubtype !== "STORY" : true };
}

export interface TaskSpec {
  name: string;
  description?: string;
  /** YYYY-MM-DD (end of day) or YYYY-MM-DDTHH:MM */
  due: string;
  /** default: now */
  start?: string;
  /** SAC user ids; default: only the current user */
  assignees?: string[];
  /** stories (id or name) to open from the task */
  stories?: string[];
  /** default true; activation puts the task into the assignees' calendars and notifies them */
  activate?: boolean;
  timezone?: string;
}

export async function createTask(spec: TaskSpec): Promise<Json> {
  const tz = spec.timezone ?? "Europe/Berlin";
  const start = spec.start ? toUtc(spec.start, tz, false) : new Date(Math.ceil(Date.now() / 1_800_000) * 1_800_000).toISOString();
  const due = toUtc(spec.due, tz, true);
  if (due <= start) throw new Error(`Due date ${spec.due} is not after the start`);
  const stories = await Promise.all((spec.stories ?? []).map(resolveStory));

  const created = await cal("createItem", {
    assignToMe: false,
    editable: true,
    distributionAssigneePercentage: 0.75,
    autoActivate: false,
    automatic: false,
    name: spec.name,
    desc: spec.description ?? "",
    assignees: [],
    reviewer: [],
    viewer: [],
    writer: [],
    recipients: [],
    infoLinks: [],
    type: 1,
    assigneesVisible: true,
    subType: "Task",
    roles: [5],
    utcStartDate: start,
    startDate: start,
    utcDueDate: due,
    dueDate: due,
    status: 0,
    dependencies: null,
    canDone: false,
    canReject: false,
    canCancel: false,
    canAcceptAll: false,
    occurrenceEdited: false,
    children: [],
    reminders: [],
    microsoftSync: false,
    publicAPIAccess: true,
    timezoneFullName: tz,
    isAdminMode: false,
  });
  const id: string = created?.id;
  if (!id) throw new Error(`Calendar did not return a task id: ${JSON.stringify(created).slice(0, 400)}`);
  const me: string = created.creator?.id ?? created.responsible;
  const assignees = spec.assignees?.length ? spec.assignees : [me];

  await cal("updateItem", {
    ...(stories.length
      ? { files: { add: stories.map((s) => ({ id: s.id, name: s.name, isTaskFile: false, fileId: s.id, contentType: "STORY", creator: me, isStory2: s.isStory2, defaultViewMode: "view" })) } }
      : {}),
    assignees: { add: assignees },
    isAdminMode: false,
    timezoneFullName: tz,
    selectedItemIds: [id],
  });

  let status = "inactive";
  if (spec.activate !== false) {
    const res = await cal("updateStatus", { id, action: 4, type: 1, multi: true, previousStatus: 0, withoutChildren: false, isAdminMode: false });
    status = res?.status === -1 || res?.status === 0 ? "open" : `status ${res?.status}`;
  }
  return {
    id,
    name: spec.name,
    start,
    due,
    timezone: tz,
    assignees,
    stories: stories.map((s) => s.name),
    status,
    note: status === "open" ? "Activated: it is in the assignees' calendar (they are notified)." : "Still inactive – activate it in SAC or pass activate: true.",
  };
}

/** Delete calendar items (what "Remove Task → delete for everyone" does). */
export async function deleteTask(id: string): Promise<Json> {
  const affected = await cal("getAffectedItemsForDelete", { ids: [id] });
  const items: Json[] = affected?.items ?? [];
  if (!items.length) throw new Error(`Calendar item ${id} not found`);
  const res = await cal("deleteObject", { ids: [id], cancelItem: true, deleteForAll: true, onlyFuture: false, isAdminMode: false });
  return { deleted: (res?.deletedItems ?? []).map((x: Json) => x.id), affected: items.map((x) => x.name), errors: res?.errorMessages ?? [] };
}

/**
 * Details of a calendar item the public API leaves out (T09–T15: no assignees, no attached stories): the calendar's
 * own getItem (recorded 2026-11-13) — assignees, reviewers, work files (stories), dates, status.
 */
export async function getTask(id: string): Promise<Json> {
  const d = await cal("getItem", { id });
  if (!d) return undefined;
  const people = (list: Json[] | undefined) => (list ?? []).filter((p) => !p.removed && !p.deleted).map((p) => p.id);
  const local = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleString("de-DE", { timeZone: d.timezoneFullName || "Europe/Berlin", dateStyle: "medium", timeStyle: "short" }) : undefined;
  return {
    id: d.id,
    name: d.name,
    ...(d.desc ? { description: d.desc } : {}),
    type: d.subType ?? d.type,
    status: d.status,
    start: local(d.utcStartDate),
    due: local(d.utcDueDate),
    timezone: d.timezoneFullName,
    assignees: people(d.assignees),
    ...(people(d.reviewer).length ? { reviewers: people(d.reviewer) } : {}),
    creator: d.creator?.id ?? d.responsible,
    stories: (d.files ?? []).filter((f: Json) => f.contentType === "STORY").map((f: Json) => ({ name: f.name, storyId: f.fileId })),
    ...(d.progressPerc ? { progress: `${d.progressPerc} %` } : {}),
  };
}
