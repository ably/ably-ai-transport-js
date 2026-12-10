import * as Ably from '@ably/pubsub-core';

/**
 * Error codes for the AI Transport SDK.
 *
 * A deprecated member shares its code with the member that replaces it, so
 * code that names it still compiles and matches the same errors.
 */
export enum ErrorCode {
  /**
   * Invalid argument provided.
   */
  InvalidArgument = 40003,

  /**
   * The operation was cancelled (Ably 40033): a caller-supplied `AbortSignal`
   * fired during a history load or a history page wait, a pipe's signal
   * fired, or an agent adapter was aborted. A cancelled pipe has flushed and
   * repaired what it wrote before it rejects with this. The useChat transport
   * ends a reply with this when `useChat` stops it, when `close()` is called,
   * or when a later call reads the channel again after the channel lost
   * continuity. It rejects a call with this when `useChat`'s abort signal
   * fires, or `close()` ends a `sendMessages`, while the call is still
   * waiting. It names the error `AbortError`, so `useChat` reads it as a stop.
   */
  OperationCancelled = 40033,

  /**
   * A write was made to a stream or an agent adapter after it was closed (Ably 40036,
   * `stream_closed`): here, an agent adapter's `write` after its `close`, a
   * pipe's close included. Nothing is published for the event, and a closed
   * adapter does not reopen: create a new one and write the event through it.
   * The code is in Ably's shared range rather than this SDK's, so the Pub/Sub
   * SDK's `MessageStream` can report a write after its `close` with the same
   * code.
   */
  StreamClosed = 40036,

  /**
   * Operation not permitted with the provided capability (Ably 40160). The
   * SDK does not create this error: it is the code of the channel's own
   * error when the channel refuses an agent adapter's write for want of a
   * capability, which the adapter passes on as the channel threw it.
   */
  InsufficientCapability = 40160,

  /**
   * An internal invariant failed (Ably 50000) — the SDK or the Ably service
   * behaved in a way the SDK cannot recover from or explain (e.g. a publish
   * succeeded but returned no serial). Not caused by caller input.
   */
  InternalError = 50000,

  // 104000 - 104999 are reserved for AI Transport SDK errors

  /**
   * A stream's message could not be completed: one of its patches failed, and
   * the update the Pub/Sub message stream sends to repair the message, its
   * whole content, failed too. The partial is left on the channel. The message
   * stream's error is the `cause`. It stops an agent adapter, whose `write`,
   * `flush` and `close` then reject with it; a pipe rejects with `PipeFailed`
   * and this as the `cause`.
   */
  StreamedMessageFinalizeFailed = 104000,

  /**
   * @deprecated Use {@link ErrorCode.WriteFailed}, which has the same code.
   */
  SessionSendFailed = 104005,

  /**
   * A write failed (Ably 104005, `write_failed`): the useChat transport and
   * the AG-UI agent use it when the POST of a turn or a run fails or answers
   * with a status outside 2xx. The error has no `cause`, and for an answer
   * outside 2xx its `statusCode` is that status. An agent adapter reports a
   * write the channel refused with the channel's own error, as thrown.
   */
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values -- replaces the deprecated SessionSendFailed, which keeps the code so code naming it still compiles
  WriteFailed = 104005,

  /**
   * The channel lost continuity (Ably 104006,
   * `session_continuity_not_guaranteed`) while a run was read from a
   * thread's AG-UI channel: once attached for the read, it became FAILED or
   * SUSPENDED, or attached again without resuming, so the run may be missing
   * events. The read ends with this, and the run fails with it. The state
   * change's reason, when it has one, is the `cause`.
   */
  SessionContinuityNotGuaranteed = 104006,

  /**
   * A pipe rejected (Ably 104008, `pipe_failed`): the source stream threw (a
   * provider rate limit, a model error, a network failure), an event was of
   * a type the adapter does not know, a write failed mid-stream, or the
   * repair of a stream's message after a failed patch also failed. The
   * underlying failure is the `cause`.
   */
  PipeFailed = 104008,

  /**
   * @deprecated Use {@link ErrorCode.MessageDecodeFailed}, which has the same code.
   */
  SessionMessageProcessingFailed = 104009,

  /**
   * The codec threw while the decoder decoded a channel message (Ably 104009,
   * `message_decode_failed`). The message is still delivered with no event,
   * and the decoder carries on. The thrown value is the `cause`. The useChat
   * transport ends a reply that is reading a turn with this when a message
   * arrives live during that turn and cannot be decoded, and the AG-UI agent
   * ends the run it reads the same way. A message the useChat transport reads
   * from history that cannot be decoded is only logged, and the reply goes on
   * without it.
   */
  // eslint-disable-next-line @typescript-eslint/no-duplicate-enum-values -- replaces the deprecated SessionMessageProcessingFailed, which keeps the code so code naming it still compiles
  MessageDecodeFailed = 104009,
}

/**
 * Returns true if the {@link Ably.ErrorInfo} code matches the provided ErrorCode value.
 * @param errorInfo The error info to check.
 * @param error The error code to compare against.
 * @returns true if the error code matches, false otherwise.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison -- comparing an ErrorInfo's numeric code against the enum is this helper's whole job
export const errorInfoIs = (errorInfo: Ably.ErrorInfo, error: ErrorCode): boolean => errorInfo.code === error;
