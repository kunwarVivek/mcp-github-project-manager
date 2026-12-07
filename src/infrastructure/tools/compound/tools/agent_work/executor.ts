import { AgentContextService } from "../../../../../services/agent/AgentContextService";
import { TaskCheckoutService } from "../../../../../services/agent/TaskCheckoutService";
import { WorkProductStore } from "../../../../agent/WorkProductStore";
import {
  executeAgentHeartbeat,
  executeApproveTask,
  executeCheckoutTask,
  executeCheckWorkStatus,
  executeCompleteTask,
  executeGetTaskContext,
  executeRegisterAgent,
  executeRejectTask,
  executeReleaseTask,
  executeSubmitForReview,
} from "../../../agent-orchestration-tools";
import { getSharedAgentStore } from "../../../shared-services";
import { createGitHubFactory } from "../../../tool-factory";
import { route, withoutAction } from "../../shared/routing";
import type { AgentWorkArgs } from "./schema";

export async function executeAgentWork(args: AgentWorkArgs): Promise<unknown> {
  switch (args.action) {
    case "register":
      return route(executeRegisterAgent, withoutAction(args));
    case "checkout_task":
      return route(executeCheckoutTask, withoutAction(args));
    case "release_task":
      return route(executeReleaseTask, withoutAction(args));
    case "complete_task":
      return route(executeCompleteTask, withoutAction(args));
    case "heartbeat":
      return route(executeAgentHeartbeat, withoutAction(args));
    case "check_work_status":
      return route(executeCheckWorkStatus, withoutAction(args));
    case "get_task_context":
      return route(executeGetTaskContext, withoutAction(args));
    case "submit_for_review":
      return route(executeSubmitForReview, withoutAction(args));
    case "approve_task":
      return route(executeApproveTask, withoutAction(args));
    case "reject_task":
      return route(executeRejectTask, withoutAction(args));
    case "validate_work_product": {
      const factory = createGitHubFactory();
      const wpStore = new WorkProductStore(factory);
      const issueNumber = parseInt(args.taskId, 10);
      if (Number.isNaN(issueNumber))
        return { valid: false, findings: ["Invalid taskId — expected issue number"] };

      // 1. Get work products for this issue
      const products = await wpStore.listForIssue(issueNumber);
      if (products.length === 0) {
        return {
          valid: false,
          findings: ["No work product submitted for this task"],
          recommendation: "reject",
        };
      }
      const latest = products[products.length - 1];

      // 2. Get issue body for acceptance criteria
      const config = factory.getConfig();
      const octokit = factory.getOctokit();
      const { data: issue } = await octokit.rest.issues.get({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
      });

      // 3. Extract acceptance criteria from issue body
      const body = issue.body || "";
      const criteriaLines: string[] = [];
      let inCriteria = false;
      for (const line of body.split("\n")) {
        if (/acceptance\s*criteria/i.test(line)) {
          inCriteria = true;
          continue;
        }
        if (inCriteria && /^\s*[-*]/.test(line)) {
          criteriaLines.push(line.replace(/^\s*[-*]\s*\[.?\]\s*/, "").trim());
        } else if (inCriteria && line.trim() === "") {
          // blank line after criteria section ends it
        } else if (inCriteria && /^#/.test(line)) {
          inCriteria = false;
        }
      }

      // 4. Validate
      const findings: string[] = [];
      if (latest.filesChanged.length === 0) findings.push("No files changed in work product");
      if (!latest.testResults) findings.push("No test results attached");
      else {
        if (latest.testResults.passed === 0) findings.push("Zero tests passing");
        if (latest.testResults.failed > 0)
          findings.push(`${latest.testResults.failed} test(s) failing`);
      }
      if (!latest.summary || latest.summary.length < 10)
        findings.push("Work product summary is too brief");

      const valid = findings.length === 0;
      const recommendation = valid
        ? "approve"
        : (latest.testResults?.failed ?? 0) > 0
          ? "reject"
          : "needs_work";

      return {
        valid,
        findings,
        workProduct: {
          id: latest.id,
          agentId: latest.agentId,
          files: latest.filesChanged,
          tests: latest.testResults,
          branch: latest.branch,
          summary: latest.summary,
        },
        acceptanceCriteria: criteriaLines,
        recommendation,
      };
    }
    case "get_handoff_context": {
      // Enriched context for subtask agents — includes parent issue,
      // prior work product, rejection feedback, and subtask scope
      const factory = createGitHubFactory();
      const config = factory.getConfig();
      const octokit = factory.getOctokit();
      const wpStore = new WorkProductStore(factory);
      const checkout = new TaskCheckoutService(
        factory,
        getSharedAgentStore(),
        new AgentContextService(factory)
      );
      const issueNumber = parseInt(args.taskId, 10);
      if (Number.isNaN(issueNumber)) return { error: "Invalid taskId" };

      // 1. Get this issue
      const { data: issue } = await octokit.rest.issues.get({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
      });

      // 2. Check if this is a sub-issue — look for parent reference in body
      let parentContext = null;
      const parentMatch = issue.body?.match(/\*\*Parent task:\*\*\s*#(\d+)/);
      if (parentMatch) {
        const parentNumber = parseInt(parentMatch[1], 10);
        const { data: parent } = await octokit.rest.issues.get({
          owner: config.owner,
          repo: config.repo,
          issue_number: parentNumber,
        });

        // Get parent's work products (what was already tried)
        const parentProducts = await wpStore.listForIssue(parentNumber);
        const latestParentWP =
          parentProducts.length > 0 ? parentProducts[parentProducts.length - 1] : null;

        // Newest rejection feedback recorded on the parent (all comment pages)
        const rejectionFeedback = (await checkout.getReworkFeedback(parentNumber))?.body ?? null;

        parentContext = {
          issueNumber: parentNumber,
          title: parent.title,
          body: parent.body?.slice(0, 2000),
          state: parent.state,
          priorWorkProduct: latestParentWP
            ? {
                files: latestParentWP.filesChanged,
                tests: latestParentWP.testResults,
                branch: latestParentWP.branch,
                summary: latestParentWP.summary,
              }
            : null,
          rejectionFeedback,
        };
      }

      // 3. Extract acceptance criteria from this issue
      const body = issue.body || "";
      const criteria: string[] = [];
      let inCriteria = false;
      for (const line of body.split("\n")) {
        if (/acceptance\s*criteria/i.test(line)) {
          inCriteria = true;
          continue;
        }
        if (inCriteria && /^\s*[-*]/.test(line))
          criteria.push(line.replace(/^\s*[-*]\s*\[.?\]\s*/, "").trim());
        else if (inCriteria && /^#/.test(line)) inCriteria = false;
      }

      return {
        issue: {
          number: issue.number,
          title: issue.title,
          body: issue.body?.slice(0, 2000),
          labels: issue.labels.map((l) => (typeof l === "string" ? l : l.name)),
        },
        acceptanceCriteria: criteria,
        isSubtask: !!parentContext,
        parentContext,
        // Newest rejection feedback on this task's own issue (rework context).
        reworkFeedback: (await checkout.getReworkFeedback(issueNumber)) ?? null,
      };
    }
  }
}
