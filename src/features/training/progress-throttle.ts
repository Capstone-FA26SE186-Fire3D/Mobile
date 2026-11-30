import type { PackageProgress } from './package-cache.native';

type Shown = Pick<PackageProgress, 'phase' | 'bytesDone' | 'totalBytes' | 'fileIndex'>;

const wholePercent = (progress: Shown) =>
  progress.totalBytes > 0
    ? Math.min(100, Math.round((progress.bytesDone / progress.totalBytes) * 100))
    : 0;

/**
 * The native downloader reports progress many times a second and each report re-rendered the whole prepare screen.
 * Returns a gate that says which reports are worth drawing: the first one, a new step (phase), a new file, a new
 * whole percent, or anything once `minIntervalMs` has passed since the last drawn report (keeps the byte count moving
 * on a large file).
 */
export function createProgressGate(
  minIntervalMs = 200,
  now: () => number = Date.now,
): (progress: Shown) => boolean {
  let last: { phase: Shown['phase']; fileIndex: number; percent: number; at: number } | null = null;
  return (progress) => {
    const percent = wholePercent(progress);
    const at = now();
    if (
      last &&
      last.phase === progress.phase &&
      last.fileIndex === progress.fileIndex &&
      last.percent === percent &&
      at - last.at < minIntervalMs &&
      at >= last.at
    )
      return false;
    last = { phase: progress.phase, fileIndex: progress.fileIndex, percent, at };
    return true;
  };
}
