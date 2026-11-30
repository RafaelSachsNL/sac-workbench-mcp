/**
 * InA result grid (Version2 format, what story widgets receive) → plain rows: one entry per row tuple with the row
 * member texts and one value per column tuple (column = measure / column members joined with " | ").
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

function memberIds(dim: Json): string[] {
  if (Array.isArray(dim?.Members) && dim.Members.length) return dim.Members.map((m: Json) => String(m.Name ?? m.MemberName ?? m.Description ?? ""));
  const attrs: Json[] = dim?.Attributes ?? [];
  const key = attrs.find((a) => /\.ID$|KEY|CALMONTH|CALQUARTER|CALYEAR/i.test(String(a.Name))) ?? attrs[0];
  return (key?.Values ?? []).map((v: Json) => String(v));
}

function memberTexts(dim: Json): string[] {
  if (Array.isArray(dim?.Members) && dim.Members.length)
    return dim.Members.map((m: Json) => String(m.Description ?? m.Text ?? m.Name ?? m.MemberName ?? ""));
  const attrs: Json[] = dim?.Attributes ?? [];
  // Datasphere sends the text as "<key>∞T" (T15: member ids PD1/SA1 instead of names)
  const text =
    attrs.find((a) => /∞T$/.test(String(a.Name))) ??
    attrs.find((a) => /DESCRIPTION|TEXT|_DESC/i.test(String(a.Name))) ??
    attrs.find((a) => /\.ID$|KEY|ID/i.test(String(a.Name))) ??
    attrs[0];
  return (text?.Values ?? []).map((v: Json) => String(v));
}

function tuples(axis: Json, useIds = false): string[][] {
  if (!axis) return [[]];
  const n = Number(axis.TupleCount ?? 0);
  if (!n) return [[]];
  const dims: Json[] = axis.Dimensions ?? [];
  const texts = dims.map(useIds ? memberIds : memberTexts);
  const out: string[][] = [];
  for (let i = 0; i < n; i++)
    out.push(
      dims.map((_, k) => {
        const idx = axis.Tuples?.[k]?.MemberIndexes?.Values?.[i] ?? axis.Tuples?.[k]?.MemberIndexes?.[i];
        return texts[k]?.[idx] ?? "";
      }),
    );
  return out;
}

export function gridToRows(grid: Json): { rowDimensions: string[]; columns: string[]; columnKeys: string[][]; rows: { row: string; values: Record<string, number | null>; formatted?: Record<string, string> }[]; rowCount: number } {
  const axes: Json[] = grid?.Axes ?? [];
  const rowsAxis = axes.find((a) => a.Type === "Rows" || a.Name === "ROWS");
  const colsAxis = axes.find((a) => a.Type === "Columns" || a.Name === "COLUMNS");
  let r = tuples(rowsAxis);
  if (new Set(r.map((x) => x.join("|"))).size < r.length) {
    const ids = tuples(rowsAxis, true);
    r = r.map((x, i) => [...x, `[${ids[i].filter(Boolean).join(" | ")}]`]);
  }
  const c = tuples(colsAxis);
  let colNames = c.map((t) => t.filter(Boolean).join(" | ") || "value");
  // texts can repeat (Q1 of two years): then name the columns by member ids
  if (new Set(colNames).size < colNames.length) {
    const ids = tuples(colsAxis, true);
    colNames = c.map((t, i) => `${t.filter(Boolean).join(" | ")} [${ids[i].filter(Boolean).join(" | ")}]`);
  }
  const raw: Json[] = grid?.Cells?.Values?.Values ?? grid?.Cells?.Values ?? [];
  const fmt: Json[] = grid?.Cells?.ValuesFormatted?.Values ?? grid?.Cells?.FormattedValues?.Values ?? [];
  const rows = r.map((rt, i) => {
    const values: Record<string, number | null> = {};
    const formatted: Record<string, string> = {};
    colNames.forEach((cn, j) => {
      const v = raw[i * colNames.length + j];
      values[cn] = v === null || v === undefined || v === "" ? null : Number(v);
      const f = fmt[i * colNames.length + j];
      if (f !== undefined && f !== null) formatted[cn] = String(f);
    });
    return { row: rt.filter(Boolean).join(" | ") || "total", values, ...(Object.keys(formatted).length ? { formatted } : {}) };
  });
  return { rowDimensions: (rowsAxis?.Dimensions ?? []).map((d: Json) => d.Name), columns: colNames, columnKeys: tuples(colsAxis, true), rows, rowCount: Number(rowsAxis?.TupleCountTotal ?? rowsAxis?.TupleCount ?? rows.length) };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Period of a date member id: month 202611, quarter [..CALQUARTER].[20264], year [..YEAR].[2027]. */
