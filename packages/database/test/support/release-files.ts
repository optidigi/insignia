export async function releaseEndedFiles(purchases: { releaseEndedFiles(limit?: number): Promise<boolean> }) {
  for (let more = true; more; ) more = await purchases.releaseEndedFiles();
}
