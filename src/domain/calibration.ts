import { z } from "zod";

/** Records kept per project; older ones are dropped on write. */
export const MAX_CALIBRATION_RECORDS_PER_PROJECT = 500;

/** A finished task: its estimate and what it actually took, in the project's Estimate-field unit. */
export const CalibrationRecordSchema = z.object({
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  estimatedPoints: z.number().positive(),
  actualPoints: z.number().positive(),
  completedAt: z.string().min(1),
});

export type CalibrationRecord = z.infer<typeof CalibrationRecordSchema>;

/** Where calibration records live (the registry branch in production). */
export interface CalibrationStore {
  /** Every stored record, oldest first. */
  read(): Promise<CalibrationRecord[]>;
  /** Add (or replace the same task's) record and return the bounded, committed list. */
  append(record: CalibrationRecord): Promise<CalibrationRecord[]>;
}

/** Keep the newest `limit` records of each project, preserving order. */
export function boundPerProject(
  records: CalibrationRecord[],
  limit = MAX_CALIBRATION_RECORDS_PER_PROJECT
): CalibrationRecord[] {
  const seen = new Map<string, number>();
  const keep: CalibrationRecord[] = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i] as CalibrationRecord;
    const count = (seen.get(record.projectId) ?? 0) + 1;
    seen.set(record.projectId, count);
    if (count <= limit) keep.push(record);
  }
  return keep.reverse();
}
