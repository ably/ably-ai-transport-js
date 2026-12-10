import { resolve } from 'path';
import { defineConfig } from 'vite';
import dts from 'vite-plugin-dts';

export default defineConfig({
  root: resolve(__dirname, '.'),
  plugins: [
    dts({
      entryRoot: resolve(__dirname, '.'),
      insertTypesEntry: true,
      exclude: ['client/cdn.ts', 'client/vite.cdn.config.ts'],
    }),
  ],
  build: {
    outDir: '../../dist/vercel',
    lib: {
      entry: resolve(__dirname, 'index.ts'),
      name: 'AblyAiTransportVercel',
      fileName: 'ably-ai-transport-vercel',
      formats: ['es', 'umd'],
    },
    rollupOptions: {
      external: ['@ably/pubsub-core', 'ai'],
      output: {
        globals: {
          '@ably/pubsub-core': 'AblyPubSub',
          ai: 'AI',
        },
      },
    },
    sourcemap: true,
  },
});
