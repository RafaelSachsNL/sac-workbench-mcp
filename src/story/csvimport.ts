/**
 * Load a CSV file into an SAC model in one call — "load the actuals from this CSV" (T07–T11 task 1 had to convert
 * the CSV to JSON rows by hand). Reads the file, maps the columns to the model by name (or an explicit mapping),
 * normalises versions (Actual → public.Actual), months (2026-01, 01.2026, 202601 → 202601) and numbers (1.234,56),
 * and sends the rows through the official data import API (create job, upload, validate, run).
 */

import { readFileSync } from "node:fs";
import { sacGet, sacPost } from "../auth/sac-client.js";
import { readXlsx, serialToMonth } from "./xlsx.js";
import { getConfig } from "../tools/_helpers.js";
import { dimensionMembers, monthRange, planningModel, type PlanningModel } from "./planwrite.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");

/** RFC-4180-ish CSV: quotes, doubled quotes, delimiter auto-detected (; , tab). */
export function parseCsv(text: string): { header: string[]; rows: string[][]; delimiter: string } {
  const clean = text.replace(/^﻿/, "");
  const first = clean.split(/\r?\n/, 1)[0] ?? "";
  const delimiter = [";", "\t", ","].map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"' && clean[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) row.push(cell), (cell = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) out.push(row);
      (row = []), (cell = "");
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) out.push(row);
  const [header = [], ...rows] = out;
  return { header: header.map((h) => h.trim()), rows, delimiter };
}

/** "1.234,56" / "1,234.56" / "1234.5" / "-12" → number */
export function parseNumber(s: string): number {
  let t = s.trim().replace(/\s|€|EUR/gi, "");
  if (t === "") return NaN;
  if (/,\d{1,}$/.test(t) && (t.match(/,/g) ?? []).length === 1) t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(/,/g, "");
  return Number(t);
}

function month(v: string): string {
  const s = v.trim();
  if (/^\d{6}$/.test(s)) return s;
  const serial = serialToMonth(s); // Excel date cell
  if (serial) return serial;
  const [from, to] = monthRange(s);
  if (from !== to) throw new Error(`'${v}' is not a single month`);
  return from;
}

export interface CsvImportSpec {
  model: string;
  file: string;
  /** CSV column → model dimension or measure, for columns whose names differ */
  columns?: Record<string, string>;
  /** fixed values for dimensions missing in the file, e.g. {Version: "Actual"} */
  set?: Record<string, string>;
  /** columns of the file to leave out (e.g. a Region column that only feeds the hierarchy) */
  ignore?: string[];
  /** .xlsx: worksheet name (default: the first sheet) */
  sheet?: string;
  importMethod?: "Update" | "Append" | "CleanAndReplace";
  dryRun?: boolean;
}

