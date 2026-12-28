/** Synthetic PIDs strictly above both `process.pid` and `process.ppid`, avoiding OS PID collisions in mocked process tables. */
export const SYNTHETIC_PID_BASE = Math.max(process.pid, process.ppid) + 1000;

export function syntheticPid(offset: number): number {
  return SYNTHETIC_PID_BASE + offset;
}
