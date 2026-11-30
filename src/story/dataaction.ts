/**
 * Data actions (planning sequences), recorded from the Data Action designer (2026-10 and 2026-11-11):
 *
 *   create   objectmgr createObjectOfType PLANNINGSEQUENCE {p2: sequence, p3: resourceOptions.target}
 *   read     objectmgr readObject {p1: {type, name, package}} → data.sequence
 *   update   objectmgr updateObject {p1: {type, name, package}, p2: -1, p3: sequence, p4: {ignoreVersion, resourceOptions}}
 *   validate objectmgr callFunction [PLANNINGSEQUENCE, validate, …]
 *
 * Step types (planningSteps[].stepType): SCRIPT (advanced formulas), COPY, CROSSMODELCOPY, ALLOCATION,
 * NESTED_SEQUENCE (embedded data action). Parameters: MEMBER (prompt on a dimension) and DOUBLE (number); the target
 * version is the built-in MEMBER parameter TargetVersion that every step filters on.
 *
 * Note: formulas must not name the version on the left side — the target version is chosen when running.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { browser } from "../browser/session.js";
import { sacGet } from "../auth/sac-client.js";
import { getConfig } from "../tools/_helpers.js";
import { contentlib, tenantPackage } from "./content.js";
import { datePath } from "./datalocking.js";
import { dimensionMembers, planningModel, type PlanningModel } from "./planwrite.js";
import { dirOf } from "../paths.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const TEMPLATE = resolve(dirOf(import.meta.url), "..", "..", "templates", "dataaction_create_recorded.json");

export async function objectmgr(body: Json): Promise<Json> {
  const res = await browser.request("POST", `/sap/fpa/services/rest/epm/objectmgr?tenant=${encodeURIComponent(browser.tenantId ?? "")}`, body);
  if (res.status >= 400) throw new Error(`objectmgr ${body.action} failed (${res.status}): ${JSON.stringify(res.body).slice(0, 1500)}`);
  return res.body;
}

// ── step specs ────────────────────────────────────────────────────────────────────────────────────────────────────

/** dimension → member (time: "2026", "Q1 2026", "2026-03"); used for filters */
type Filters = Record<string, string>;

export type StepSpec =
  | { type?: "formula"; name: string; description?: string; script: string }
  | {
      type: "copy";
      name: string;
      description?: string;
      /** copy rules: dimension from → to (several targets allowed), e.g. {dimension: "Date", from: "2026", to: ["2027"]} */
      rules: { dimension: string; from: string; to: string | string[] }[];
      filters?: Filters;
      /** default 1 */
      factor?: number;
      /** overwrite (default) or append */
      writeMode?: "overwrite" | "append";
      /** dimensions to aggregate (collapse) before copying */
      aggregate?: string[];
    }
  | {
      type: "crossModelCopy";
      name: string;
      description?: string;
      sourceModel: string;
      /** version of the source model, e.g. "Plan" or "Actual" */
      sourceVersion: string;
      filters?: Filters;
      writeMode?: "overwrite" | "append";
    }
  | {
      type: "allocation";
      name: string;
      description?: string;
      /** what is distributed: dimension + member, e.g. {dimension: "Produkt", member: "#"} */
      source: { dimension: string; member: string };
      /** driver measure, e.g. "Menge" (or "_DIRECT_" for direct assignment) */
      driver: string;
      /** where it goes: dimension + members */
      target: { dimension: string; members: string[] };
      /** dimensions the driver is read per (default: the planning date dimension) */
      reference?: string[];
      keepSource?: boolean;
      overwriteTarget?: boolean;
      filters?: Filters;
    }
  | { type: "dataAction"; name: string; description?: string; /** id or name of the data action to embed */ dataAction: string }
  | {
      type: "conversion";
      name: string;
      description?: string;
      /** currency conversion: source measure → target measure (the model needs currency conversion, measures with currencies) */
      rules: { from: string; to: string }[];
      filters?: Filters;
      writeMode?: "overwrite" | "append";
    };

export type ParameterSpec =
  | { type: "member"; id: string; prompt: string; dimension: string; multiple?: boolean; description?: string; /** leaf members only (default; needed in MEMBERSET) or any level */ anyLevel?: boolean }
  | { type: "number"; id: string; prompt: string; default?: number; description?: string };

export interface DataActionSpec {
  name: string;
  description?: string;
  folderId: string;
  /** default model (SAC planning model id C…) */
  cubeId: string;
  steps: StepSpec[];
  parameters?: ParameterSpec[];
}

const norm = (s: string) => s.trim().toLowerCase();

interface Ctx {
  m: PlanningModel;
  dim: (name: string) => string;
  isTime: (dim: string) => boolean;
}

