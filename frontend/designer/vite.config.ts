import { defineConfig } from 'vite';

// Oxc applies tsconfig JSX settings only to included files, not the fixtures under scripts/, so the Preact runtime
// is stated here.
const jsx = { runtime: 'automatic', importSource: 'preact' } as const;
export default defineConfig({
  oxc: { jsx },
  optimizeDeps: { rolldownOptions: { transform: { jsx } } },
});
