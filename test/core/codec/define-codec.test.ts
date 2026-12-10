import * as Ably from '@ably/pubsub-core';
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { isNoRowError } from '../../../src/core/codec/define-codec.js';
import type {
  Codec,
  DecodedRow,
  EncodedMessage,
  EncodedRow,
  EventRow,
  EventRows,
  RowEvent,
} from '../../../src/core/codec/index.js';
import { defineCodec } from '../../../src/core/codec/index.js';
import { ErrorCode } from '../../../src/errors.js';
import { deliveriesOf, encodeAll, historyOf } from '../../helper/legacy-wire.js';

// ---------------------------------------------------------------------------
// Fixture: a union discriminated on `type`, with a template member
// ---------------------------------------------------------------------------

type TestEvent =
  | { type: 'text-start'; id: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'text-end'; id: string }
  | { type: 'note'; text: string; important?: boolean }
  | { type: 'ping' }
  | { type: `data-${string}`; payload: unknown };

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The fixture's rows. A function, so a test can spread them into a codec of
 * its own and replace one row.
 * @returns The event table.
 */
const testEvents = (): EventRows<TestEvent, TestEvent['type']> => ({
  'text-start': {
    encode: (e) => ({ fields: { id: e.id } }),
    decode: ({ fields }) => ({ type: 'text-start', id: asString(fields.id) }),
  },
  'text-delta': {
    encode: (e) => ({ data: e.delta, fields: { id: e.id }, append: e.id }),
    decode: ({ data, fields }) => ({ type: 'text-delta', id: asString(fields.id), delta: asString(data) }),
  },
  'text-end': {
    encode: (e) => ({ fields: { id: e.id }, ends: e.id }),
    decode: ({ fields }) => ({ type: 'text-end', id: asString(fields.id) }),
  },
  note: {
    encode: (e) => ({ data: e.text, fields: { important: e.important } }),
    decode: ({ data, fields }) => ({ type: 'note', text: asString(data), important: fields.important === true }),
  },
  ping: {
    // eslint-disable-next-line unicorn/no-useless-undefined -- a row that does not publish returns undefined
    encode: () => undefined,
    decode: () => ({ type: 'ping' }),
  },
  'data-*': {
    encode: (e) => ({ data: e.payload }),
    // CAST: the builder hands over the concrete `data-…` type it matched; the row trusts it.
    decode: ({ data, type }) => ({ type: type as `data-${string}`, payload: data }),
  },
});

const testCodec = defineCodec({
  id: 'test-codec',
  typeOf: (e: TestEvent) => e.type,
  events: testEvents(),
});

interface InboundOptions {
  action?: Ably.InboundMessage['action'];
  serial?: string;
  data?: unknown;
  /** The builder's fields under `extras.ai`: `type` beside the rest under `fields`. */
  fields?: Record<string, unknown>;
  /** The whole `extras`, verbatim, for a message that is not the codec's or that carries Ably headers. */
  extras?: unknown;
  version?: string;
}

/**
 * The `extras` the builder writes for a set of fields: `type` under `ai`, the
 * rest under `ai.fields` when there are any.
 * @param fields - The fields.
 * @param fields.type - The event type.
 * @returns The extras.
 */
const extrasFor = ({ type, ...fields }: Record<string, unknown>): Record<string, unknown> =>
  Object.keys(fields).length > 0 ? { ai: { type, fields } } : { ai: { type } };

const inbound = (opts: InboundOptions): Ably.InboundMessage =>
  ({
    action: opts.action ?? 'message.create',
    serial: opts.serial ?? 's1',
    data: 'data' in opts ? opts.data : '',
    extras: 'extras' in opts ? opts.extras : extrasFor(opts.fields ?? { type: 'note' }),
    version: opts.version === undefined ? {} : { serial: opts.version },
    // CAST: a minimal InboundMessage stub with the fields decode reads.
  }) as Ably.InboundMessage;

/**
 * A one-row codec over a single-member union, for shape and error tests.
 * @param encode - The single row's encode.
 * @returns The codec.
 */
const singleRow = (encode: () => ReturnType<EventRow<{ type: 'a' }, 'a'>['encode']>): Codec<{ type: 'a' }> =>
  defineCodec({
    id: 'test',
    typeOf: (e: { type: 'a' }) => e.type,
    events: { a: { encode, decode: () => ({ type: 'a' }) } },
  });

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

