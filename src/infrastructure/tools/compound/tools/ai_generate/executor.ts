import { TaskMaterializationService } from "../../../../../services/TaskMaterializationService";
import { executeAddFeature } from "../../../ai-tasks/AddFeatureTool";
import { executeAnalyzeTaskComplexity } from "../../../ai-tasks/AnalyzeTaskComplexityTool";
import { executeCreateTraceabilityMatrix } from "../../../ai-tasks/CreateTraceabilityMatrixTool";
import { executeEnhancePRD } from "../../../ai-tasks/EnhancePRDTool";
import { executeExpandTask } from "../../../ai-tasks/ExpandTaskTool";
import { executeGeneratePRD } from "../../../ai-tasks/GeneratePRDTool";
import { executeGetNextTask } from "../../../ai-tasks/GetNextTaskTool";
import { executeParsePRD } from "../../../ai-tasks/ParsePRDTool";
import { unknownAction } from "../../shared/errors";
import { route } from "../../shared/routing";
import { memoOnPMS } from "../../shared/services";
import type { AiGenerateArgs } from "./schema";

const getMaterializationService = memoOnPMS((pms) => new TaskMaterializationService(pms));

export async function executeAiGenerate(args: AiGenerateArgs): Promise<unknown> {
  const { action, ...rest } = args;

  switch (action) {
    case "generate_prd":
      return route(executeGeneratePRD, rest);
    case "enhance_prd":
      return route(executeEnhancePRD, rest);
    case "parse_prd":
      return route(executeParsePRD, rest);
    case "add_feature":
      return route(executeAddFeature, rest);
    case "get_next_task":
      return route(executeGetNextTask, rest);
    case "analyze_complexity":
      return route(executeAnalyzeTaskComplexity, rest);
    case "expand_task":
      return route(executeExpandTask, rest);
    case "create_traceability_matrix":
      return route(executeCreateTraceabilityMatrix, rest);
    case "materialize_tasks":
      return getMaterializationService().materialize(rest);
    default:
      unknownAction("ai_generate", action);
  }
}
