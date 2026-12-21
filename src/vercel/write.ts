import type { MessageWriter } from '../core/format.js';
import type { VercelEvent } from './events.js';

const isDataChunk = (chunk: { type: string }): chunk is { type: `data-${string}`; transient?: boolean } =>
  chunk.type.startsWith('data-');

/**
 * Write one chunk on a writer's message streams, as `vercelAdapter`
 * writes it. The call that writes the chunk is made before this returns, so
 * chunks are written in the order of the calls.
 * @param out - The writes the chunk is made on: a writer's or a pipe's message streams, or one `send`.
 * @param chunk - The chunk.
 * @returns The write, which resolves with the serial of the message the chunk landed on and rejects as the message streams' `publish` and `append` do. `undefined`, with nothing written, for a chunk of a type the adapter does not know.
 */
export const writeChunk = (out: MessageWriter, chunk: VercelEvent): Promise<string> | undefined => {
  switch (chunk.type) {
    case 'text-start':
    case 'reasoning-start': {
      return out.publish(chunk, { starts: chunk.id });
    }
    case 'text-delta':
    case 'reasoning-delta': {
      return out.patch(chunk.id, chunk, [{ op: 'append', path: '/delta', data: chunk.delta }]);
    }
    case 'text-end':
    case 'reasoning-end': {
      return out.publish(chunk, { ends: chunk.id });
    }

    case 'tool-input-start': {
      return out.publish(chunk, { starts: chunk.toolCallId });
    }
    case 'tool-input-delta': {
      return out.patch(chunk.toolCallId, chunk, [
        { op: 'append', path: '/inputTextDelta', data: chunk.inputTextDelta },
      ]);
    }
    case 'tool-input-available':
    case 'tool-input-error': {
      return out.publish(chunk, { ends: chunk.toolCallId });
    }

    case 'user-message':
    case 'start':
    case 'start-step':
    case 'finish-step':
    case 'reset-step':
    case 'steering-message':
    case 'finish':
    case 'abort':
    case 'error':
    case 'message-metadata':
    case 'tool-output-available':
    case 'tool-output-error':
    case 'tool-output-denied':
    case 'tool-approval-request':
    case 'tool-approval-response':
    case 'file':
    case 'reasoning-file':
    case 'source-url':
    case 'source-document':
    case 'custom': {
      return out.publish(chunk);
    }

    default: {
      if (isDataChunk(chunk)) return out.publish(chunk, { ephemeral: chunk.transient === true });
      chunk satisfies never;
      return undefined;
    }
  }
};
