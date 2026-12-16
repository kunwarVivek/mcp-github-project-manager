import { z } from "zod";
import type { RegistryFileSlot } from "./RegistryAtomicCommit.js";
import type { RegistryBranchFile, RegistryBranchFileOptions } from "./RegistryBranchFile.js";

/** File on the `agent-registry` branch that holds the issue-level claims. */
export const ISSUE_CLAIMS_FILE = "claims.json";

/**
 * Who holds an issue, as the registry sees it.
 *
 * `kind` tells a worker claim from a reviewer claim (`reviewQueue`): releasing
 * a review claim hands the issue back to the review queue, not to the pool.
 * `projectId`/`itemId` name the board item the claim was projected onto, so a
 * release clears exactly that board and no other one tracking the same issue.
 */
export const IssueClaimSchema = z.object({
  issueNumber: z.number().int().positive(),
  agentId: z.string().min(1),
  claimedAt: z.string(),
  kind: z.enum(["work", "review"]).default("work"),
  projectId: z.string().optional(),
  itemId: z.string().optional(),
});

export type IssueClaim = z.infer<typeof IssueClaimSchema>;

const ClaimsDocumentSchema = z.object({
  version: z.literal(1),
  /** Keyed by issue number. */
  claims: z.record(z.string(), IssueClaimSchema),
});

export type ClaimsDocument = z.infer<typeof ClaimsDocumentSchema>;

/** The outcome of {@link IssueClaimStore.acquire}. */
export type ClaimAcquisition =
  | { acquired: true; claim: IssueClaim }
  | { acquired: false; holder: IssueClaim };

/** Where and how `claims.json` is stored; {@link AgentStore.branchFile} adds the branch bootstrap. */
export const issueClaimsFileOptions: Omit<
  RegistryBranchFileOptions<ClaimsDocument>,
  "ensureBranch"
> = {
  path: ISSUE_CLAIMS_FILE,
  empty: () => ({ version: 1, claims: {} }),
  parse: (value) => ClaimsDocumentSchema.parse(value),
  message: "Update issue claims",
};

/**
 * The registry is the arbiter of who holds an issue; the project board is only
 * its projection. Project-item writes are not conditional, so two agents can
 * both "win" a board write. A claim in `claims.json` is committed with a blob
 * sha compare-and-swap: of any number of concurrent acquirers exactly one
 * commit lands, and every other one re-reads, sees the holder, and loses.
 */
export class IssueClaimStore {
  constructor(private readonly file: RegistryBranchFile<ClaimsDocument>) {}

  /**
   * Pure transition of `acquire`, applied to `doc` in place. `holderGone`: a
   * claim held by another agent is taken over (its holder is deregistered, so
   * nobody could ever release it).
   */
  static applyAcquire(
    doc: ClaimsDocument,
    claim: IssueClaim,
    holderGone = false
  ): ClaimAcquisition {
    const key = String(claim.issueNumber);
    const existing = doc.claims[key];
    if (existing && existing.agentId !== claim.agentId && !holderGone) {
      return { acquired: false, holder: existing };
    }
    doc.claims[key] = claim;
    return { acquired: true, claim };
  }

  /** Pure transition of `release`, applied to `doc` in place; returns the dropped claim. */
  static applyRelease(
    doc: ClaimsDocument,
    issueNumber: number,
    holders?: readonly string[]
  ): IssueClaim | undefined {
    const key = String(issueNumber);
    const existing = doc.claims[key];
    if (!existing || (holders && !holders.includes(existing.agentId))) return undefined;
    delete doc.claims[key];
    return existing;
  }

  /** `claims.json` as a file of a multi-file atomic commit. */
  slot(): RegistryFileSlot<ClaimsDocument> {
    return this.file.asSlot();
  }

  /** Every held claim. */
  async list(): Promise<IssueClaim[]> {
    return Object.values((await this.file.read()).claims);
  }

  /** The claim on `issueNumber`, if any. */
  async get(issueNumber: number): Promise<IssueClaim | undefined> {
    return (await this.file.read()).claims[String(issueNumber)];
  }

  /**
   * Take `claim.issueNumber` for `claim.agentId`. Idempotent for the holder
   * itself (its record is refreshed); a different holder wins and is returned.
   */
  async acquire(claim: IssueClaim): Promise<ClaimAcquisition> {
    let outcome: ClaimAcquisition | undefined;
    await this.file.update((doc) => {
      outcome = IssueClaimStore.applyAcquire(doc, claim);
      return doc;
    });
    if (!outcome) throw new Error(`Could not arbitrate the claim on #${claim.issueNumber}`);
    return outcome;
  }

  /**
   * Drop the claim on `issueNumber`.
   *
   * @param holders - when given, the claim is dropped only if one of these
   *   agents holds it; any other holder keeps it.
   * @returns the claim that was removed, or `undefined` when none was dropped.
   */
  async release(issueNumber: number, holders?: readonly string[]): Promise<IssueClaim | undefined> {
    let removed: IssueClaim | undefined;
    await this.file.update((doc) => {
      removed = IssueClaimStore.applyRelease(doc, issueNumber, holders);
      return doc;
    });
    return removed;
  }
}