async function context(cubeId: string): Promise<Ctx> {
  const m = await planningModel(cubeId);
  const dim = (name: string) => {
    if (["measures", "measure", "kennzahl", "kennzahlen", "account", "customdimension1"].includes(norm(name))) return "CustomDimension1";
    if (["date", "time", "zeit", "datum", "monat", "month"].includes(norm(name)) && m.timeDimension) return m.timeDimension;
    const d = m.dimensions.find((x) => norm(x.name) === norm(name) || norm(x.description) === norm(name));
    if (!d) throw new Error(`Dimension '${name}' not in ${m.name}. Available: Measures, ${m.dimensions.map((x) => x.name).join(", ")}`);
    return d.name;
  };
  return { m, dim, isTime: (d) => d === m.timeDimension };
}

const versionContext = () => ({ Version: { memberId: { paramRef: "TargetVersion" }, hierarchyName: null } });

function filterContext(c: Ctx, filters: Filters | undefined, base: Json = versionContext()): Json {
  const out = { ...base };
  for (const [k, v] of Object.entries(filters ?? {})) {
    const d = c.dim(k);
    out[d] = c.isTime(d) ? { memberId: datePath(v), hierarchyName: "YQM" } : { memberId: v, hierarchyName: null };
  }
  return out;
}

/**
 * Find a planning object by name. getSearchList does not index data actions or multi actions; the designers list them
 * with searchAllResources {resourceTypes} (all the user can access) — filtered here by name.
 */
export async function findByName(type: "PLANNINGSEQUENCE" | "MULTIACTIONS", name: string): Promise<string> {
  if (/^[0-9A-F]{32}$/.test(name)) return name;
  // full object id from a link (…/da/PLANNINGSEQUENCE:t.XYZ789:<id>): objects of another package (imported content) keep it
  const full = name.match(/^(?:[A-Z]+:)?(t\.[A-Z0-9]+):([0-9A-F]{32})$/);
  if (full) return full[1] === tenantPackage() ? full[2] : `${full[1]}:${full[2]}`;
  const res: Json = await contentlib("searchAllResources", {
    allowAuthOverride: false,
    searchCriteria: { resourceTypes: type },
    metadataDefinition: { name: true, resourceId: true, resourceType: true, ancestorPath: { name: true } },
  });
  const all: Json[] = res?.resources ?? [];
  const exact = all.filter((h) => norm(String(h.name)) === norm(name) || h.resourceId === name);
  const what = type === "PLANNINGSEQUENCE" ? "Data action" : "Multi action";
  if (exact.length !== 1)
    throw new Error(exact.length ? `${what} name '${name}' is ambiguous — pass the id` : `${what} '${name}' not found. Available: ${all.map((h) => h.name).slice(0, 40).join(", ")}`);
  // objects of another package (imported content, e.g. t.XYZ789) keep it: "<package>:<id>"
  const pkg = String(exact[0].objectId ?? "").split(":")[1];
  return pkg && pkg !== tenantPackage() ? `${pkg}:${exact[0].resourceId}` : exact[0].resourceId;
}

/** "<id>" (own package) or "<package>:<id>" → [package, id] */
export function packageAndId(id: string): [string, string] {
  const i = id.indexOf(":");
  return i > 0 ? [id.slice(0, i), id.slice(i + 1)] : [tenantPackage(), id];
}

const resolveDataAction = (idOrName: string) => findByName("PLANNINGSEQUENCE", idOrName);

