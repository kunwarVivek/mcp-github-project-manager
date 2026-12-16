import { CalibrationLedger } from "../../services/ai/CalibrationLedger";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import { RegistryCalibrationStore } from "./RegistryCalibrationStore";

const ledgers = new Map<string, CalibrationLedger>();

/**
 * The process-wide ledger of the factory's repository. The tool executors build their services
 * per call, so the ledger (and its loaded records) must outlive them.
 *
 * @param ensureBranch - Creates the registry branch when missing, e.g. `() => agentStore.listAgents()`.
 */
export function calibrationLedgerFor(
  factory: GitHubRepositoryFactory,
  ensureBranch: () => Promise<unknown>
): CalibrationLedger {
  const { owner, repo } = factory.getConfig();
  const key = `${owner}/${repo}`.toLowerCase();
  let ledger = ledgers.get(key);
  if (!ledger) {
    ledger = new CalibrationLedger(new RegistryCalibrationStore(factory, { ensureBranch }));
    ledgers.set(key, ledger);
  }
  return ledger;
}

/** Drop every process-wide ledger (tests). */
export function clearCalibrationLedgers(): void {
  ledgers.clear();
}
