/** Hands a module's api.finish() report (frontend → backend `report`) to the
 * worker tool waiting on the same task id. A report that arrives before the
 * worker starts waiting is kept until it is claimed. In-memory: worker tasks
 * do not survive a restart either. */
export interface ExerciseReport {
  status: "finished" | "abandoned";
  result: unknown;
}

export class ReportBroker {
  private reports = new Map<string, ExerciseReport>();
  private waiters = new Map<string, (report: ExerciseReport) => void>();

  deliver(taskId: string, report: ExerciseReport): "delivered" | "queued" | "duplicate" {
    const waiter = this.waiters.get(taskId);
    if (waiter) {
      this.waiters.delete(taskId);
      waiter(report);
      return "delivered";
    }
    if (this.reports.has(taskId)) return "duplicate";
    this.reports.set(taskId, report);
    return "queued";
  }

  wait(taskId: string, signal: AbortSignal): Promise<ExerciseReport> {
    const ready = this.reports.get(taskId);
    if (ready) {
      this.reports.delete(taskId);
      return Promise.resolve(ready);
    }
    if (this.waiters.has(taskId)) return Promise.reject(new Error(`Task ${taskId} is already waiting for a report`));
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error("Wait cancelled"));
      const onAbort = () => {
        this.waiters.delete(taskId);
        reject(signal.reason ?? new Error("Wait cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.set(taskId, (report) => {
        signal.removeEventListener("abort", onAbort);
        resolve(report);
      });
    });
  }

  isWaiting(taskId: string): boolean { return this.waiters.has(taskId); }
}

export function validateReport(value: unknown): ExerciseReport {
  const v = value as Partial<ExerciseReport> | null;
  if (!v || typeof v !== "object" || (v.status !== "finished" && v.status !== "abandoned")) throw new Error("report must be {status: 'finished'|'abandoned', result}");
  // Result must be JSON: round-trip to detach and reject cycles/functions early.
  return { status: v.status, result: v.result === undefined ? null : JSON.parse(JSON.stringify(v.result)) };
}
