import { describe, expect, it } from 'vitest';

import { zodAdapter, ZOD_ISSUE_PREFIX } from './index.js';

// Shared adapter suite. It lives here, not in a `*.test.ts` file, so the zod
// 3.25-only `zod/v4` dialect can run from `index.zod3v4.test.ts`, which the
// zod 3 floor CI job excludes (a 3.20 install has no `zod3/v4` subpath).

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */

// The code SUFFIX comes from zod itself and differs per major, so each
// dialect pins its own.
export interface Dialect {
  readonly name: string;
  readonly z: any;
  readonly literalCode: string;
  readonly literalMessage: string;
  readonly enumCode: string;
  readonly formatCode: string;
  readonly typeMessage: string;
}

export const defineAdapterSuite = (dialects: readonly Dialect[]): void => {
  describe.each(dialects)('zodAdapter ($name)', (d) => {
    const { z } = d;

    it('returns the parsed data on success', () => {
      const schema = z.object({ name: z.string(), age: z.number().int().nonnegative() });
      const adapter = zodAdapter(schema);

      const result = adapter.validate({ name: 'a', age: 1 });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ name: 'a', age: 1 });
      expect(result.warnings).toEqual([]);
    });

    it('reflects Zod-applied defaults and transforms in the parsed data', () => {
      const schema = z.object({
        name: z.string(),
        tags: z.array(z.string()).default([]),
        len: z.string().transform((s: string) => s.length),
      });
      const adapter = zodAdapter(schema);
      const result = adapter.validate({ name: 'a', len: 'abc' });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data).toEqual({ name: 'a', tags: [], len: 3 });
    });

    it('maps Zod issues to ValidationIssues with exact codes, messages and dot/bracket paths', () => {
      const schema = z.object({
        user: z.object({ name: z.string() }),
        ids: z.array(z.number().int()),
      });
      const adapter = zodAdapter(schema);

      const result = adapter.validate({ user: { name: 12 }, ids: [1, 'two', 3] });
      expect(result.ok).toBe(false);
      if (result.ok) return;

      const byPath = new Map(result.errors.map((e) => [e.path, e]));
      expect(byPath.size).toBe(2);
      const nameIssue = byPath.get('user.name');
      const idsIssue = byPath.get('ids[1]');

      expect(nameIssue).toMatchObject({
        severity: 'error',
        code: 'ZOD_invalid_type',
        message: d.typeMessage,
        path: 'user.name',
      });
      expect(nameIssue?.meta?.['zodIssue']).toMatchObject({ code: 'invalid_type' });

      expect(idsIssue).toMatchObject({
        severity: 'error',
        code: 'ZOD_invalid_type',
        path: 'ids[1]',
      });
      expect(idsIssue?.message).toBe(
        (idsIssue?.meta?.['zodIssue'] as { message: string } | undefined)?.message,
      );
      expect(idsIssue?.message.length).toBeGreaterThan(0);
    });

    it('renders a root array index as [0], never as a bare 0', () => {
      const adapter = zodAdapter(z.array(z.number()));
      const result = adapter.validate(['x']);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.map((e) => e.path)).toEqual(['[0]']);
    });

    it('uses the zod code for the suffix, which differs per major', () => {
      const literal = zodAdapter(z.literal(4)).validate(5);
      const enumeration = zodAdapter(z.enum(['a', 'b'])).validate('c');
      const email = zodAdapter(z.string().email()).validate('nope');
      const codes = [literal, enumeration, email].map((r) => (r.ok ? 'ok' : r.errors[0]?.code));
      expect(codes).toEqual([d.literalCode, d.enumCode, d.formatCode]);
      expect(literal.ok ? '' : literal.errors[0]?.message).toBe(d.literalMessage);
      expect(codes.every((c) => c?.startsWith(ZOD_ISSUE_PREFIX))).toBe(true);
    });

    it('quotes ambiguous keys in issue paths with the shared formatter', () => {
      const adapter = zodAdapter(z.object({ 'a.b': z.string(), '': z.number() }));
      const result = adapter.validate({ 'a.b': 1, '': 'x' });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.map((e) => e.path).sort()).toEqual(['[""]', '["a.b"]']);
    });

    it('preserves the original Zod issue in meta.zodIssue', () => {
      const schema = z.string();
      const adapter = zodAdapter(schema);
      const result = adapter.validate(42);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      const issue = result.errors[0];
      expect(issue?.meta?.['zodIssue']).toMatchObject({
        code: 'invalid_type',
        path: [],
      });
    });
  });
};