export async function importCsv(spec: CsvImportSpec): Promise<Json> {
  const m: PlanningModel = await planningModel(spec.model);
  const isXlsx = /\.xls[xm]$/i.test(spec.file);
  let header: string[];
  let rows: string[][];
  let delimiter = "xlsx";
  if (isXlsx) {
    const all = readXlsx(readFileSync(spec.file), spec.sheet);
    header = (all[0] ?? []).map((h) => h.trim());
    rows = all.slice(1);
  } else ({ header, rows, delimiter } = parseCsv(readFileSync(spec.file, "utf8")));
  const ignored = new Set((spec.ignore ?? []).map(norm));
  if (!rows.length) throw new Error(`${spec.file} has no data rows`);
  const versionDim = m.dimensions.find((d) => d.type === "VersionDim")?.name ?? "Version";
  const targets = [
    ...m.dimensions.map((d) => ({ name: d.name, description: d.description, kind: "dimension" as const })),
    ...m.measures.filter((x) => !x.calculated).map((x) => ({ name: x.name, description: x.description, kind: "measure" as const })),
  ];
  const timeWords = ["monat", "month", "datum", "date", "periode", "period", "zeit", "time", "buchungsperiode", "yearmonth", "jahrmonat"];
  const find = (n: string) =>
    targets.find((t) => norm(t.name) === norm(n)) ??
    targets.find((t) => norm(t.description ?? "") === norm(n)) ??
    (timeWords.includes(norm(n)) ? targets.find((t) => t.name === m.timeDimension) : undefined) ??
    (["ist", "actual", "version", "szenario"].includes(norm(n)) ? targets.find((t) => t.name === versionDim) : undefined);
  const explicit = Object.fromEntries(Object.entries(spec.columns ?? {}).map(([k, v]) => [norm(k), v]));
  const map = header.map((h) => {
    if (ignored.has(norm(h)) || explicit[norm(h)] === "-") return null;
    const want = explicit[norm(h)] ?? h;
    const t = find(want);
    if (!t) return undefined;
    return t;
  });
  const unknown = header.filter((_, i) => map[i] === undefined);
  if (unknown.length)
    throw new Error(`CSV columns not in ${m.name}: ${unknown.join(", ")}. Model: ${targets.map((t) => t.name).join(", ")} — map them with columns {"<column>": "<model name>"} or leave them out with ignore`);
  const fixed = Object.entries(spec.set ?? {}).map(([k, v]) => {
    const t = find(k);
    if (!t || t.kind !== "dimension") throw new Error(`set: '${k}' is not a dimension of ${m.name}`);
    return { name: t.name, value: v };
  });
  const used = map.filter((t): t is NonNullable<typeof t> => Boolean(t));
  const covered = new Set([...used.map((t) => t.name), ...fixed.map((f) => f.name)]);
  const missing = m.dimensions.map((d) => d.name).filter((d) => !covered.has(d));
  const measures = used.filter((t) => t.kind === "measure").map((t) => t.name);
  if (!measures.length) throw new Error(`No measure column found (model measures: ${m.measures.map((x) => x.name).join(", ")})`);

  // members by id or description: files carry names ("New York"), the model needs ids ("NEW_YORK")
  const memberMaps = new Map<string, Map<string, string>>();
  for (const d of new Set([...used.map((t) => t.name), ...fixed.map((f) => f.name)]))
    if (d !== versionDim && d !== m.timeDimension && m.dimensions.some((x) => x.name === d)) {
      const mm = new Map<string, string>();
      for (const x of await dimensionMembers(m, d).catch(() => [])) {
        mm.set(norm(x.description ?? ""), x.id);
        mm.set(norm(x.id), x.id);
      }
      memberMaps.set(d, mm);
    }
  const unmatched = new Map<string, Set<string>>();
  const VERSION_ALIAS: Record<string, string> = { ist: "Actual", actual: "Actual", actuals: "Actual", plan: "Plan", budget: "Budget", forecast: "Forecast", fc: "Forecast", prognose: "Forecast", hochrechnung: "Forecast" };
  const value = (dim: string, raw: string) => {
    if (dim === versionDim) {
      const r = raw.trim();
      return /^public\.|^private\./i.test(r) ? r : `public.${VERSION_ALIAS[norm(r)] ?? r}`;
    }
    if (dim === m.timeDimension) return month(raw);
    const mm = memberMaps.get(dim);
    const hit = mm?.get(norm(raw));
    if (mm && mm.size && !hit) (unmatched.get(dim) ?? unmatched.set(dim, new Set()).get(dim)!).add(raw.trim());
    return hit ?? raw.trim();
  };
  const totals: Record<string, number> = Object.fromEntries(measures.map((x) => [x, 0]));
  const data = rows.map((r, line) => {
    const row: Record<string, string | number> = {};
    header.forEach((_, i) => {
      const t = map[i];
      if (!t) return;
      const raw = r[i] ?? "";
      if (t.kind === "measure") {
        const n = parseNumber(raw);
        if (Number.isNaN(n)) throw new Error(`Line ${line + 2}: '${raw}' in ${header[i]} is not a number`);
        row[t.name] = n;
        totals[t.name] += n;
      } else row[t.name] = value(t.name, raw);
    });
    for (const f of fixed) row[f.name] = value(f.name, f.value);
    return row;
  });
  const summary = {
    model: m.name,
    file: spec.file,
    rows: data.length,
    delimiter: delimiter === "\t" ? "tab" : delimiter,
    columns: Object.fromEntries(header.map((h, i) => [h, map[i]?.name ?? "(ignored)"])),
    ...(fixed.length ? { fixed: Object.fromEntries(fixed.map((f) => [f.name, value(f.name, f.value)])) } : {}),
    totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Math.round(v * 1e6) / 1e6])),
    ...(missing.length ? { notInFile: `${missing.join(", ")} — booked on "#" (unassigned) unless set gives a value` } : {}),
  };
  const notMembers = Object.fromEntries([...unmatched.entries()].map(([d, s]) => [d, [...s].slice(0, 20)]));
  if (spec.dryRun) return { dryRun: true, ...summary, ...(unmatched.size ? { notMembers, note: "These values are no members (id or description) — add them with sac_model_members_set first" } : {}), firstRows: data.slice(0, 3) };
  if (unmatched.size) throw new Error(`Values that are no members of the model (add them first with sac_model_members_set): ${JSON.stringify(notMembers)}`);
  return { ...summary, job: await runImportJob(m.cubeId, data, spec.importMethod ?? "Update") };
}

