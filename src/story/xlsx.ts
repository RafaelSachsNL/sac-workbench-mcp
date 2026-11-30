/**
 * Minimal .xlsx reader (first worksheet → rows of strings), without a dependency: an .xlsx file is a ZIP archive with
 * XML parts (xl/sharedStrings.xml, xl/workbook.xml, xl/worksheets/sheetN.xml). Enough for flat data tables
 * (header row + rows); formulas are read as their cached values, dates as Excel serial numbers.
 */

import { inflateRawSync } from "node:zlib";

function unzip(buf: Buffer): Map<string, Buffer> {
  // end of central directory: signature 0x06054b50, searched from the end (comment up to 64 KB)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new Error("Not an .xlsx file (no ZIP directory found)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Broken ZIP directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + size);
    files.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const unescape = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");

const textOf = (xml: string) => unescape([...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));

function colIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Rows of the first (or named) worksheet as strings; empty rows dropped. */
export function readXlsx(buf: Buffer, sheet?: string): string[][] {
  const files = unzip(buf);
  const shared = files.has("xl/sharedStrings.xml") ? [...files.get("xl/sharedStrings.xml")!.toString("utf8").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1])) : [];
  // sheet path from workbook + rels (sheet order as in Excel)
  let path = "xl/worksheets/sheet1.xml";
  const wb = files.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const rels = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8") ?? "";
  const sheets = [...wb.matchAll(/<sheet\b[^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map((m) => ({ name: unescape(m[1]), rid: m[2] }));
  const pick = sheet ? sheets.find((s) => s.name.toLowerCase() === sheet.toLowerCase()) : sheets[0];
  if (sheet && !pick) throw new Error(`Sheet '${sheet}' not found. Sheets: ${sheets.map((s) => s.name).join(", ")}`);
  if (pick) {
    const target = rels.match(new RegExp(`<Relationship\\b[^>]*Id="${pick.rid}"[^>]*Target="([^"]*)"`))?.[1] ?? rels.match(new RegExp(`<Relationship\\b[^>]*Target="([^"]*)"[^>]*Id="${pick.rid}"`))?.[1];
    if (target) path = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
  }
  const xml = files.get(path)?.toString("utf8");
  if (!xml) throw new Error(`Worksheet ${path} not found in the file`);
  const rows: string[][] = [];
  for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const body = c[2] ?? "";
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/\bt="([^"]+)"/)?.[1];
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value = "";
      if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") value = textOf(body);
      else value = v !== undefined ? unescape(v) : "";
      row[ref ? colIndex(ref) : row.length] = value;
    }
    for (let i = 0; i < row.length; i++) row[i] ??= "";
    if (row.some((x) => x.trim() !== "")) rows.push(row);
  }
  return rows;
}

/** Excel date serial (days since 1899-12-30) → YYYYMM, or undefined if the value is no plausible date serial. */
export function serialToMonth(v: string): string | undefined {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 20_000 || n > 80_000) return undefined;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86_400_000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
