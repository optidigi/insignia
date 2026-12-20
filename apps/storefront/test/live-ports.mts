import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { required } from './support.mts';

/** The live Designer ports, bundled as the storefront build resolves them: plain Node cannot load these sources. */
async function loadLivePorts() {
  const bundle = await build({
    stdin: {
      contents:
        'export { createLiveDesignerPorts } from "./src/designer/live-ports.ts"; export { designerAlias } from "../../frontend/designer/src/live-config.ts";',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const directory = await mkdtemp(join(tmpdir(), 'insignia-live-ports-'));
  try {
    const file = join(directory, 'ports.mjs');
    await writeFile(file, required(bundle.outputFiles[0]).text);
    return (await import(pathToFileURL(file).href)) as typeof import('../src/designer/live-ports.ts') &
      typeof import('../../../frontend/designer/src/live-config.ts');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export const { createLiveDesignerPorts, designerAlias } = await loadLivePorts();