/**
 * Import job (create → upload → validate → run → status): works for SAC and Seamless models — the one-call import
 * (/dataimport/import/<model>) is refused for Seamless models.
 */
async function runImportJob(cubeId: string, data: Record<string, string | number>[], importMethod: string): Promise<Json> {
  const cfg = getConfig();
  const base = "/api/v1/dataimport";
  const timings: Record<string, number> = {};
  let t0 = Date.now();
  const lap = (k: string) => {
    timings[k] = Date.now() - t0;
    t0 = Date.now();
  };
  const job: Json = await sacPost(cfg, `${base}/models/${cubeId}/factData`, { JobSettings: { importMethod, executeWithFailedRows: false } });
  const jobId: string = job?.jobID ?? job?.JobID ?? job?.jobId ?? String(job?.jobURL ?? job?.JobURL ?? "").split("/").pop();
  if (!jobId) throw new Error(`Import job not created: ${JSON.stringify(job).slice(0, 400)}`);
  lap("createMs");
  for (let i = 0; i < data.length; i += 50_000) await sacPost(cfg, `${base}/jobs/${jobId}`, { Data: data.slice(i, i + 50_000) });
  lap("uploadMs");
  const invalidRows = async (why: string) => {
    const invalid: Json = await sacGet(cfg, `${base}/jobs/${jobId}/invalidRows`).catch(() => undefined);
    const rows: Json[] = invalid?.failedRows ?? invalid?.invalidRows ?? invalid?.value ?? (Array.isArray(invalid) ? invalid : []);
    return new Error(`${why} — nothing imported. Invalid rows${rows.length ? ` (${rows.length})` : ""}: ${JSON.stringify(rows.length ? rows.slice(0, 10) : invalid).slice(0, 1500)}`);
  };
  try {
    await sacPost(cfg, `${base}/jobs/${jobId}/run`);
  } catch (err) {
    // 412 "failed rows detected" when a row is invalid (e.g. a month outside the model's time range)
    if (/412|failed rows/i.test(String(err))) throw await invalidRows("Import refused: rows SAC does not accept");
    throw err;
  }
  lap("runMs");
  let status: Json;
  for (let i = 0; i < 120; i++) {
    status = await sacGet(cfg, `${base}/jobs/${jobId}/status`);
    const s = String(status?.jobStatus ?? status?.JobStatus ?? status?.status ?? "").toUpperCase();
    if (/COMPLETED|FAILED|ERROR|SUCCESS/.test(s)) break;
    await new Promise((r) => setTimeout(r, i < 10 ? 500 : 2000));
  }
  lap("waitMs");
  // no separate validate call (~11 s on Seamless): run validates itself and, with executeWithFailedRows false, imports
  // nothing when a row fails — the invalid rows are read only then
  const state = String(status?.jobStatus ?? status?.JobStatus ?? status?.status ?? "").toUpperCase();
  const failed = Number(status?.additionalInformation?.failedNumberRows ?? status?.failedNumberRows ?? status?.FailedNumberRows ?? 0);
  if (failed > 0 || /FAILED|ERROR/.test(state)) throw await invalidRows(`Import job ${state || "failed"}${failed ? `, ${failed} invalid row(s)` : ""}`);
  return { jobId, status: status?.jobStatus ?? status?.JobStatus ?? status?.status, ...(status ?? {}), timings };
}
