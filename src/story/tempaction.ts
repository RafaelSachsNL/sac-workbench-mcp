/**
 * Run advanced-formula steps once on a version through a temporary data action: created next to the model, run
 * (unpublished), moved to Deleted Files. SAC records the run as ONE history step — used by sac_plan_copy and by
 * sac_plan_write for many leaf cells (T10: 96 single InA writes = 96 history steps, 58 s).
 */

import { contentlib } from "./content.js";
import { getDesignTime } from "./model-create.js";
import { createDataAction, runDataAction, validateDataAction } from "./dataaction.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

const spec = async (cubeId: string, modelName: string, label: string, scripts: string[]) => {
  const { parentResId } = await getDesignTime(cubeId);
  return {
    name: `MCP_${label}_${modelName}_${Date.now()}`.slice(0, 60),
    description: `Temporary step of the SAC MCP server (${label.toLowerCase()}) — safe to delete`,
    folderId: parentResId,
    cubeId,
    steps: scripts.map((script, i) => ({ type: "formula" as const, name: scripts.length > 1 ? `Step ${i + 1}` : label, script })),
  };
};

export async function validateTempFormula(cubeId: string, modelName: string, label: string, scripts: string[]) {
  return validateDataAction(await spec(cubeId, modelName, label, scripts));
}

export async function runTempFormula(cubeId: string, modelName: string, label: string, scripts: string[], targetVersion: string): Promise<Json> {
  const { dataActionId } = await createDataAction(await spec(cubeId, modelName, label, scripts));
  try {
    return await runDataAction({ dataActionId, targetVersion, autoPublish: false });
  } finally {
    await contentlib("stageDeleteList", { resourceIds: [dataActionId], deleteOpt: { onRemote: true } }).catch(() => undefined);
  }
}
