import type { InstallProgress, InstallProgressUnit } from "@botiverse/oar";

const BAR_WIDTH = 20;
const SLIDER_WIDTH = 4;
const ANIMATION_INTERVAL_MS = 120;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatProgressUnits(
  completed: number,
  total: number | undefined,
  unit: InstallProgressUnit | undefined,
): string {
  if (unit === "bytes") {
    return total === undefined ? formatBytes(completed) : `${formatBytes(completed)} / ${formatBytes(total)}`;
  }
  if (unit === "packages") {
    return total === undefined ? `${String(completed)} packages` : `${String(completed)}/${String(total)} packages`;
  }
  if (unit === "percent") {
    return `${String(Math.round(completed))}%`;
  }
  return total === undefined ? String(completed) : `${String(completed)}/${String(total)}`;
}

export function renderDeterminateBar(fraction: number, width = BAR_WIDTH): string {
  const clamped = Math.min(1, Math.max(0, fraction));
  const filled = Math.round(clamped * width);
  const percent = String(Math.round(clamped * 100)).padStart(3, " ");
  return `[${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}] ${percent}%`;
}

export function renderIndeterminateBar(frame: number, width = BAR_WIDTH): string {
  const span = Math.max(1, width - SLIDER_WIDTH);
  const cycle = span * 2;
  const offset = frame % cycle;
  const start = offset <= span ? offset : cycle - offset;
  const right = Math.max(0, width - start - SLIDER_WIDTH);
  return `[${"░".repeat(start)}${"█".repeat(Math.min(SLIDER_WIDTH, width))}${"░".repeat(right)}]     `;
}

export function formatInstallProgressLine(
  progress: InstallProgress,
  frame = 0,
  columns = 100,
): string {
  const hasDeterminate = progress.completed !== undefined && progress.total !== undefined && progress.total > 0;
  const bar = hasDeterminate
    ? renderDeterminateBar((progress.completed ?? 0) / (progress.total ?? 1))
    : renderIndeterminateBar(frame);
  const stageNumber = `[${String(progress.stageIndex + 1)}/${String(Math.max(1, progress.totalStages))}]`;
  const title = progress.step.label ?? progress.step.display;
  const unitText = progress.completed === undefined
    ? undefined
    : formatProgressUnits(progress.completed, progress.total, progress.unit);
  const detailParts: string[] = [];
  if (unitText !== undefined && progress.unit !== "percent") {
    detailParts.push(`(${unitText})`);
  }
  if (progress.message !== undefined && progress.message !== title) {
    detailParts.push(progress.message);
  }
  const suffix = detailParts.length === 0 ? "" : ` · ${detailParts.join(" · ")}`;
  const line = `${bar} ${stageNumber} ${title}${suffix}`;
  const maxWidth = Math.max(40, columns - 1);
  return line.length > maxWidth ? `${line.slice(0, maxWidth - 3)}...` : line;
}

export interface ProgressOutputStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
  write(chunk: string): boolean;
}

/**
 * Render live installation progress to a terminal stream (`process.stderr`):
 * - TTY streams get an in-place `[████░░░░] 62% [1/2] ...` progress bar (with
 *   bouncing indeterminate animation during silent vendor stages), cleared cleanly on `stop()`.
 * - Non-TTY streams get concise stage-start and 25% milestone lines without ANSI cursor codes.
 */
export function createCliInstallProgressSink(stream: ProgressOutputStream): {
  readonly onProgress: (progress: InstallProgress) => void;
  readonly stop: () => void;
} {
  let latest: InstallProgress | null = null;
  let frame = 0;
  let timer: NodeJS.Timeout | null = null;
  let wroteTtyLine = false;
  const reportedBuckets = new Set<string>();

  const drawTty = (): void => {
    if (latest === null) {
      return;
    }
    const line = formatInstallProgressLine(latest, frame, stream.columns ?? 100);
    stream.write(`\r\u001B[2K${line}`);
    wroteTtyLine = true;
  };

  const ensureTimer = (shouldAnimate: boolean): void => {
    if (!shouldAnimate) {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      return;
    }
    if (timer === null) {
      timer = setInterval(() => {
        frame += 1;
        drawTty();
      }, ANIMATION_INTERVAL_MS);
      timer.unref();
    }
  };

  return {
    onProgress: (progress) => {
      latest = progress;
      if (stream.isTTY === true) {
        if (progress.phase === "completed" || progress.phase === "failed") {
          ensureTimer(false);
          drawTty();
          return;
        }
        const determinate = progress.completed !== undefined && progress.total !== undefined && progress.total > 0;
        ensureTimer(!determinate);
        drawTty();
        return;
      }

      const stageTag = `[${String(progress.stageIndex + 1)}/${String(Math.max(1, progress.totalStages))}]`;
      const title = progress.step.label ?? progress.step.display;
      if (progress.phase === "started") {
        stream.write(`${stageTag} ${title}\n`);
        return;
      }
      if (
        progress.phase === "progress"
        && progress.completed !== undefined
        && progress.total !== undefined
        && progress.total > 0
      ) {
        const clampedFraction = Math.min(1, Math.max(0, progress.completed / progress.total));
        const bucket = Math.floor(clampedFraction * 4) * 25;
        const key = `${String(progress.stageIndex)}:${String(bucket)}`;
        if (bucket >= 25 && bucket <= 100 && !reportedBuckets.has(key)) {
          reportedBuckets.add(key);
          const units = formatProgressUnits(progress.completed, progress.total, progress.unit);
          const detail = progress.unit === "percent" ? "" : ` (${units})`;
          stream.write(`${stageTag} ${String(bucket)}%${detail}\n`);
        }
      }
    },
    stop: () => {
      ensureTimer(false);
      if (wroteTtyLine && stream.isTTY === true) {
        stream.write("\r\u001B[2K");
        wroteTtyLine = false;
      }
      latest = null;
    },
  };
}
