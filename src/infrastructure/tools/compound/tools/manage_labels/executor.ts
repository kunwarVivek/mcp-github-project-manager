import { type ActionOutcome, okOutcome } from "../../../../../domain/contract";
import type { RepositoryLabel } from "../../../../github/repositories/GitHubLabelRepository";
import { nextAction, projectList } from "../../shared/contract";
import { refusable, unknownAction } from "../../shared/errors";
import { repoScopeArgs, repoScopeOf } from "../../shared/repo-scope";
import { getPMS } from "../../shared/services";
import { type ManageLabelsArgs, manageLabelsTool } from "./schema";

const toSummary = ({ name, color, description }: RepositoryLabel) => ({
  name,
  color,
  description,
});

export async function executeManageLabels(args: ManageLabelsArgs): Promise<unknown> {
  const svc = getPMS(repoScopeOf(args));

  switch (args.action) {
    case "list": {
      const page = await svc.labels.listLabelsPage({ limit: args.limit, cursor: args.cursor });
      return projectList(page, args.view, toSummary);
    }
    case "create":
      return refusable(
        async () => {
          const label = await svc.labels.createLabel({
            name: args.name,
            color: args.color,
            description: args.description,
          });
          const outcome: ActionOutcome<RepositoryLabel> = okOutcome(label, {
            nextActions: [
              nextAction(
                manageLabelsTool,
                { action: "list", ...repoScopeArgs(args) },
                `Confirm '${label.name}' is among the repository's labels`
              ),
            ],
          });
          return outcome;
        },
        {
          ALREADY_EXISTS: {
            code: "LABEL_EXISTS",
            hint: "A label with this name already exists: use it as is (manage_labels list shows it) or create one with a different name.",
          },
        }
      );
    default:
      return unknownAction("manage_labels", (args as { action: string }).action);
  }
}
