/** What the worker does over its passes: looks at every file of uninstalled installations until none is left. */
export async function releaseEndedFiles(purchases: { releaseEndedFiles(limit?: number): Promise<boolean> }) {
  for (let more = true; more; ) more = await purchases.releaseEndedFiles();
}
