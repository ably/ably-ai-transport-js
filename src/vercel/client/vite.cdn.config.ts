import { resolve } from 'path';
import { defineConfig } from 'vite';

const pubsubCore = resolve(__dirname, '../../cdn/pubsub-core.ts');

// Builds the bundle published to the CDN for the Vercel AI SDK's client adapter: a UMD bundle
// of `cdn.ts`. `@ably/pubsub-core` resolves to a module that reads `ErrorInfo`
// off the Pub/Sub CDN bundle's global, so a page loads that bundle first.
// The adapter imports nothing else at runtime.
export default defineConfig({
  root: resolve(__dirname, '.'),
  plugins: [
    {
      name: 'cdn-pubsub-core',
      enforce: 'pre',
      resolveId: (source) => (source === '@ably/pubsub-core' ? pubsubCore : undefined),
    },
  ],
  build: {
    outDir: '../../../dist/cdn',
    // Every CDN bundle is built into the one directory, which `build:cdn` empties first.
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, 'cdn.ts'),
      name: 'AblyAiTransportVercel',
      fileName: 'ably-ai-transport-vercel',
      formats: ['umd'],
    },
    sourcemap: true,
  },
});
