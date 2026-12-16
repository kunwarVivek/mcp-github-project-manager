import { z } from "zod";
import {
  boundPerProject,
  type CalibrationRecord,
  CalibrationRecordSchema,
  type CalibrationStore,
} from "../../domain/calibration";
import { RegistryBranchFile } from "../agent/RegistryBranchFile";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";

/** File on the `agent-registry` orphan branch holding the repository's calibration records. */
export const CALIBRATION_FILE = "calibration/estimates.json";

const FileSchema = z.array(CalibrationRecordSchema);

/**
 * Estimate-vs-actual records on the registry branch, written through
 * {@link RegistryBranchFile}'s sha compare-and-swap like every other registry file, so the
 * calibration survives restarts and is shared by replicas.
 */
export class RegistryCalibrationStore implements CalibrationStore {
  private readonly file: RegistryBranchFile<CalibrationRecord[]>;

  constructor(
    factory: GitHubRepositoryFactory,
    options: { ensureBranch: () => Promise<unknown>; sleep?: (ms: number) => Promise<void> }
  ) {
    this.file = new RegistryBranchFile<CalibrationRecord[]>(factory, {
      path: CALIBRATION_FILE,
      empty: () => [],
      parse: (value) => FileSchema.parse(value),
      message: "Record estimation calibration",
      ensureBranch: options.ensureBranch,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
  }

  read(): Promise<CalibrationRecord[]> {
    return this.file.read();
  }

  append(record: CalibrationRecord): Promise<CalibrationRecord[]> {
    const checked = CalibrationRecordSchema.parse(record);
    return this.file.update((current) =>
      boundPerProject([
        ...current.filter(
          (r) => !(r.projectId === checked.projectId && r.taskId === checked.taskId)
        ),
        checked,
      ])
    );
  }
}
