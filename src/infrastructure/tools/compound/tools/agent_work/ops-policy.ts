import type { OpsPolicyProvider } from "../../../../../domain/policy";
import { getOpsPolicyProvider } from "../../shared/runtime";

/**
 * The team policy as the lifecycle services read it. Resolved on first use, not
 * when the service is built: an action that never consults the policy (reading
 * a work product, a heartbeat on a task) must not need the policy store.
 */
export const lazyOpsPolicy: OpsPolicyProvider = {
  get: () => getOpsPolicyProvider().get(),
};