async function buildStep(c: Ctx, s: StepSpec, scriptTpl: Json): Promise<Json> {
  const base = { id: randomUUID(), name: s.name, description: s.description ?? "" };
  switch (s.type ?? "formula") {
    case "formula": {
      const f = s as Extract<StepSpec, { script: string }>;
      // parameters used in the formula (%ID%) must be listed, otherwise SAC runs the step without them and writes nothing
      const used = [...new Set([...f.script.matchAll(/%([A-Za-z_][A-Za-z0-9_]*)%/g)].map((x) => x[1]))];
      const tplStep = structuredClone(scriptTpl);
      return { ...tplStep, ...base, scriptContent: f.script, scriptReferences: { ...(tplStep.scriptReferences ?? {}), usedParameters: used, referenceCubes: [] } };
    }
    case "copy": {
      const cp = s as Extract<StepSpec, { type: "copy" }>;
      if (!cp.rules?.length) throw new Error(`Copy step '${s.name}' needs rules, e.g. [{dimension: "Date", from: "2026", to: "2027"}]`);
      return {
        ...base,
        stepType: "COPY",
        sourceContext: filterContext(c, cp.filters),
        sourceContextFilterParamRefs: [],
        aggregatedDimensions: Object.fromEntries((cp.aggregate ?? []).map((d) => [c.dim(d), {}])),
        copyRules: cp.rules.map((r) => {
          const d = c.dim(r.dimension);
          const to = Array.isArray(r.to) ? r.to : [r.to];
          return c.isTime(d)
            ? { dimensionId: d, source: { hierarchyName: "YQM", memberId: datePath(r.from) }, target: { hierarchyName: "YQM", memberIds: to.map(datePath) } }
            : { dimensionId: d, source: { hierarchyName: null, memberId: r.from }, target: { hierarchyName: null, memberIds: to } };
        }),
        writeMode: (cp.writeMode ?? "overwrite").toUpperCase(),
        copyFactor: String(cp.factor ?? 1),
      };
    }
    case "crossModelCopy": {
      const x = s as Extract<StepSpec, { type: "crossModelCopy" }>;
      const src = await planningModel(x.sourceModel);
      const versions = (await browser.request("GET", `/sap/fpa/services/rest/v1/internal/models/${src.cubeId}/versions?inputScheduleVersions=true`)).body as Json;
      const v = (versions?.versions ?? []).find((y: Json) => y.id === x.sourceVersion || norm(y.description ?? "") === norm(x.sourceVersion) || norm(y.id) === `public.${norm(x.sourceVersion)}`);
      if (!v) throw new Error(`Version '${x.sourceVersion}' not in ${src.name}`);
      const plain = c.m.dimensions.filter((d) => d.type !== "VersionDim" && !/measure|account/i.test(d.type ?? ""));
      const mappings: Json = {
        CustomDimension1: { sourceDimensionId: "CustomDimension1", autoMappingStrategy: "IDENTICAL_NAMES_COMPATIBLE_TYPES", completionMode: "MANUAL", completionDefaultMember: null, memberMappings: [] },
      };
      for (const d of plain) {
        const sd = src.dimensions.find((y) => norm(y.name) === norm(d.name));
        if (!sd) throw new Error(`Source model ${src.name} has no dimension '${d.name}' — cross-model copy maps dimensions by identical names`);
        mappings[d.name] = c.isTime(d.name)
          ? { sourceDimensionId: sd.name, autoMappingStrategy: "START_DATE", completionMode: "IGNORE", completionDefaultMember: null, memberMappings: [], autoMappingOptions: { sourceProperty: "DATE", targetProperty: "DATE" } }
          : { sourceDimensionId: sd.name, autoMappingStrategy: "IDENTICAL_NAMES", completionMode: "MANUAL", completionDefaultMember: null, memberMappings: [] };
      }
      return {
        ...base,
        stepType: "CROSSMODELCOPY",
        sourceCubeId: src.cubeId,
        sourceContext: filterContext(c, x.filters, { Version: { memberId: v.id, hierarchyName: null } }),
        sourceContextFilterParamRefs: [],
        writeMode: (x.writeMode ?? "overwrite").toUpperCase(),
        mappings,
      };
    }
    case "allocation": {
      const a = s as Extract<StepSpec, { type: "allocation" }>;
      const sd = c.dim(a.source.dimension);
      const td = c.dim(a.target.dimension);
      const refs = (a.reference ?? (c.m.timeDimension ? [c.m.timeDimension] : [])).map((d) => c.dim(d));
      return {
        ...base,
        stepType: "ALLOCATION",
        sourceContext: filterContext(c, a.filters),
        sourceContextFilterParamRefs: [],
        keepSource: Boolean(a.keepSource),
        overwriteTarget: Boolean(a.overwriteTarget),
        referenceDimensions: refs.map((d) => ({ id: d, hierarchyName: c.isTime(d) ? "YQM" : null })),
        sourceDimensions: [{ id: sd, hierarchyName: null }],
        driverDimensions: [{ id: "CustomDimension1", hierarchyName: null }],
        targetDimensions: [{ id: td, hierarchyName: null }],
        iterations: 1,
        allocationRules: [{ source: [{ memberId: a.source.member }], driver: [{ memberId: a.driver }], target: [{ memberIds: a.target.members }] }],
        targetBookingAccount: { memberId: null, hierarchyName: null },
      };
    }
    case "dataAction": {
      const e = s as Extract<StepSpec, { type: "dataAction" }>;
      const id = await resolveDataAction(e.dataAction);
      return {
        ...base,
        stepType: "NESTED_SEQUENCE",
        nestedSequenceId: `PLANNINGSEQUENCE:${packageAndId(id).join(":")}`,
        isNameSet: true,
        isDescriptionSet: Boolean(e.description),
        parameterValues: [{ id: { displayKey: "TargetVersion" }, useDefaultValue: false, value: { paramRef: "TargetVersion" } }],
      };
    }
    case "conversion": {
      const cv = s as Extract<StepSpec, { type: "conversion" }>;
      const measures = c.m.measures.map((x) => x.name);
      const meas = (n: string) => {
        const hit = c.m.measures.find((x) => norm(x.name) === norm(n) || norm(x.description) === norm(n));
        if (!hit) throw new Error(`Measure '${n}' not in ${c.m.name}. Available: ${measures.join(", ")}`);
        return hit.name;
      };
      return {
        ...base,
        stepType: "CONVERSION",
        sourceContext: filterContext(c, cv.filters),
        sourceContextFilterParamRefs: [],
        // rates of the booking month, rate category taken from the version (recorded defaults)
        conversionRules: cv.rules.map((r) => ({
          source: { hierarchyName: null, memberId: meas(r.from) },
          target: { hierarchyName: null, memberId: meas(r.to) },
          fixedDate: null,
          delta: { granularity: "MONTH", shift: 0 },
          externalRatesType: null,
          category: "DYNAMIC",
          rateVersion: null,
        })),
        writeMode: (cv.writeMode ?? "overwrite").toUpperCase(),
      };
    }
    default:
      throw new Error(`Unknown step type '${(s as Json).type}' — use formula, copy, crossModelCopy, allocation, dataAction or conversion`);
  }
}

