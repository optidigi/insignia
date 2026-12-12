import type { ArtworkInspection } from '@insignia/application';

/**
 * #656 O3: one web instance's way into its private inspection host. That host admits one decoder at a time
 * and answers 503 to a second caller (apps/worker/src/artwork/inspection-transport.ts), so an inspection a
 * publish only reads ahead must never take the decoder from one a request needs:
 * - `inspectAhead` starts only while no other inspection of this instance runs or waits, and answers null
 *   (a miss, never queued) otherwise;
 * - every other inspection (`inspect`) first waits for a read-ahead inspection already running.
 * So, within this web instance, a read-ahead never makes the host refuse another inspection with 503, unless
 * the host is still decoding after the client's 13 s deadline: the gate is then free while the host is busy.
 * A read-ahead inspection, once sent, is never cut short: the host keeps its decoder until the decoder
 * settles, so a cancelled request would leave the host busy after this gate had let the next one through.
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
export type InspectionGate = ReturnType<typeof createInspectionGate>;
