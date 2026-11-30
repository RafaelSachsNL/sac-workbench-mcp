/**
 * Measure-vs-measure variance on an axis chart (Builder → Chart Add-Ons → Variance), recorded from the UI.
 * The variance is a calculated member of the measure dimension (CustomDimension1) inside the widget's own query
 * (vizDefinition.ffQuery) plus a declarative vizDefinition.variances entry.
 * Compare A (reference, usually the plotted measure) to B (base): variance = A − B.
 */

import { randomUUID } from "node:crypto";
import { findRegistryWidget } from "./format.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

/** A measure operand: a model measure or a story calculation (ref = entity id, member = member name in the query). */
export interface MeasureOperand {
  ref: string;
  member: string;
  caption: string;
}

export const modelMeasure = (datasetId: string, m: string): MeasureOperand => ({
  ref: JSON.stringify([{ datasetId }, { dimensionId: "CustomDimension1" }, { measureId: m }]),
  member: m,
  caption: m,
});

export const calculation = (id: string, name: string): MeasureOperand => ({
  ref: JSON.stringify([{ calculationId: id }]),
  member: id,
  caption: name,
});

export type VarianceType = "absolute" | "percentage";

/**
 * Add a variance A − B (absolute) and/or (A − B) / |B| (percentage). Percentage recorded from SAC stories (IBCS work,
 * 2026): calculation type "percentage" with isAbsBasePercentage, query member CalculationType
 * "percentageWithAbsoluteBaseDivideByBase".
 */
export function addMeasureVariance(content: Json, widgetName: string, a: MeasureOperand, b: MeasureOperand, types: VarianceType[] = ["absolute"]) {
  const viz = findRegistryWidget(content, widgetName).definition?.vizDefinition;
  if (!viz?.ffQuery) throw new Error(`'${widgetName}' is not a chart widget`);
  if (!types.length) types = ["absolute"];
  const varId = randomUUID();
  const calcIds = types.map(() => randomUUID());
  const pct = types.includes("percentage");

  viz.variances = [
    ...(viz.variances ?? []),
    {
      id: varId,
      calculations: types.map((type, i) => ({
        id: JSON.stringify([{ calculationId: calcIds[i] }]),
        varianceId: varId,
        base: { measureId: b.ref },
        reference: { measureId: a.ref },
        nullHandling: "null",
        calculationType: type,
        isAbsBasePercentage: pct,
      })),
      calculationType: types,
      base: { isAllMeasure: false, measureId: b.ref, measureCaption: b.caption },
      reference: { isAllMeasure: false, measureId: a.ref, measureCaption: a.caption },
      invertColors: false,
      colorVarianceByAccType: true,
      disableVarianceChartScaling: false,
      nullHandling: "null",
      axisLabel: "",
      viewType: "classic",
      signType: pct ? "+ / -" : "Default",
      percentagePointUnit: "",
      dateModified: Date.now(),
      ...(pct ? { isAbsBasePercentage: true } : {}),
    },
  ];
  (viz.properties ??= {}).dataLabelVariance ??= { visible: false };

  const used = ((viz.initialUQMExternalState ??= {}).usedMeasures ??= []);
  if (!used.includes(b.ref)) used.push(b.ref);

  const measureDim = viz.ffQuery.DimensionsRepo?.Elements?.find((e: Json) => e.Name === "CustomDimension1");
  if (!measureDim) throw new Error("Measure dimension not found in the widget query");
  // the measure filter of the chart selects the plotted measures; the variance members must be selected too
  const measureFilter = (viz.ffQuery.FilterRepo?.DynamicFilter?.FilterRoot?.SubSelections ?? []).find(
    (s: Json) => s.FieldName === "[Measures].[Measures]",
  );
  if (!measureFilter) throw new Error("Measure filter not found in the widget query");
  types.forEach((type, i) => {
    const calcId = calcIds[i];
    (measureDim.MembersRepo ??= []).push({
      AutoSignFlip: true,
      BaseMeasureName: b.member,
      CType: "Variance",
      CalculationType: type === "percentage" ? "percentageWithAbsoluteBaseDivideByBase" : "absolute",
      ComponentTags: [{ KEY: "nonShareableCalcType", VALUE: "variance" }],
      Description: calcId,
      ExceptionsRepo: { CType: "Exceptions", ComponentTags: [{ KEY: "nonShareableCalcType", VALUE: "variance" }] },
      FlattenBaseFilter: true,
      FlattenReferenceFilter: true,
      MemberType: "VarianceMeasure",
      Name: calcId,
      NullHandling: "nullAsNullReferenceMinusBase",
      NumericScale: 7,
      ReferenceMeasureName: a.member,
      ShowMixedUnitCurrency: false,
      Visibility: "Visible",
    });
    (measureDim.OrderedStructureMemberNames ??= []).push(calcId);
    measureFilter.Elements.push({
      CType: "FilterOperation",
      Comparison: "=",
      Exactness: 0,
      FieldName: "[Measures].[Measures]",
      HasDepth: false,
      HasLevelOffset: false,
      Id: randomUUID(),
      IsExcluding: false,
      Values: [{ Value: calcId, ValueType: "String" }],
    });
  });
  return { varianceId: varId, calculationIds: calcIds };
}

/**
 * Variance colours of a story: a theme setting (tile.viz → setting.varianceColor), applied to the story's own copy of
 * its theme (storyWideSettings["story.theme"]). Returns the colours before.
 */
export function setStoryVarianceColors(content: Json, positive: string, negative: string): { before?: Json } {
  const story = content.entities.find((e: Json) => e?.type === "story")?.data;
  const copy = story?.storyWideSettings?.["story.theme"];
  let before: Json;
  let found = false;
  for (const list of [copy?.applyToExisting, copy?.applyToNew])
    for (const grp of list ?? [])
      if (grp?.id === "sap.fpa.story.theme.tile.viz")
        for (const p of grp.preferences ?? [])
          if (p?.type === "sap.lumira.story.setting.varianceColor") {
            const s = (p.settings ??= {});
            before ??= s.varianceColors?.value;
            s.varianceColors = { value: { ...(s.varianceColors?.value ?? {}), positiveColor: positive, negativeColor: negative, nullZeroColor: positive } };
            found = true;
          }
  if (!found) throw new Error("The story has no theme copy with variance colours — apply a theme first (sac_story_apply_theme)");
  if (copy) copy.lastModified = Date.now();
  return { before };
}
