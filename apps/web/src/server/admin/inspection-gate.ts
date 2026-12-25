import type { ArtworkInspection } from '@insignia/application';

/**
 * The inspection host admits one decoder and answers 503 to a second caller. So a read-ahead never
 * queues, others wait for it, and once sent it is never cut short: cancelling would leave the host
 * busy.
 */
export function createInspectionGate(inspect: (bytes: Uint8Array) => Promise<ArtworkInspection>) {
  let running = 0;
  let waiting = 0;
  let ahead: Promise<void> | undefined;
  return {
    async inspect(bytes: Uint8Array): Promise<ArtworkInspection> {
      waiting++;
      try {
        while (ahead) await ahead;
      } finally {
        waiting--;
      }
      running++;
      try {
        return await inspect(bytes);
      } finally {
        running--;
      }
    },
    inspectAhead(bytes: Uint8Array): Promise<ArtworkInspection> | null {
      if (running || waiting || ahead) return null;
      const result = inspect(bytes);
      const settled: Promise<void> = result.then(
        () => {
          ahead = undefined;
        },
        () => {
          ahead = undefined;
        },
      );
      ahead = settled;
      return result;
    },
  };
}