function buildParameter(c: Ctx, p: ParameterSpec): Json {
  if (p.type === "number")
    return { id: randomUUID(), displayKey: p.id, displayName: p.prompt, description: p.description ?? "", inputType: "PROMPT", type: "DOUBLE", value: String(p.default ?? ""), isTargetVersionParameter: false };
  return {
    id: randomUUID(),
    displayKey: p.id,
    displayName: p.prompt,
    description: p.description ?? "",
    inputType: "PROMPT",
    cubeId: null,
    cubeType: "DEFAULT",
    dimensionId: c.dim(p.dimension),
    // a prompt on the date dimension must use its calendar hierarchy (SAC: PARAMETER_NEED_CALENDARYEAR_HIERARCHY)
    hierarchyName: c.isTime(c.dim(p.dimension)) ? "YQM" : null,
    hierarchyLevel: p.anyLevel ? "ANY" : "LEAF",
    dataType: null,
    decimalPlaces: null,
    allowAllMember: false,
    type: "MEMBER",
    cardinality: p.multiple ? "MULTI" : "SINGLE",
    value: p.multiple ? { memberIds: [], hierarchyName: null } : { memberId: null, hierarchyName: null },
    isTargetVersionParameter: false,
  };
}

async function sequence(spec: DataActionSpec): Promise<Json> {
  const tpl = JSON.parse(readFileSync(TEMPLATE, "utf8"));
  const seq = structuredClone(tpl.data.p2);
  const c = await context(spec.cubeId);
  seq.name = spec.name;
  seq.description = spec.description ?? "";
  seq.defaultCubeId = c.m.cubeId;
  seq.planningSteps = [];
  for (const s of spec.steps) seq.planningSteps.push(await buildStep(c, s, tpl.data.p2.planningSteps[0]));
  seq.parameters = [...seq.parameters.map((p: Json) => ({ ...p, id: randomUUID() })), ...(spec.parameters ?? []).map((p) => buildParameter(c, p))];
  seq.debugData = { ...seq.debugData, dataActionName: spec.name, defaultCubeId: c.m.cubeId };
  return seq;
}

async function validateSequence(seq: Json): Promise<{ ok: boolean; problems: Json[] }> {
  const { debugData, ...meta } = seq;
  void debugData;
  const res = await objectmgr({
    action: "callFunction",
    data: ["PLANNINGSEQUENCE", "validate", [{ scope: "DESIGNER", sequenceMetadata: meta, sequenceId: null, loadScriptContents: true, bDefaultCubeChanged: true }]],
  });
  const stepName = new Map<string, string>(seq.planningSteps.map((st: Json) => [st.id, st.name]));
  const problems: Json[] = [];
  for (const [stepId, groups] of Object.entries(res?.stepMessagesByStepId ?? {}))
    for (const msgs of Object.values(groups as Json))
      for (const m of msgs as Json[])
        problems.push({ step: stepName.get(stepId) ?? stepId, severity: m.severity, line: m.line, column: m.start, code: m.message?.code, text: m.message?.text ?? m.message?.params });
  for (const m of Object.values(res?.sequenceMessages ?? {}).flat() as Json[]) problems.push({ step: "(data action)", severity: m.severity, code: m.message?.code, text: m.message?.text ?? m.message?.params });
  return { ok: !problems.some((p) => p.severity === "E"), problems };
}

