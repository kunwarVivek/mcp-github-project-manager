import type { LabelService } from "../LabelService";
import { refusalOf } from "./refusal";

export interface LabelSpec {
  name: string;
  color?: string;
  description?: string;
}

/**
 * Makes sure a repository label exists; the one place AI paths create labels.
 *
 * GitHub label names are unique case-insensitively, and a listing holds one page
 * (so it cannot prove absence), and another writer may create the label between
 * the read and the write. So: a case-insensitive match in `known` (default: the
 * repository's label listing) is a hit, and an "already exists" refusal of the
 * create is a hit too. Any other failure is thrown.
 *
 * @param known label names already read by the caller; saves the listing call.
 * @returns `created: false` when the label was already there.
 */
export async function ensureLabel(
  labels: Pick<LabelService, "listLabels" | "createLabel">,
  spec: LabelSpec,
  known?: Iterable<string>
): Promise<{ created: boolean }> {
  const names = known ?? (await labels.listLabels({ limit: 100 })).map((l) => l.name);
  const wanted = spec.name.toLowerCase();
  for (const name of names) {
    if (name.toLowerCase() === wanted) return { created: false };
  }
  try {
    await labels.createLabel(spec);
    return { created: true };
  } catch (error) {
    if (refusalOf(error)?.code === "ALREADY_EXISTS") return { created: false };
    throw error;
  }
}
