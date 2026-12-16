import type { UiRole } from "../lib/roles";
import { EmPage } from "./EmPage";
import { ExecPage } from "./ExecPage";
import { OrchestratorPage } from "./OrchestratorPage";
import { PmPage } from "./PmPage";
import { ReviewerPage } from "./ReviewerPage";

/** One page per role; each has its own first screen and composition. */
export function RolePage({ role }: { role: UiRole }) {
  switch (role) {
    case "exec":
      return <ExecPage />;
    case "pm":
      return <PmPage />;
    case "em":
      return <EmPage />;
    case "orchestrator":
      return <OrchestratorPage />;
    case "reviewer":
      return <ReviewerPage />;
  }
}
