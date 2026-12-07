import { ProjectFieldSetup } from "../../../../agent/ProjectFieldSetup";
import { executeHealthCheck } from "../../../health-tools";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";
import type { SystemArgs } from "./schema";

export async function executeSystem(args: SystemArgs): Promise<unknown> {
  const { action, ...rest } = args;

  switch (action) {
    case "health_check":
      return executeHealthCheck();

    case "setup_project_fields": {
      const factory = createGitHubFactory();
      const setup = new ProjectFieldSetup(factory);
      return setup.ensureFields(rest.projectId as string);
    }

    default:
      unknownAction("system", action);
  }
}
