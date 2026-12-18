import { resolve } from 'path';
import { defineConfig } from 'vite';
import dts from 'vite-plugin-dts';

export default defineConfig({
  root: resolve(__dirname, '.'),
  plugins: [
    dts({
      entryRoot: resolve(__dirname, '.'),
      insertTypesEntry: true,
    }),
  ],
  build: {
    outDir: '../../../dist/ag-ui/tanstack',
    lib: {
      entry: resolve(__dirname, 'index.ts'),
      name: 'AblyAiTransportTanStack',
      fileName: 'ably-ai-transport-tanstack',
      formats: ['es', 'umd'],
    },
    rollupOptions: {
      external: ['@ably/pubsub-core', '@ag-ui/core', '@tanstack/ai-client'],
      output: {
        globals: {
          '@ably/pubsub-core': 'AblyPubSub',
          '@ag-ui/core': 'AGUI',
          '@tanstack/ai-client': 'TanStackAIClient',
        },
      },
    },
    sourcemap: true,
  },
});
