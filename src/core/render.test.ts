import { describe, expect, it } from 'vitest';

import { renderValue, toJsonSafe, truncate } from './render.js';

describe('renderValue', () => {
  it('renders JSON-safe values exactly as JSON.stringify does', () => {
    expect(renderValue(1.5)).toBe('1.5');
    expect(renderValue('a"b')).toBe('"a\\"b"');
    expect(renderValue({ a: [1, null] })).toBe('{"a":[1,null]}');
    expect(renderValue(null)).toBe('null');
    expect(renderValue(true)).toBe('true');
  });

  it('renders values JSON.stringify rejects or drops, without throwing', () => {
    expect(renderValue(10n)).toBe('10n');
    expect(renderValue(undefined)).toBe('undefined');
    expect(renderValue(NaN)).toBe('NaN');
    expect(renderValue(Infinity)).toBe('Infinity');
    expect(renderValue(Symbol('s'))).toBe('Symbol(s)');
    expect(
      renderValue(function named() {
        return 1;
      }),
    ).toBe('[function named]');
    expect(renderValue(() => 1)).toBe('[function]');
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(renderValue(circular)).toBe('[object Object]');
    expect(renderValue({ nested: 1n })).toBe('[object Object]');
    expect(renderValue(Object.create(null))).toBe('{}');
    const hostile = {
      toJSON: () => {
        throw new Error('no');
      },
    };
    expect(renderValue(hostile)).toBe('[object Object]');
    const unprintable = Object.create(null, {
      toJSON: {
        value: () => {
          throw new Error('no');
        },
      },
    }) as object;
    expect(renderValue(unprintable)).toBe('[object Object]');
  });

  it('caps the rendering and marks the truncation', () => {
    const long = 'x'.repeat(1000);
    const rendered = renderValue(long, 20);
    expect(rendered).toBe(`${JSON.stringify(long).slice(0, 20)}…`);
    expect(renderValue('short', 20)).toBe('"short"');
  });

  it('does not split a surrogate pair when truncating', () => {
    const rendered = renderValue('😀😀😀', 3); // '"' + high + low ...
    expect(rendered.endsWith('…')).toBe(true);
    expect(/[\uD800-\uDBFF]…$/.test(rendered)).toBe(false);
  });

  it('defaults to a 200-character cap', () => {
    expect(renderValue('y'.repeat(500)).length).toBe(201);
  });
});

describe('truncate', () => {
  it('leaves short text alone and marks truncation otherwise', () => {
    expect(truncate('abc', 5)).toBe('abc');
    expect(truncate('abcdef', 3)).toBe('abc…');
    expect(truncate('z'.repeat(300))).toBe(`${'z'.repeat(200)}…`);
  });
});

describe('toJsonSafe', () => {
  it('returns JSON-safe values unchanged', () => {
    const value = { a: [1, 'b', null] };
    expect(toJsonSafe(value)).toBe(value);
    expect(toJsonSafe('s')).toBe('s');
    expect(toJsonSafe(3)).toBe(3);
    expect(toJsonSafe(false)).toBe(false);
    expect(toJsonSafe(null)).toBe(null);
  });

  it('falls back to the String() form for everything else', () => {
    expect(toJsonSafe(10n)).toBe('10');
    expect(toJsonSafe(NaN)).toBe('NaN');
    expect(toJsonSafe(undefined)).toBe('undefined');
    expect(toJsonSafe(Symbol('s'))).toBe('Symbol(s)');
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(toJsonSafe(circular)).toBe('[object Object]');
  });

  it('always produces something JSON.stringify accepts', () => {
    for (const v of [1n, NaN, undefined, Symbol('x'), () => 1, { a: 1n }]) {
      expect(typeof JSON.stringify({ v: toJsonSafe(v) })).toBe('string');
    }
  });
});
