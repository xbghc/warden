import { readFileSync } from 'node:fs';
import os from 'node:os';

/** Clock steps around startup stay well inside this margin; live owners refresh far more often. */
const BOOT_MARGIN_MS = 60_000;
/** Tolerance when comparing a recorded timestamp against a live PID's kernel start time. */
const START_SKEW_MS = 5_000;
const LINUX_CLK_TCK = 100;

function parseTimestampMs(writtenAt: number | string | undefined): number | undefined {
  const time = typeof writtenAt === 'string' ? Date.parse(writtenAt) : writtenAt;
  return typeof time === 'number' && Number.isFinite(time) ? time : undefined;
}

/**
 * On Linux, `/proc/<pid>/stat` exposes both zombie state (`Z`) and the kernel `starttime` tick
 * count in the same `CLOCK_BOOTTIME` domain as `/proc/uptime`, catching same-boot PID recycling.
 */
function linuxProcExitedOrRecycled(pid: number, writtenAtMs: number | undefined): boolean | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = statRaw.lastIndexOf(')');
    if (closeParen < 0) return undefined;
    const fields = statRaw
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return true;
    if (writtenAtMs !== undefined) {
      const startTicks = Number(fields[19]);
      const uptimeSec = Number(readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/)[0]);
      if (Number.isFinite(startTicks) && Number.isFinite(uptimeSec)) {
        const ageMs = Math.max(0, (uptimeSec - startTicks / LINUX_CLK_TCK) * 1000);
        const procStartedAtMs = Date.now() - ageMs;
        if (procStartedAtMs > writtenAtMs + START_SKEW_MS) return true;
      }
    }
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') {
      return true;
    }
    return undefined;
  }
}

/**
 * A process ID proves little after a restart: the number is handed out again, and a signal to
 * someone else's process reports "exists". A record last written before this host booted cannot
 * belong to anything still running, whatever now holds its PID.
 */
export function writtenBeforeBoot(writtenAt: number | string | undefined): boolean {
  const time = parseTimestampMs(writtenAt);
  return time !== undefined && time < Date.now() - os.uptime() * 1000 - BOOT_MARGIN_MS;
}

/** True only when the process is known to be gone; uncertain status stays occupied. */
export function processExited(pid: number, writtenAt?: number | string): boolean {
  const writtenAtMs = parseTimestampMs(writtenAt);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return writtenBeforeBoot(writtenAtMs);
  }
  const procCheck = linuxProcExitedOrRecycled(pid, writtenAtMs);
  if (procCheck !== undefined) return procCheck;
  if (writtenBeforeBoot(writtenAtMs)) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
