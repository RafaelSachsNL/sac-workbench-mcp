/**
 * Members of a dimension of an SAC model (ID + description) through the data export service
 * (/api/v1/dataexport/providers/sac/<cube>/<Dim>Master) — via the browser session when no OAuth client is configured.
 */

import { sacGet } from "../auth/sac-client.js";
import { getConfig } from "../tools/_helpers.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export interface Member {
  id: string;
  description: string;
}

export async function modelMembers(cubeId: string, dimension: string, top = 500): Promise<Member[]> {
  const res = (await sacGet(getConfig(), `/api/v1/dataexport/providers/sac/${cubeId}/${encodeURIComponent(dimension)}Master?$top=${top}`)) as Json;
  const rows: Json[] = Array.isArray(res?.value) ? res.value : Array.isArray(res) ? res : [];
  return rows.map((r) => {
    const id = r.ID ?? r[dimension] ?? r[`${dimension}_ID`] ?? Object.values(r).find((v) => typeof v === "string");
    const description = r.Description ?? r.description ?? r[`${dimension}_Description`] ?? "";
    return { id: String(id), description: String(description) };
  });
}

/** Description or ID → ID; undefined when nothing or several match. */
export function memberId(members: Member[], input: string): string | undefined {
  if (members.some((m) => m.id === input)) return input;
  const lc = input.trim().toLowerCase();
  const hits = members.filter((m) => m.id.toLowerCase() === lc || m.description.toLowerCase() === lc);
  return hits.length === 1 ? hits[0].id : undefined;
}
