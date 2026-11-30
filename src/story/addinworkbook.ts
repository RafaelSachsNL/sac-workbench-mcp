/**
 * Workbooks of the SAP Analytics Cloud add-in for Microsoft Excel stored on the tenant (Files type "Add-in Workbook",
 * content library resource type ADDIN_WORKBOOK, object type OFFICE_ADDIN_WB).
 * The tenant part lives here; the workbook file itself is read and changed by an Excel tool — the hand-over is a
 * local file path.
 *
 * Found 2026-11-30 (SAC web code, Files): list = contentlib searchAllResources {resourceTypes: ADDIN_WORKBOOK};
 * download = GET /sap/fpa/services/contentlib/file/File.xsjs?request={"action":"downloadAddInWorkbook","data":
 * {"resourceId":…}} (what Files → download does). Saving is only done by the add-in itself (Workbook → Save); the web
 * app has no upload for this type — not available yet.
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { browser } from "../browser/session.js";
import { contentlib } from "./content.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export interface AddinWorkbook {
  resourceId: string;
  name: string;
  description: string;
  folder: string;
  folderId: string;
  owner: string;
  changedBy: string;
  changedAt: string;
}

/** Add-in workbooks the user can see; folderId limits to that folder (and below), search filters name/description. */
export async function listAddinWorkbooks(opts: { folderId?: string; search?: string } = {}): Promise<AddinWorkbook[]> {
  const res: Json = await contentlib("searchAllResources", {
    allowAuthOverride: false,
    searchCriteria: { resourceTypes: "ADDIN_WORKBOOK" },
    metadataDefinition: { name: true, description: true, resourceId: true, resourceType: true, createdBy: true, modifiedBy: true, modifiedTime: true, ancestorPath: { name: true } },
  });
  const q = opts.search?.trim().toLowerCase();
  return ((res?.resources ?? []) as Json[])
    .filter((r) => r.resourceType === "ADDIN_WORKBOOK")
    .filter((r) => !opts.folderId || (r.ancestorPath ?? []).some((a: Json) => a.resourceId === opts.folderId))
    .filter((r) => !q || `${r.name} ${r.description ?? ""}`.toLowerCase().includes(q))
    .map((r) => {
      const path: Json[] = r.ancestorPath ?? [];
      return {
        resourceId: r.resourceId,
        name: r.name,
        description: r.description ?? "",
        folder: path.map((a) => a.name).join(" / "),
        folderId: path[path.length - 1]?.resourceId ?? "",
        owner: r.createdByDisplayName ?? r.createdBy ?? "",
        changedBy: r.modifiedByDisplayName ?? r.modifiedBy ?? "",
        changedAt: r.modifiedTime ?? "",
      };
    });
}

/**
 * Download an add-in workbook to a local file (.xlsx, or .xlsm with VBA macros — the extension SAC sends). target: a
 * file path, or a folder (file name from SAC); default ~/Downloads.
 */
export async function downloadAddinWorkbook(resourceId: string, target?: string): Promise<Json> {
  const request = { action: "downloadAddInWorkbook", data: { resourceId, isImage: false } };
  const tenant = browser.tenantId;
  const path = `/sap/fpa/services/contentlib/file/File.xsjs?request=${encodeURIComponent(JSON.stringify(request))}${tenant ? `&tenant=${encodeURIComponent(tenant)}` : ""}`;
  const res = await browser.downloadBinary(path);
  if (res.status >= 400 || res.contentType.includes("json") || res.data.length < 4 || res.data[0] !== 0x50 || res.data[1] !== 0x4b)
    throw new Error(`Download failed (${res.status}): ${res.data.toString("utf8").slice(0, 400)}`);
  const fileName = decodeURIComponent(res.disposition.match(/filename\*=utf-8''([^;]+)/i)?.[1] ?? res.disposition.match(/filename="?([^";]+)/i)?.[1] ?? `${resourceId}.xlsx`);
  const dest = !target ? join(homedir(), "Downloads", fileName) : /\.xls[xm]$/i.test(target) ? resolve(target) : join(resolve(target), fileName);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, res.data);
  const macros = /\.xlsm$/i.test(fileName) || res.data.includes("vbaProject.bin");
  return { resourceId, file: dest, fileName, bytes: res.data.length, macros };
}