describe('defineCodec', () => {
  describe('encode', () => {
    it("writes the codec's name, and its id, the type and the fields under extras.ai", () => {
      expect(testCodec.encode({ type: 'text-start', id: 'msg_1' })).toEqual([
        {
          message: {
            name: 'ai',
            data: '',
            extras: { ai: { codec: 'test-codec', type: 'text-start', fields: { id: 'msg_1' } } },
          },
        },
      ]);
    });

    it('writes no fields key and no extras.headers when the row supplies neither', () => {
      expect(singleRow(() => ({})).encode({ type: 'a' })[0]?.message.extras).toEqual({
        ai: { codec: 'test', type: 'a' },
      });
      expect(singleRow(() => ({ fields: {}, headers: {} })).encode({ type: 'a' })[0]?.message.extras).toEqual({
        ai: { codec: 'test', type: 'a' },
      });
    });

    it('writes the fields as given, nested values included, and drops an undefined one', () => {
      // eslint-disable-next-line unicorn/no-null -- null is a JSON value and travels as one
      const nothing = null;
      const codec = singleRow(() => ({
        fields: { n: 1, b: false, z: nothing, s: 'x', gone: undefined, obj: { city: 'London' }, arr: [1, 2] },
      }));
      expect(codec.encode({ type: 'a' })[0]?.message.extras).toEqual({
        ai: {
          codec: 'test',
          type: 'a',
          fields: { n: 1, b: false, z: nothing, s: 'x', obj: { city: 'London' }, arr: [1, 2] },
        },
      });
    });

    it('writes the headers under extras.headers as given, and drops an undefined one', () => {
      // eslint-disable-next-line unicorn/no-null -- null is a value Ably admits under extras.headers
      const nothing = null;
      const codec = singleRow(() => ({
        fields: { id: 'x' },
        headers: { tenant: 'acme', priority: 2, urgent: true, region: nothing, gone: undefined },
      }));
      expect(codec.encode({ type: 'a' })[0]?.message.extras).toEqual({
        ai: { codec: 'test', type: 'a', fields: { id: 'x' } },
        headers: { tenant: 'acme', priority: 2, urgent: true, region: nothing },
      });
    });

    it('writes no extras.headers when every header is undefined', () => {
      const codec = singleRow(() => ({ headers: { gone: undefined } }));
      expect(codec.encode({ type: 'a' })[0]?.message.extras).toEqual({ ai: { codec: 'test', type: 'a' } });
    });

    it('carries a publish key through', () => {
      const codec = singleRow(() => ({ publish: 'k' }));
      expect(codec.encode({ type: 'a' })).toEqual([
        { message: { name: 'ai', data: '', extras: { ai: { codec: 'test', type: 'a' } } }, publish: 'k' },
      ]);
    });

    it('marks a message ephemeral at the top level of extras when the row asks', () => {
      const codec = singleRow(() => ({ ephemeral: true }));
      expect(codec.encode({ type: 'a' })[0]?.message.extras).toEqual({
        ai: { codec: 'test', type: 'a' },
        ephemeral: true,
      });
    });

    it('writes no ephemeral flag when the row does not ask', () => {
      const codec = singleRow(() => ({ ephemeral: false }));
      expect(codec.encode({ type: 'a' })[0]?.message.extras).toEqual({ ai: { codec: 'test', type: 'a' } });
    });

    it('writes a plain publish with its data and fields', () => {
      expect(testCodec.encode({ type: 'note', text: 'hi', important: true })).toEqual([
        {
          message: {
            name: 'ai',
            data: 'hi',
            extras: { ai: { codec: 'test-codec', type: 'note', fields: { important: true } } },
          },
        },
      ]);
    });

    it('carries an append key through', () => {
      expect(testCodec.encode({ type: 'text-delta', id: 'msg_1', delta: 'Hello' })).toEqual([
        {
          message: {
            name: 'ai',
            data: 'Hello',
            extras: { ai: { codec: 'test-codec', type: 'text-delta', fields: { id: 'msg_1' } } },
          },
          append: 'msg_1',
        },
      ]);
    });

    it('carries ends beside a plain publish', () => {
      expect(testCodec.encode({ type: 'text-end', id: 'msg_1' })).toEqual([
        {
          message: {
            name: 'ai',
            data: '',
            extras: { ai: { codec: 'test-codec', type: 'text-end', fields: { id: 'msg_1' } } },
          },
          ends: 'msg_1',
        },
      ]);
    });

    it('carries starts beside a plain publish', () => {
      const starting = defineCodec({
        id: 'test',
        typeOf: (e: { type: 'a' }) => e.type,
        events: { a: { encode: () => ({ starts: 'k' }), decode: () => ({ type: 'a' as const }) } },
      });
      expect(starting.encode({ type: 'a' })).toEqual([
        { message: { name: 'ai', data: '', extras: { ai: { codec: 'test', type: 'a' } } }, starts: 'k' },
      ]);
    });

    it('returns no message when the row publishes nothing', () => {
      expect(testCodec.encode({ type: 'ping' })).toEqual([]);
    });

    it('returns exactly one message for a row that produces one', () => {
      expect(testCodec.encode({ type: 'note', text: 'hi' })).toHaveLength(1);
    });

    it('routes a template type through its wildcard row and stamps the concrete type', () => {
      expect(testCodec.encode({ type: 'data-weather', payload: { temp: 21 } })).toEqual([
        { message: { name: 'ai', data: { temp: 21 }, extras: { ai: { codec: 'test-codec', type: 'data-weather' } } } },
      ]);
    });

    it('sends a type field like any other, beside the type it writes under extras.ai', () => {
      const codec = singleRow(() => ({ fields: { type: 'forged', keep: 1 } }));
      expect(codec.encode({ type: 'a' })[0]?.message.extras).toEqual({
        ai: { codec: 'test', type: 'a', fields: { type: 'forged', keep: 1 } },
      });
    });

    it('names every message ai unless the codec is given a name', () => {
      expect(singleRow(() => ({})).encode({ type: 'a' })[0]?.message.name).toBe('ai');
      const named = defineCodec({
        id: 'named',
        name: 'chat',
        typeOf: (e: { type: 'a' }) => e.type,
        events: { a: { encode: () => ({ append: 'k' }), decode: () => ({ type: 'a' as const }) } },
      });
      // An append carries the name too, since it may be the publish that opens its key.
      expect(named.name).toBe('chat');
      expect(named.encode({ type: 'a' })[0]?.message).toMatchObject({
        name: 'chat',
        extras: { ai: { codec: 'named' } },
      });
    });

    it('throws for an event type with no row, marked so a caller can tell it from a malformed event', () => {
      // CAST: force a type the table does not list past the compile-time check.
      const rogue = { type: 'rogue' } as unknown as TestEvent;
      expect(() => testCodec.encode(rogue)).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to encode event; no row for type 'rogue'",
      });
      let thrown: unknown;
      try {
        testCodec.encode(rogue);
      } catch (error) {
        thrown = error;
      }
      expect(isNoRowError(thrown)).toBe(true);
      expect(isNoRowError(new Ably.ErrorInfo('unable to encode event; bad', ErrorCode.InvalidArgument, 400))).toBe(
        false,
      );
    });

    it('throws when a row sets more than one destination', () => {
      const codec = singleRow(() => ({ publish: 'k', append: 'k' }));
      expect(() => codec.encode({ type: 'a' })).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
    });
  });

  // ---------------------------------------------------------------------------
  // Decode
  // ---------------------------------------------------------------------------

  describe('decode', () => {
    let codec: Codec<TestEvent>;
    beforeEach(() => {
      codec = defineCodec({ id: 'test', typeOf: (e: TestEvent) => e.type, events: testEvents() });
    });

    it('picks the row from the type header, and returns exactly one event for it', () => {
      expect(codec.decode(inbound({ data: 'hi', fields: { type: 'note', important: true } }))).toEqual([
        { type: 'note', text: 'hi', important: true },
      ]);
    });

    it('hands the row the body: the type it matched, the data, the fields, and the headers', () => {
      const bodies: DecodedRow[] = [];
      const recording = defineCodec({
        id: 'test',
        typeOf: (e: TestEvent) => e.type,
        events: {
          ...testEvents(),
          'data-*': {
            encode: (e) => ({ data: e.payload }),
            decode: (body) => {
              bodies.push(body);
              return { type: 'data-weather', payload: body.data };
            },
          },
        },
      });
      recording.decode(inbound({ data: 1, fields: { type: 'data-weather', unit: 'C' } }));
      expect(bodies).toEqual([{ type: 'data-weather', data: 1, fields: { unit: 'C' }, headers: {} }]);
    });

    it('hands the row the fields as the wire carries them, nested values as objects', () => {
      const bodies: DecodedRow[] = [];
      const recording = defineCodec({
        id: 'test',
        typeOf: (e: { type: 'a' }) => e.type,
        events: {
          a: {
            encode: () => ({}),
            decode: (body) => {
              bodies.push(body);
              return { type: 'a' };
            },
          },
        },
      });
      const fields = { n: 1, s: '[1]', obj: { city: 'London' }, arr: [1, 2] };
      recording.decode(inbound({ extras: { ai: { codec: 'test', type: 'a', fields } } }));
      expect(bodies).toEqual([{ type: 'a', data: '', fields, headers: {} }]);
    });

    it('hands the row extras.headers as delivered, the headers of the publishing call included', () => {
      // A row that writes one header of its own; the adapter adds a call's
      // headers alongside it, and the wire cannot tell the two apart.
      const bodies: DecodedRow[] = [];
      const recording = defineCodec({
        id: 'test',
        typeOf: (e: { type: 'a' }) => e.type,
        events: {
          a: {
            encode: () => ({ fields: { id: 'x' }, headers: { tenant: 'acme' } }),
            decode: (body) => {
              bodies.push(body);
              return { type: 'a' };
            },
          },
        },
      });
      const [encoded] = recording.encode({ type: 'a' });
      if (encoded === undefined) throw new Error('fixture');
      // CAST: `extras` is typed `any`; the test adds a caller's header beside the row's.
      const extras = encoded.message.extras as { headers: Record<string, unknown> };
      const [delivery] = deliveriesOf([
        {
          ...encoded,
          message: { ...encoded.message, extras: { ...extras, headers: { requestId: 'r1', ...extras.headers } } },
        },
      ]);
      if (delivery === undefined) throw new Error('fixture');
      recording.decode(delivery);
      expect(bodies).toEqual([
        { type: 'a', data: '', fields: { id: 'x' }, headers: { requestId: 'r1', tenant: 'acme' } },
      ]);
    });

    it('hands decode the type it matched, separate from the fields', () => {
      const bodies: DecodedRow[] = [];
      const recording = defineCodec({
        id: 'test',
        typeOf: (e: TestEvent) => e.type,
        events: {
          ...testEvents(),
          // A row that spreads its whole event, `type` included, as the
          // provider codecs do.
          'data-*': {
            encode: (e) => ({ fields: { ...e } }),
            decode: (body) => {
              bodies.push(body);
              return { type: 'data-weather', payload: body.fields.payload };
            },
          },
        },
      });
      const [delivery] = deliveriesOf(recording.encode({ type: 'data-weather', payload: 21 }));
      if (delivery === undefined) throw new Error('fixture');
      recording.decode(delivery);
      // The body's type is the builder's, from extras.ai; the fields still
      // carry the row's own copy.
      expect(bodies[0]).toEqual({
        type: 'data-weather',
        data: '',
        fields: { type: 'data-weather', payload: 21 },
        headers: {},
      });

      // A type field that disagrees with extras.ai.type reaches the row as
      // is, and the body's type is still the builder's.
      recording.decode(
        inbound({
          serial: 's2',
          extras: { ai: { codec: 'test-codec', type: 'data-weather', fields: { type: 'forged', payload: 1 } } },
        }),
      );
      expect(bodies[1]?.type).toBe('data-weather');
      expect(bodies[1]?.fields).toEqual({ type: 'forged', payload: 1 });

      // No type field on the wire: the body's type is there all the same, and
      // nothing is added to the fields.
      recording.decode(
        inbound({
          serial: 's3',
          extras: { ai: { codec: 'test-codec', type: 'data-weather', fields: { payload: 2 } } },
        }),
      );
      expect(bodies[2]?.type).toBe('data-weather');
      expect(bodies[2]?.fields).toEqual({ payload: 2 });
    });

    it('round-trips a type field unmodified', () => {
      const bodies: DecodedRow[] = [];
      const recording = defineCodec({
        id: 'test',
        typeOf: (e: { type: 'a' }) => e.type,
        events: {
          a: {
            encode: () => ({ fields: { type: 'forged', keep: 1 } }),
            decode: (body) => {
              bodies.push(body);
              return { type: 'a' };
            },
          },
        },
      });
      const encoded = recording.encode({ type: 'a' });
      expect(encoded[0]?.message.extras).toEqual({
        ai: { codec: 'test', type: 'a', fields: { type: 'forged', keep: 1 } },
      });
      const [delivery] = deliveriesOf(encoded);
      if (delivery === undefined) throw new Error('fixture');
      recording.decode(delivery);
      expect(bodies).toEqual([{ type: 'a', data: '', fields: { type: 'forged', keep: 1 }, headers: {} }]);
    });

    it('hands the row empty fields and headers when either is missing or not an object', () => {
      const bodies: DecodedRow[] = [];
      const recording = defineCodec({
        id: 'test',
        typeOf: (e: { type: 'a' }) => e.type,
        events: {
          a: {
            encode: () => ({}),
            decode: (body) => {
              bodies.push(body);
              return { type: 'a' };
            },
          },
        },
      });
      recording.decode(inbound({ extras: { ai: { codec: 'test', type: 'a' } } }));
      recording.decode(
        inbound({ serial: 's2', extras: { ai: { codec: 'test', type: 'a', fields: 'nope' }, headers: 'nope' } }),
      );
      recording.decode(inbound({ serial: 's3', extras: { ai: { codec: 'test', type: 'a', fields: 7 }, headers: 7 } }));
      expect(bodies).toEqual([
        { type: 'a', data: '', fields: {}, headers: {} },
        { type: 'a', data: '', fields: {}, headers: {} },
        { type: 'a', data: '', fields: {}, headers: {} },
      ]);
    });

    it('returns no event for a message with no extras.type', () => {
      expect(codec.decode(inbound({ data: { text: 'foreign' }, extras: { headers: { topic: 'x' } } }))).toEqual([]);
      expect(codec.decode(inbound({ data: 'foreign', extras: undefined }))).toEqual([]);
      expect(codec.decode(inbound({ fields: { type: 42 } }))).toEqual([]);
    });

    it('does not return an event when the row returns undefined', () => {
      const quiet = defineCodec({
        id: 'test',
        typeOf: (e: { type: 'a' }) => e.type,
        // eslint-disable-next-line unicorn/no-useless-undefined -- a row that does not decode to an event returns undefined
        events: { a: { encode: () => ({}), decode: () => undefined } },
      });
      expect(quiet.decode(inbound({ fields: { type: 'a' } }))).toEqual([]);
    });

    it('throws for a recognised type with no row', () => {
      expect(() => codec.decode(inbound({ fields: { type: 'rogue' } }))).toThrowErrorInfo({
        code: ErrorCode.InvalidArgument,
        message: "unable to decode message; no row for type 'rogue'",
      });
    });

    it('does not resolve a wire type through Object.prototype', () => {
      expect(() => codec.decode(inbound({ fields: { type: 'valueOf' } }))).toThrowErrorInfoWithCode(
        ErrorCode.InvalidArgument,
      );
    });

    it('routes a concrete data- type through the wildcard row and hands it the concrete type', () => {
      expect(codec.decode(inbound({ data: { temp: 21 }, fields: { type: 'data-weather' } }))).toEqual([
        { type: 'data-weather', payload: { temp: 21 } },
      ]);
    });

    it('hands the row an append with its fragment', () => {
      const codec = defineCodec({ id: 'test', typeOf: (e: TestEvent) => e.type, events: testEvents() });
      codec.decode(inbound({ serial: 's9', fields: { type: 'text-start', id: 'msg_1' } }));
      expect(
        codec.decode(
          inbound({
            serial: 's9',
            action: 'message.append',
            data: 'Hello',
            fields: { type: 'text-delta', id: 'msg_1' },
            version: 's9:v2',
          }),
        ),
      ).toEqual([{ type: 'text-delta', id: 'msg_1', delta: 'Hello' }]);
    });

    it('hands the row a full-content update whole, since the codec holds no state', () => {
      const update = inbound({
        serial: 's9',
        action: 'message.update',
        data: 'Hello world',
        fields: { type: 'text-delta', id: 'msg_1' },
        version: 's9:v3',
      });
      expect(codec.decode(update)).toEqual([{ type: 'text-delta', id: 'msg_1', delta: 'Hello world' }]);
    });

    it('decodes the same stream message to the same event every time, since the codec holds no state', () => {
      const create = inbound({
        serial: 's9',
        data: 'Hello',
        extras: { ai: { codec: 'test-codec', type: 'text-delta', stream: true, fields: { id: 'msg_1' } } },
      });
      expect(codec.decode(create)).toEqual([{ type: 'text-delta', id: 'msg_1', delta: 'Hello' }]);
      expect(codec.decode(create)).toEqual([{ type: 'text-delta', id: 'msg_1', delta: 'Hello' }]);
    });

    it('decodes a finished stream read back from history as the events the agent produced, with the deltas joined', () => {
      const encoded = encodeAll(codec, [
        { type: 'text-start', id: 'm1' },
        { type: 'text-delta', id: 'm1', delta: 'Hello' },
        { type: 'text-delta', id: 'm1', delta: ' world' },
        { type: 'text-end', id: 'm1' },
      ]);
      expect(historyOf(encoded).flatMap((m) => codec.decode(m))).toEqual([
        { type: 'text-start', id: 'm1' },
        { type: 'text-delta', id: 'm1', delta: 'Hello world' },
        { type: 'text-end', id: 'm1' },
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // Codec shape
  // ---------------------------------------------------------------------------

  describe('codec shape', () => {
    it('exposes encode, decode, the id and the name', () => {
      expect(Object.keys(testCodec).toSorted()).toEqual(['decode', 'encode', 'id', 'name']);
      expect(testCodec.id).toBe('test-codec');
      expect(testCodec.name).toBe('ai');
    });

    it('rejects a wildcard key with no prefix', () => {
      expect(() =>
        defineCodec({
          id: 'test',
          typeOf: (e: { type: string }) => e.type,
          events: { '-*': { encode: () => ({}), decode: () => ({ type: 'x' }) } },
        }),
      ).toThrowErrorInfoWithCode(ErrorCode.InvalidArgument);
    });
  });

  // ---------------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------------

  describe('types', () => {
    it('narrows a row to its member when the union has a type field', () => {
      expectTypeOf<RowEvent<TestEvent, 'text-delta'>>().toEqualTypeOf<{
        type: 'text-delta';
        id: string;
        delta: string;
      }>();
      expectTypeOf<RowEvent<TestEvent, 'data-*'>>().toEqualTypeOf<{ type: `data-${string}`; payload: unknown }>();
    });

    it('hands a union without a type field to the row whole', () => {
      type Kinded = { kind: 'a'; a: number } | { kind: 'b'; b: string };
      expectTypeOf<RowEvent<Kinded, 'a'>>().toEqualTypeOf<Kinded>();
    });

    it('requires a row for every type typeOf returns', () => {
      type Kinded = { kind: 'a'; a: number } | { kind: 'b'; b: string };
      const complete: Codec<Kinded> = defineCodec({
        id: 'test',
        typeOf: (e: Kinded) => e.kind,
        events: {
          a: { encode: (e) => ({ data: e.kind === 'a' ? e.a : 0 }), decode: () => ({ kind: 'a', a: 1 }) },
          b: { encode: () => ({}), decode: () => ({ kind: 'b', b: '' }) },
        },
      });
      expect(complete.encode({ kind: 'a', a: 2 })[0]?.message.data).toBe(2);

      defineCodec({
        id: 'test',
        typeOf: (e: Kinded) => e.kind,
        // @ts-expect-error a row for `b` is missing
        events: { a: { encode: () => ({}), decode: () => ({ kind: 'a', a: 1 }) } },
      });

      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop the ping row
      const { ping, ...withoutPing } = testEvents();
      defineCodec({
        id: 'test',
        typeOf: (e: TestEvent) => e.type,
        // @ts-expect-error a row for `ping` is missing
        events: withoutPing,
      });
    });

    it('types a row by its key', () => {
      expectTypeOf<EventRow<TestEvent, 'note'>['encode']>().parameter(0).toEqualTypeOf<{
        type: 'note';
        text: string;
        important?: boolean;
      }>();
    });

    it('keeps a row one-to-one, or to nothing, while the codec it builds speaks arrays', () => {
      expectTypeOf<EventRow<TestEvent, 'note'>['encode']>().returns.toEqualTypeOf<EncodedRow | undefined>();
      expectTypeOf<EventRow<TestEvent, 'note'>['decode']>().returns.toEqualTypeOf<TestEvent | undefined>();
      expectTypeOf<Codec<TestEvent>['encode']>().returns.toEqualTypeOf<EncodedMessage[]>();
      expectTypeOf<Codec<TestEvent>['decode']>().returns.toEqualTypeOf<TestEvent[]>();
    });
  });
});