/** Validate all steps; returns problems per step name (empty = fine). */
export async function validateDataAction(spec: DataActionSpec): Promise<{ ok: boolean; problems: Json[] }> {
  return validateSequence(await sequence(spec));
}

/** Decimals each measure stores (cube column scale; 7 = SAC default). */
export async function measureScales(cubeId: string): Promise<Record<string, number>> {
  const { getDesignTime } = await import("./model-create.js");
  const { cube } = await getDesignTime(cubeId);
  const out: Record<string, number> = {};
  for (const ms of cube.measures ?? []) {
    const col = (cube.columns ?? []).find((c: Json) => c.name === (ms.columnReference ?? ms.name));
    if (typeof col?.scale === "number") out[ms.name] = col.scale;
  }
  return out;
}

/**
 * SAC cuts off (does not round) results to the decimals a measure stores: × 0.98 on a measure with 0 decimals turned
 * 552,363.28 into 552,275 (T12 task 8, 184 of 192 cells cut). Warn for multiplying/dividing steps without ROUND().
 */
export async function roundingWarnings(cubeId: string, steps: StepSpec[]): Promise<string[]> {
  const fixed = Object.entries(await measureScales(cubeId).catch(() => ({}) as Record<string, number>)).filter(([, s]) => s < 7);
  if (!fixed.length) return [];
  const out: string[] = [];
  for (const s of steps) {
    const kind = s.type ?? "formula";
    const script = kind === "formula" ? String((s as Json).script ?? "") : "";
    const factor = kind === "copy" ? Number((s as Json).factor ?? 1) : 1;
    const scales = kind === "formula" ? /[*/]/.test(script.replace(/\/\/.*$/gm, "").replace(/\[[a-z]\//g, "[")) && !/ROUND\s*\(/i.test(script) : factor !== 1;
    if (!scales) continue;
    const used = kind === "formula" ? fixed.filter(([name]) => !/\[d\/Measures\]\s*=/.test(script) || script.includes(`"${name}"`)) : fixed;
    if (used.length)
      out.push(
        `Step '${s.name}': ${used.map(([n, d]) => `${n} stores ${d} decimal${d === 1 ? "" : "s"}`).join(", ")} — SAC cuts off further digits instead of rounding (× 0.98 on whole pieces loses up to 1 per cell). Wrap the result in ROUND(…, ${used[0][1]}) to round.`,
      );
  }
  return out;
}

export async function createDataAction(spec: DataActionSpec): Promise<{ dataActionId: string; validation: Json; warnings?: string[] }> {
  const seq = await sequence(spec);
  const validation = await validateSequence(seq);
  if (!validation.ok) throw new Error(`Data action has errors, nothing created: ${JSON.stringify(validation.problems)}`);
  const tpl = JSON.parse(readFileSync(TEMPLATE, "utf8"));
  const body = structuredClone(tpl);
  body.data.p2 = seq;
  body.data.p3.resourceOptions.target = { name: spec.name, description: spec.description ?? "", parentResourceId: spec.folderId, copiedSourceObjectId: null };
  // a freshly created model is not usable right away; SAC then refuses to save with a "fatal" validation error
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await objectmgr(body);
      const warnings = await roundingWarnings(spec.cubeId, spec.steps);
      return { dataActionId: res?.id?.name, validation, ...(warnings.length ? { warnings } : {}) };
    } catch (e) {
      if (attempt >= 10 || !String(e).includes("FAILING_CREATE_DUE_TO_FATAL_ERROR")) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

// ── read / update ─────────────────────────────────────────────────────────────────────────────────────────────────

/** "<id>" (own package) or "<package>:<id>" (e.g. imported content in t.XYZ789) */
const ref = (id: string) => {
  const [pkg, name] = packageAndId(id);
  return { type: "PLANNINGSEQUENCE", name, package: pkg };
};

async function readRaw(id: string): Promise<{ seq: Json; name: string; description: string }> {
  const res = await objectmgr({
    action: "readObject",
    data: { p1: ref(id), p2: false, p3: { bIncludeAdditionalData: true, resourceOptions: { metadata: { favResId: true, ancestorPath: { name: true, description: true, access: true, spaceId: true, parentResId: true }, access: true } } } },
  });
  const seq = res?.data?.sequence ?? res?.sequence;
  if (!seq) throw new Error(`Data action ${id} could not be read`);
  const meta = res?.metadata?.resource ?? {};
  return { seq, name: meta.name ?? seq.name ?? id, description: meta.description ?? seq.description ?? "" };
}

const stepSummary = (s: Json) => {
  const base = { name: s.name, type: s.stepType };
  switch (s.stepType) {
    case "SCRIPT":
      return { ...base, script: s.scriptContent };
    case "COPY":
      return { ...base, rules: (s.copyRules ?? []).map((r: Json) => ({ dimension: r.dimensionId, from: r.source?.memberId, to: r.target?.memberIds })), factor: s.copyFactor, writeMode: s.writeMode };
    case "CROSSMODELCOPY":
      return { ...base, sourceModel: s.sourceCubeId, sourceVersion: s.sourceContext?.Version?.memberId, writeMode: s.writeMode };
    case "ALLOCATION":
      return { ...base, source: s.sourceDimensions?.[0]?.id, rules: s.allocationRules };
    case "NESTED_SEQUENCE":
      return { ...base, dataAction: s.nestedSequenceId };
    case "CONVERSION":
      return { ...base, rules: (s.conversionRules ?? []).map((r: Json) => ({ from: r.source?.memberId, to: r.target?.memberId })), writeMode: s.writeMode };
    default:
      return base;
  }
};

/** Steps and parameters of a data action. */
export async function getDataAction(idOrName: string): Promise<Json> {
  const id = await resolveDataAction(idOrName);
  const { seq, name, description } = await readRaw(id).catch((e: Error) => {
    // the search can list an object of that name the user may not read (another copy, a folder without access)
    if (/OBJECT_NOT_FOUND/.test(e.message) && !/[0-9A-F]{32}/.test(idOrName))
      throw new Error(`'${idOrName}' was found as ${id}, but SAC doesn't let you read it (no access, or another object with the same name). If you have a link to the data action, pass its id (…/da/PLANNINGSEQUENCE:<package>:<id>).`);
    throw e;
  });
  return {
    id,
    name,
    description,
    model: seq.defaultCubeId,
    steps: (seq.planningSteps ?? []).map(stepSummary),
    parameters: (seq.parameters ?? []).map((p: Json) => ({ id: p.displayKey, prompt: p.displayName, type: p.type, dimension: p.dimensionId, ...(p.type === "DOUBLE" ? { default: p.value } : {}) })),
  };
}

/**
 * Change an existing data action: add steps (at the end or at a position), remove steps by name, add parameters,
 * rename. Validated before saving (what the designer's Save sends: updateObject).
 */
export async function updateDataAction(
  idOrName: string,
  change: { name?: string; description?: string; addSteps?: StepSpec[]; position?: number; removeSteps?: string[]; parameters?: ParameterSpec[] },
): Promise<Json> {
  const id = await resolveDataAction(idOrName);
  const { seq, name, description } = await readRaw(id);
  const tpl = JSON.parse(readFileSync(TEMPLATE, "utf8"));
  const c = await context(seq.defaultCubeId);
  let steps: Json[] = seq.planningSteps ?? [];
  for (const r of change.removeSteps ?? []) {
    if (!steps.some((s) => norm(s.name) === norm(r))) throw new Error(`Step '${r}' not in the data action. Steps: ${steps.map((s) => s.name).join(", ")}`);
    steps = steps.filter((s) => norm(s.name) !== norm(r));
  }
  const added: Json[] = [];
  for (const s of change.addSteps ?? []) added.push(await buildStep(c, s, tpl.data.p2.planningSteps[0]));
  const pos = change.position === undefined ? steps.length : Math.max(0, Math.min(steps.length, change.position));
  steps = [...steps.slice(0, pos), ...added, ...steps.slice(pos)];
  const params = [...(seq.parameters ?? []), ...(change.parameters ?? []).map((p) => buildParameter(c, p))];
  const newName = change.name ?? name;
  const newDesc = change.description ?? description;
  const p3 = { id: null, name: newName, description: newDesc, defaultCubeId: seq.defaultCubeId, planningSteps: steps, parameters: params, version: seq.version, debugData: { debugSessionId: null, debugContextId: null, dataActionName: newName, defaultCubeId: seq.defaultCubeId, debugPoints: [] } };
  const validation = await validateSequence(p3);
  if (!validation.ok) throw new Error(`Data action has errors, nothing saved: ${JSON.stringify(validation.problems)}`);
  await objectmgr({
    action: "updateObject",
    data: { p1: ref(id), p2: -1, p3, p4: { ignoreVersion: true, resourceOptions: { target: { name: newName, description: newDesc } }, isDefaultCubeChanged: false } },
  });
  return { id, name: newName, steps: steps.map((s) => `${s.name} (${s.stepType})`), validation };
}

/** Default (first) parent-child hierarchy of a dimension, from the data export service; null if it has none. */
export const hierarchyNameOf = (cubeId: string, dim: string) => dimensionHierarchy(cubeId, dim);

async function dimensionHierarchy(cubeId: string, dim: string): Promise<string | null> {
  try {
    const res = (await sacGet(getConfig(), `/api/v1/dataexport/providers/sac/${cubeId}/${encodeURIComponent(dim)}MasterWithHierarchy?$top=1`)) as Json;
    const col = Object.keys(res?.value?.[0] ?? {}).find((k) => k.endsWith("_PARENTID"));
    return col ? col.slice(0, -"_PARENTID".length) : null;
  } catch {
    return null;
  }
}

/**
 * Run a data action (what a Data Action Starter / DataAction.execute() sends). autoPublish writes the result into the
 * public target version; without it the change stays in the user's private edit of that version.
 */
export async function runDataAction(opts: {
  dataActionId: string;
  targetVersion: string;
  autoPublish?: boolean;
  context?: { type: string; resourceId: string; name: string };
  /** values for the data action's own parameters: id → member id(s) or number */
  parameters?: Record<string, string | string[] | number>;
}): Promise<Json> {
  // member prompts on a dimension with a hierarchy need its name (recorded: value {memberId, hierarchyName "H_REGION"};
  // with hierarchyName null SAC runs without error but writes nothing)
  let defs: Json[] = [];
  let cube = "";
  if (Object.keys(opts.parameters ?? {}).length) {
    const { seq } = await readRaw(opts.dataActionId);
    defs = seq.parameters ?? [];
    cube = seq.defaultCubeId;
    for (const k of Object.keys(opts.parameters ?? {}))
      if (!defs.some((d) => d.displayKey === k)) throw new Error(`Parameter '${k}' not in the data action. Parameters: ${defs.map((d) => d.displayKey).join(", ")}`);
  }
  const params: Json[] = [{ id: { displayKey: "TargetVersion" }, value: { memberId: opts.targetVersion, hierarchyName: null }, source: "TRIGGER", inputType: "FIXED", useDefaultValue: false }];
  for (const [k, v] of Object.entries(opts.parameters ?? {})) {
    const def = defs.find((d) => d.displayKey === k);
    let value: Json;
    if (def?.type === "DOUBLE" || typeof v === "number") value = String(v);
    else if (typeof v === "string" && v.trim().startsWith("{")) value = JSON.parse(v); // raw prompt value (expert use)
    else {
      const h = def?.hierarchyName ?? (def?.dimensionId ? await dimensionHierarchy(def.cubeId ?? cube, def.dimensionId) : null);
      const many = def?.cardinality === "MULTI";
      // date prompts (calendar hierarchy YQM) take the member as a path: ["(all)", "2026", "20264", "202611"]
      // (plain "202611" runs without error but writes nothing — recorded 2026-11-14)
      const asMember = (x: string) => (h === "YQM" ? datePath(x) : x);
      const list = (Array.isArray(v) ? v : [v]).map(asMember);
      value = many ? { memberIds: list, hierarchyName: h } : { memberId: list[0], hierarchyName: h };
    }
    params.push({ id: { displayKey: k }, value, source: "TRIGGER", inputType: "FIXED", useDefaultValue: false });
  }
  const res = await objectmgr({
    action: "callFunction",
    data: {
      p1: `PLANNINGSEQUENCE:${packageAndId(opts.dataActionId).join(":")}`,
      p2: "execute",
      p3: [
        {
          syncMode: true,
          localCurrency: false,
          autoPublish: { enabled: opts.autoPublish ?? false, filterOutReadOnlyFacts: false },
          planningArea: { type: "Default" },
          variables: {},
          requestId: randomUUID(),
          mdsVariables: {},
        },
        opts.context ?? { type: "PLANNINGSEQUENCE", resourceId: opts.dataActionId, name: opts.dataActionId },
        params,
        [],
      ],
    },
  });
  return res;
}

export interface RollingForecastTemplate {
  /** default growth in % offered in the prompt (default 0) */
  growth?: number;
  /** year whose actuals are copied into the target version first (default: current year) */
  actualYear?: number;
  /** members without history, forecast as a share of a reference member, e.g. new product = 60 % of an existing one */
  newMembers?: { dimension: string; member: string; reference: string; share: number }[];
  /** measures (default: all plannable measures) */
  measures?: string[];
  /** step names and prompts as SAC shows them (data action editor, run dialog); default en */
  language?: "en" | "de";
}

/**
 * Rolling forecast as a ready data action (T13): step 1 copies the actuals of the year into the target version
 * (forecast = actuals + projection; otherwise quarter totals that include the cut-over month lose the actual months),
 * step 2 projects the prompted months (P_FROM..P_TO) from the same month of the previous year — actuals, where there are
 * none the previous year's forecast — times (1 + P_GROWTH %), rounded to each measure's decimals; new members get a
 * share of a reference member.
 */
export async function rollingForecastSpec(cubeId: string, t: RollingForecastTemplate): Promise<{ steps: StepSpec[]; parameters: ParameterSpec[] }> {
  const c = await context(cubeId);
  const scales = await measureScales(c.m.cubeId).catch(() => ({}) as Record<string, number>);
  const measures = (t.measures?.length ? t.measures : c.m.measures.filter((x) => !x.calculated).map((x) => x.name)).map((w) => {
    const hit = c.m.measures.find((x) => norm(x.name) === norm(w) || norm(x.description) === norm(w));
    if (!hit) throw new Error(`Measure '${w}' not in ${c.m.name}`);
    return hit.name;
  });
  const year = t.actualYear ?? new Date().getFullYear();
  const q = (s: string) => `"${s}"`;
  const ms = `MEMBERSET [d/Measures] = (${measures.map(q).join(",")})`;
  const round = (m: string, expr: string) => ((scales[m] ?? 7) < 7 ? `ROUND(${expr}, ${scales[m]})` : expr);
  const en = (t.language ?? "en") === "en";
  // parameter ids show in the data action editor, prompts in the run dialog
  const P = en ? { from: "P_FROM", to: "P_TO", growth: "P_GROWTH" } : { from: "P_VON", to: "P_BIS", growth: "P_WACHSTUM" };
  const growth = `(1 + %${P.growth}% / 100)`;
  const lines: string[] = [];
  for (const m of measures) {
    lines.push(`DATA([d/Measures] = ${q(m)}) = ${round(m, `RESULTLOOKUP([d/Measures] = ${q(m)}, [d/${c.m.timeDimension}] = PREVIOUS(12)) * ${growth}`)}`);
    lines.push(`DATA([d/Measures] = ${q(m)}) = ${round(m, `RESULTLOOKUP([d/Version] = "public.Actual", [d/Measures] = ${q(m)}, [d/${c.m.timeDimension}] = PREVIOUS(12)) * ${growth}`)}`);
  }
  for (const n0 of t.newMembers ?? []) {
    const d = c.dim(n0.dimension);
    // names work too ("Dark Chocolate", "Vanilla" → member ids)
    const all = await dimensionMembers(c.m, d).catch(() => [] as { id: string; description: string }[]);
    const idOf = (w: string) => {
      const hit = all.find((x) => norm(x.id) === norm(w)) ?? all.find((x) => norm(x.description) === norm(w));
      if (!hit) throw new Error(`'${w}' is not a member of ${d}. Members: ${all.slice(0, 20).map((x) => `${x.id} (${x.description})`).join(", ")}`);
      return hit.id;
    };
    const n = { ...n0, member: idOf(n0.member), reference: idOf(n0.reference) };
    lines.push(`// ${n.member}: no history — ${Math.round(n.share * 100)} % of ${n.reference}`);
    for (const m of measures) lines.push(`DATA([d/${d}] = ${q(n.member)}, [d/Measures] = ${q(m)}) = ${round(m, `RESULTLOOKUP([d/${d}] = ${q(n.reference)}, [d/Measures] = ${q(m)}) * ${n.share}`)}`);
  }
  return {
    steps: [
      {
        type: "formula",
        name: en ? "Copy Actuals" : "Ist übernehmen",
        script: [`// actuals of ${year} into the target version (forecast = actuals + projection)`, `MEMBERSET [d/${c.m.timeDimension}] = "${year}01" TO "${year}12"`, ms, `DATA() = RESULTLOOKUP([d/Version] = "public.Actual")`].join("\n"),
      },
      {
        type: "formula",
        name: en ? "Calculate Forecast" : "Forecast rechnen",
        script: [`MEMBERSET [d/${c.m.timeDimension}] = %${P.from}% TO %${P.to}%`, ms, "// same month of the previous year (actuals, else the previous year's forecast) plus growth", ...lines].join("\n"),
      },
    ],
    parameters: [
      { type: "member", id: P.from, prompt: en ? "First Forecast Month" : "Erster Forecast-Monat", dimension: c.m.timeDimension },
      { type: "member", id: P.to, prompt: en ? "Last Forecast Month" : "Letzter Forecast-Monat", dimension: c.m.timeDimension },
      { type: "number", id: P.growth, prompt: en ? "Growth in %" : "Wachstum in %", default: t.growth ?? 0 },
    ],
  };
}