function periodOf(id: string): { label: string; end: string; year: string; leaf: "month" | "quarter" | "year" } | undefined {
  const q = id.match(/CALQUARTER\]\.\[(\d{4})(\d)\]/);
  if (q) return { label: `Q${q[2]} ${q[1]}`, end: `${q[1]}${String(Number(q[2]) * 3).padStart(2, "0")}`, year: q[1], leaf: "quarter" };
  const y = id.match(/\.YEAR\]\.\[(\d{4})\]/);
  if (y) return { label: y[1], end: `${y[1]}12`, year: y[1], leaf: "year" };
  const m = id.match(/(?:&\[|\[)(\d{4})(\d{2})\]/) ?? id.match(/^(\d{4})(\d{2})$/);
  if (m) return { label: `${MONTHS[Number(m[2]) - 1]} ${m[1]}`, end: `${m[1]}${m[2]}`, year: m[1], leaf: "month" };
  return undefined;
}

/**
 * A table with SAC's forecast layout gets Actual and the look-ahead version for every period; it shows Actual
 * before the cut-over and the other version from the cut-over on, plus the sum of the current year (recorded
 * 2026-11-14: cut-over "today" = actual up to the previous month; a quarter that contains the cut-over month comes
 * entirely from the look-ahead version). Returns the visible columns per row.
 */
export function forecastView(parsed: ReturnType<typeof gridToRows>, layout: Json, today = new Date()): Json {
  const cut =
    layout?.cutOverDateType === "today" || !layout?.cutOverDate
      ? `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}`
      : (() => {
          const d = new Date(layout.cutOverDate);
          return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}`;
        })();
  const actual = String(layout?.lookBackOn ?? "public.Actual");
  const cols = parsed.columnKeys.map((key, i) => {
    const version = key.find((k) => /^(public|private)\./.test(k)) ?? "";
    const dateKey = key.find((k) => periodOf(k)) ?? "";
    const measure = key.filter((k) => k !== version && k !== dateKey).join(" | ");
    return { i, name: parsed.columns[i], version, period: periodOf(dateKey), measure };
  });
  const forecastVersion = cols.find((c) => c.version && c.version !== actual)?.version;
  // visible column per period: actual before the cut-over month, else the look-ahead version
  const picked = new Map<string, (typeof cols)[number]>();
  for (const c of cols) {
    if (!c.period) continue;
    const useActual = c.period.end < cut;
    if ((c.version === actual) !== useActual) continue;
    const key = `${c.period.label}|${c.measure}`;
    if (!picked.has(key)) picked.set(key, c);
  }
  const visible = [...picked.values()];
  const curYear = cut.slice(0, 4);
  const sumCols = visible.filter((c) => c.period!.year === curYear && c.period!.leaf !== "year");
  const label = (c: (typeof cols)[number]) => `${c.period!.label}${c.version === actual ? " (Ist)" : ""}${c.measure && new Set(visible.map((v) => v.measure)).size > 1 ? ` | ${c.measure}` : ""}`;
  return {
    forecastLayout: { cutOver: `${cut.slice(0, 4)}-${cut.slice(4)} (${layout?.cutOverDateType ?? "date"})`, actual, forecast: forecastVersion, sumFor: layout?.sumFor ?? "current year" },
    columns: [...visible.map(label), ...(sumCols.length ? [`Sum ${curYear}`] : [])],
    rows: parsed.rows.map((r) => {
      const vals = Object.values(r.values);
      const out: Record<string, number | null> = {};
      for (const c of visible) out[label(c)] = vals[c.i] ?? null;
      if (sumCols.length) out[`Sum ${curYear}`] = Math.round(sumCols.reduce((s, c) => s + (Number(vals[c.i]) || 0), 0) * 100) / 100;
      return { row: r.row, values: out };
    }),
    rowCount: parsed.rowCount,
  };
}
