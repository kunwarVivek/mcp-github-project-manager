import {
  type CalibrationReport,
  EstimationCalibrator,
  getPointsBand,
} from "../../analysis/EstimationCalibrator";
import type { CalibrationRecord, CalibrationStore } from "../../domain/calibration";

/** What a planner asks for: the calibrated estimator and the report that goes into its output. */
export interface CalibrationSource {
  calibrator(): Promise<EstimationCalibrator>;
  report(): Promise<CalibrationReport>;
}

function toCalibrator(records: CalibrationRecord[]): EstimationCalibrator {
  return new EstimationCalibrator(
    records.map((r) => ({
      taskId: `${r.projectId}:${r.taskId}`,
      title: `#${r.taskId}`,
      estimatedPoints: r.estimatedPoints,
      actualPoints: r.actualPoints,
      complexityBand: getPointsBand(r.estimatedPoints),
      estimatedAt: r.completedAt,
      completedAt: r.completedAt,
    }))
  );
}

/**
 * The estimate-vs-actual loop of one repository: `complete_task` records actuals, the planners
 * (`ai_plan`, task generation) read the calibrated factor. Records are loaded from the store on
 * first use, so the loop survives a restart and per-call service instances; every record
 * refreshes the in-memory view from the committed file.
 */
export class CalibrationLedger implements CalibrationSource {
  private loaded: Promise<EstimationCalibrator> | undefined;

  constructor(private readonly store: CalibrationStore) {}

  calibrator(): Promise<EstimationCalibrator> {
    if (!this.loaded) {
      const load = this.store.read().then(toCalibrator);
      // A failed load is not cached: the next call tries again.
      load.catch(() => {
        if (this.loaded === load) this.loaded = undefined;
      });
      this.loaded = load;
    }
    return this.loaded;
  }

  /** The report of the calibration, or an uncalibrated one saying the history could not be read. */
  async report(): Promise<CalibrationReport> {
    try {
      return (await this.calibrator()).getCalibrationReport();
    } catch (error) {
      return {
        calibrated: false,
        factor: 1,
        samples: 0,
        caveat: `Uncalibrated: the calibration history could not be read (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
  }

  /** Persist one finished task and refresh the in-memory calibration from the committed records. */
  async record(
    entry: Omit<CalibrationRecord, "completedAt"> & { completedAt?: string }
  ): Promise<void> {
    const committed = await this.store.append({
      ...entry,
      completedAt: entry.completedAt ?? new Date().toISOString(),
    });
    this.loaded = Promise.resolve(toCalibrator(committed));
  }
}

/**
 * A source that resolves its ledger on first use, so building a planner never needs the
 * repository; a resolution that throws becomes an uncalibrated source naming the reason.
 */
export function lazyCalibration(resolve: () => CalibrationSource): CalibrationSource {
  let source: CalibrationSource | undefined;
  const get = (): CalibrationSource => {
    if (!source) {
      try {
        source = resolve();
      } catch (error) {
        source = unavailableCalibration(error);
      }
    }
    return source;
  };
  return {
    calibrator: () => get().calibrator(),
    report: () => get().report(),
  };
}

/** A source for a caller that cannot reach the repository: uncalibrated, with the reason as the caveat. */
export function unavailableCalibration(error: unknown): CalibrationSource {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    calibrator: () => Promise.reject(error instanceof Error ? error : new Error(reason)),
    report: async () => ({
      calibrated: false,
      factor: 1,
      samples: 0,
      caveat: `Uncalibrated: the calibration history is not reachable (${reason}).`,
    }),
  };
}
