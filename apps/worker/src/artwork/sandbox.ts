import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ArtworkInspectionError } from './errors.js';
import { inspectionRuntimeMounts } from './runtime-mounts.js';

const directory = dirname(fileURLToPath(import.meta.url));
/**
 * Per-job cgroup memory, tuned from valid fixtures at the 40 MP limit (spec §12.2). The worst measured
 * valid input, a 16-bit RGBA interlaced PNG, peaks at about 488 MiB; progressive CMYK JPEG at about 465 MiB.
 */
export const ARTWORK_JOB_MEMORY_MAX_MIB = 768;
/** Linux-only: no unisolated fallback. Each job gets a cgroup and fresh network/mount/PID namespaces. */
export async function runArtworkSandbox(
  entry: 'child.js' | 'isolation-probe.js',
  input: Uint8Array,
  signal?: AbortSignal,
  /** Tests only: a smaller memory budget. It can never raise the production one. */
  limits: { memoryMaxMiB?: number } = {},
): Promise<Buffer> {
  if (signal?.aborted) throw new ArtworkInspectionError('ABORTED', 'Artwork inspection aborted');
  const memoryMaxMiB = limits.memoryMaxMiB ?? ARTWORK_JOB_MEMORY_MAX_MIB;
  if (!Number.isSafeInteger(memoryMaxMiB) || memoryMaxMiB < 64 || memoryMaxMiB > ARTWORK_JOB_MEMORY_MAX_MIB)
    throw new ArtworkInspectionError('UNAVAILABLE', 'Invalid artwork sandbox memory budget');
  const packageRoot = resolve(directory, '../..');
  const unit = `insignia-artwork-${randomUUID()}`;
  let mounts: string[];
  try {
    mounts = inspectionRuntimeMounts();
  } catch {
    throw new ArtworkInspectionError('UNAVAILABLE', 'Artwork runtime dependency unavailable');
  }
  const env = {
    PATH: '/usr/bin:/bin',
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  };
  const args = [
    '--user',
    '--quiet',
    '--wait',
    '--pipe',
    `--unit=${unit}`,
    `--property=MemoryMax=${memoryMaxMiB}M`,
    '--property=MemorySwapMax=0',
    '--property=OOMPolicy=kill',
    '--property=CPUQuota=100%',
    '--property=LimitCPU=8:9',
    '--property=TasksMax=16',
    '--property=RuntimeMaxSec=10s',
    '--property=KillMode=control-group',
    '--property=TimeoutStopSec=1s',
    '--property=NoNewPrivileges=yes',
    '/usr/bin/bwrap',
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--setenv',
    'PATH',
    '/usr/bin',
    '--setenv',
    'VIPS_CONCURRENCY',
    '1',
    '--setenv',
    'UV_THREADPOOL_SIZE',
    '1',
    // librsvg filters (e.g. feGaussianBlur) use a rayon pool sized to host CPUs, which would exceed TasksMax.
    '--setenv',
    'RAYON_NUM_THREADS',
    '1',
    // SVG text uses only the bundled read-only fonts under /runtime/artwork/fonts; the host has none in here.
    '--setenv',
    'FONTCONFIG_FILE',
    '/runtime/artwork/fonts/fonts.conf',
    '--ro-bind',
    '/usr/lib',
    '/usr/lib',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind',
    '/lib64',
    '/lib64',
    '--ro-bind',
    realpathSync(process.execPath),
    '/node',
    ...mounts,
    '--ro-bind',
    resolve(packageRoot, 'package.json'),
    '/runtime/package.json',
    '--ro-bind',
    directory,
    '/runtime/artwork',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--chdir',
    '/tmp',
    '/node',
    '--max-old-space-size=128',
    `/runtime/artwork/${entry}`,
  ];
  return new Promise((resolveResult, reject) => {
    const child = spawn('/usr/bin/systemd-run', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: ArtworkInspectionError | undefined;
    let started = false;
    let diagnostics = '';
    let launcherDeadline: NodeJS.Timeout | undefined;
    const stop = (error: ArtworkInspectionError) => {
      if (failure) return;
      failure = error;
      launcherDeadline = setTimeout(() => child.kill('SIGKILL'), 1000);
      spawn('/usr/bin/systemctl', ['--user', 'stop', `${unit}.service`], {
        stdio: 'ignore',
        env,
      }).on('error', () => {});
    };
    const abort = () => stop(new ArtworkInspectionError('ABORTED', 'Artwork inspection aborted'));
    const timer = setTimeout(
      () => stop(new ArtworkInspectionError(started ? 'REJECTED' : 'UNAVAILABLE', 'Artwork inspection timed out')),
      10_000,
    );
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024)
        stop(new ArtworkInspectionError(started ? 'REJECTED' : 'UNAVAILABLE', 'Artwork output limit'));
      else chunks.push(chunk);
    });
    // Never echo host diagnostics or untrusted input into application logs.
    child.stderr.on('data', (chunk: Buffer) => {
      if (diagnostics.length < 1024) diagnostics += chunk.toString();
      if (diagnostics.includes('INSIGNIA_INSPECTION_STARTED\n')) started = true;
    });
    child.stdin.on('error', () => {});
    child.on('error', () => {
      failure ??= new ArtworkInspectionError('UNAVAILABLE', 'Artwork sandbox unavailable');
    });
    child.on('close', async (code) => {
      clearTimeout(timer);
      clearTimeout(launcherDeadline);
      signal?.removeEventListener('abort', abort);
      if (code === 0 && !failure) {
        resolveResult(Buffer.concat(chunks));
        return;
      }
      try {
        if (!failure && code === 65 && started)
          failure = new ArtworkInspectionError('REJECTED', 'Artwork rejected by inspection policy');
        if (!failure && code === 66 && started)
          failure = new ArtworkInspectionError('REJECTED', 'Artwork exceeds the pixel limit', 'DIMENSIONS_TOO_LARGE');
        if (!failure && started) {
          const { stdout } = await promisify(execFile)(
            '/usr/bin/systemctl',
            [
              '--user',
              'show',
              `${unit}.service`,
              '--property=Result',
              '--property=ExecMainStatus',
              '--property=ManagedOOMKills',
            ],
            { env, timeout: 1000 },
          );
          // Result=oom-kill comes from the unit's memory.events, so it also counts a host-wide or ancestor-slice OOM.
          // Valid images inside the pixel limits fit this budget with margin, so it is almost always this file at
          // this budget (host memory pressure is rare on the inspector host): tell the buyer to make it smaller,
          // not that it is broken. A systemd-oomd kill is counted separately and is host pressure, so it is
          // retryable; an unset counter reads 2^64-1 (20 digits) and is ignored.
          if (/^Result=oom-kill$/m.test(stdout))
            failure = /^ManagedOOMKills=[1-9]\d{0,18}$/m.test(stdout)
              ? new ArtworkInspectionError('UNAVAILABLE', 'Artwork inspection host memory pressure')
              : new ArtworkInspectionError('REJECTED', 'Artwork inspection memory limit', 'TOO_LARGE_TO_PROCESS');
          else if (
            /^Result=timeout$/m.test(stdout) ||
            (/^Result=signal$/m.test(stdout) && /^ExecMainStatus=24$/m.test(stdout)) ||
            (/^Result=exit-code$/m.test(stdout) && /^ExecMainStatus=152$/m.test(stdout))
          ) {
            failure = new ArtworkInspectionError('REJECTED', 'Artwork inspection resource limit');
          }
        }
      } catch {
        /* Unresolved host failures remain infrastructure failures. */
      } finally {
        try {
          await promisify(execFile)('/usr/bin/systemctl', ['--user', 'reset-failed', `${unit}.service`], {
            env,
            timeout: 1000,
          });
        } catch {}
      }
      reject(failure ?? new ArtworkInspectionError('UNAVAILABLE', 'Artwork sandbox unavailable'));
    });
    child.stdin.end(input);
  });
}
