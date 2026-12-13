import { posix } from 'node:path';

import { describe, expect, it } from 'vitest';

import { defineMigration } from '../migration/migration.js';
import { createRegistry } from '../registry/createRegistry.js';
import { defineSchema } from '../schema/schema.js';
import { fromValidateFn } from '../validation/validatorAdapter.js';

import {
  parseUpgradeArgs,
  pickRegistry,
  runUpgrade,
  UpgradeExitCode,
  type UpgradeDeps,
} from './upgrade.js';

// ---------------------------------------------------------------------------
// Test fixtures: tiny registry exposed exactly as a CLI user would publish it.
// ---------------------------------------------------------------------------

interface DocV1 {
  readonly version: 1;
  readonly title: string;
}
interface DocV2 {
  readonly version: 2;
  readonly title: string;
  readonly tags: readonly string[];
}

const schemaV1 = defineSchema<1, DocV1>({
  version: 1,
  validator: fromValidateFn<DocV1>((x) => ({ ok: true, data: x as DocV1, warnings: [] })),
});

const schemaV2 = defineSchema<2, DocV2>({
  version: 2,
  validator: fromValidateFn<DocV2>((x) => {
    const obj = x as Partial<DocV2>;
    if (typeof obj.title !== 'string') {
      return {
        ok: false,
        errors: [
          { severity: 'error', code: 'BAD_TITLE', message: 'title required', path: 'title' },
        ],
        warnings: [],
      };
    }
    return { ok: true, data: obj as DocV2, warnings: [] };
  }),
  deprecated: [{ path: 'title', sinceVersion: 2 }],
});

const m1to2 = defineMigration<1, 2, DocV1, DocV2>({
  from: 1,
  to: 2,
  up: (d) => ({ ...d, version: 2, tags: [] }),
});

// Mimics the shape of a freshly-imported ESM module. Return type kept as
// `Record<string, unknown>` so the test isn't coupled to Registry's
// concrete generic parameters (the CLI consumes it via the structural
// RegistryLike predicate).
const buildRegistry = (): Record<string, unknown> => ({
  default: createRegistry({
    schemas: [schemaV1, schemaV2],
    migrations: [m1to2],
    latest: schemaV2,
  }),
});

// ---------------------------------------------------------------------------
// Deps factory
// ---------------------------------------------------------------------------

interface CollectedIO {
  readonly stdout: string[];
  readonly stderr: string[];
  readonly files: Map<string, string>;
}

const makeDeps = (
  files: Record<string, string>,
  modules: Record<string, unknown> = {},
  stdin = '',
  resolvePath: (path: string) => string = (path) => path,
): { deps: UpgradeDeps; io: CollectedIO } => {
  const io: CollectedIO = {
    stdout: [],
    stderr: [],
    files: new Map(),
  };
  const deps: UpgradeDeps = {
    readFile: (path) => {
      const content = files[path];
      if (content === undefined) {
        const err = new Error(`ENOENT: no such file '${path}'`) as Error & { code?: string };
        err.code = 'ENOENT';
        return Promise.reject(err);
      }
      return Promise.resolve(content);
    },
    writeFile: (path, data) => {
      io.files.set(path, data);
      return Promise.resolve();
    },
    readStdin: () => Promise.resolve(stdin),
    stdout: (text) => io.stdout.push(text),
    stderr: (text) => io.stderr.push(text),
    importModule: (specifier) => {
      const mod = modules[specifier];
      if (mod === undefined) {
        return Promise.reject(new Error(`Cannot find module '${specifier}'`));
      }
      return Promise.resolve(mod);
    },
    // Defaults to treating every path as already absolute; tests that care
    // about real resolution pass their own resolver.
    resolvePath,
  };
  return { deps, io };
};

// Rejects with an arbitrary (non-Error) value, as user code is free to throw.
const rejectWith = (value: unknown): Promise<never> =>
  new Promise((_resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    reject(value);
  });

// ---------------------------------------------------------------------------

describe('parseUpgradeArgs', () => {
  it('returns help shape when --help is passed', () => {
    expect(parseUpgradeArgs(['--help']).help).toBe(true);
    expect(parseUpgradeArgs(['-h']).help).toBe(true);
  });

  it('requires --registry', () => {
    expect(() => parseUpgradeArgs(['doc.json'])).toThrow(/--registry/);
  });

  it('requires a positional <input>', () => {
    expect(() => parseUpgradeArgs(['--registry', 'r.js'])).toThrow(/<input>/);
  });

  it('rejects extra positionals', () => {
    expect(() => parseUpgradeArgs(['--registry', 'r.js', 'a.json', 'b.json'])).toThrow(
      /Too many positional/,
    );
  });

  it('rejects unknown flags (strict mode)', () => {
    expect(() => parseUpgradeArgs(['--registry', 'r.js', '--bogus', 'doc.json'])).toThrow(
      /Unknown option '--bogus'/,
    );
  });

  it('parses every supported option', () => {
    const opts = parseUpgradeArgs([
      '--registry',
      'r.js',
      '--out',
      'o.json',
      '--pretty',
      '--quiet',
      '--allow-failed',
      'doc.json',
    ]);
    expect(opts).toEqual({
      registryPath: 'r.js',
      input: 'doc.json',
      out: 'o.json',
      pretty: true,
      quiet: true,
      allowFailed: true,
      help: false,
    });
  });
});

describe('pickRegistry', () => {
  it('prefers the default export', () => {
    const mod = buildRegistry();
    expect(pickRegistry(mod)).toBe(mod['default']);
  });

  it('falls back to the `registry` named export', () => {
    const reg = buildRegistry()['default'];
    expect(pickRegistry({ registry: reg })).toBe(reg);
  });

  it('prefers `default` over `registry` when both are registries', () => {
    const first = buildRegistry()['default'];
    const second = buildRegistry()['default'];
    expect(pickRegistry({ default: first, registry: second })).toBe(first);
    expect(pickRegistry({ registry: second, default: first })).toBe(first);
  });

  it('unwraps a tsc-compiled CommonJS default export (`default.default`)', () => {
    const reg = buildRegistry()['default'];
    expect(pickRegistry({ default: { __esModule: true, default: reg } })).toBe(reg);
  });

  it('unwraps a CommonJS `exports.registry` (`default.registry`)', () => {
    const reg = buildRegistry()['default'];
    expect(pickRegistry({ default: { __esModule: true, registry: reg } })).toBe(reg);
  });

  it('keeps the order default, registry, default.default, default.registry', () => {
    const [a, b, c, d] = [1, 2, 3, 4].map(() => buildRegistry()['default']);
    expect(pickRegistry({ default: { default: c, registry: d }, registry: b })).toBe(b);
    expect(pickRegistry({ default: { default: c, registry: d } })).toBe(c);
    expect(pickRegistry({ default: { registry: d } })).toBe(d);
    expect(pickRegistry({ default: a, registry: b })).toBe(a);
  });

  it('returns null when no recognisable export is present', () => {
    expect(pickRegistry({})).toBeNull();
    expect(pickRegistry(null)).toBeNull();
    expect(pickRegistry({ default: { wrong: true } })).toBeNull();
    expect(pickRegistry({ default: { default: { wrong: true } } })).toBeNull();
  });
});

describe('runUpgrade – happy path', () => {
  it('migrates a v1 file and writes JSON to stdout', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'hello' }) },
      { 'registry.js': buildRegistry() },
    );

    const code = await runUpgrade(['--registry', 'registry.js', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);

    const printed = io.stdout.join('');
    const data = JSON.parse(printed) as { version: number; tags: unknown[] };
    expect(data.version).toBe(2);
    expect(data.tags).toEqual([]);

    // Deprecation warning emitted on stderr.
    const stderr = io.stderr.join('');
    expect(stderr).toContain('warn [DEPRECATED_FIELD]');
    expect(stderr).toContain('detected=1 target=2 steps=1');
  });

  it('writes to --out when provided and pretty-prints when --pretty is set', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--out', 'out.json', '--pretty', 'doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toBe('');
    const written = io.files.get('out.json');
    expect(written).toBeDefined();
    expect(written?.includes('\n  ')).toBe(true);
  });

  it('writes compact JSON plus exactly one trailing newline by default', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(['--registry', 'registry.js', '--quiet', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toBe('{"version":2,"title":"x","tags":[]}\n');
    expect(io.stderr.join('')).toBe('');
  });

  it('pretty-prints with exactly 2 spaces and a trailing newline on --pretty', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--quiet', '--pretty', 'doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toBe('{\n  "version": 2,\n  "title": "x",\n  "tags": []\n}\n');
  });

  it('writes the exact serialised document (with trailing newline) to --out', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': buildRegistry() },
    );
    await runUpgrade(
      ['--registry', 'registry.js', '--quiet', '--out', 'out.json', '--pretty', 'doc.json'],
      deps,
    );
    expect(io.stdout.join('')).toBe('');
    expect([...io.files.entries()]).toEqual([
      ['out.json', '{\n  "version": 2,\n  "title": "x",\n  "tags": []\n}\n'],
    ]);
  });

  it('resolves the registry, input and --out paths through resolvePath', async () => {
    const resolveFromCwd = (path: string): string => posix.resolve('/work/dir', path);
    const imported: string[] = [];
    const base = makeDeps(
      { '/work/dir/in/doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { '/work/dir/lib/registry.js': buildRegistry() },
      '',
      resolveFromCwd,
    );
    const deps: UpgradeDeps = {
      ...base.deps,
      importModule: (specifier) => {
        imported.push(specifier);
        return base.deps.importModule(specifier);
      },
    };
    const code = await runUpgrade(
      ['--registry', 'lib/registry.js', '--quiet', '--out', 'res/out.json', 'in/doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(imported).toEqual(['/work/dir/lib/registry.js']);
    expect([...base.io.files.keys()]).toEqual(['/work/dir/res/out.json']);
  });

  it('passes a file:// --registry URL to importModule unchanged', async () => {
    const url = 'file:///abs/lib/registry.js';
    const imported: string[] = [];
    const base = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { [url]: buildRegistry() },
      '',
      (path) => posix.resolve('/work/dir', path),
    );
    const deps: UpgradeDeps = {
      ...base.deps,
      readFile: (path) => base.deps.readFile(path.replace('/work/dir/', '')),
      importModule: (specifier) => {
        imported.push(specifier);
        return base.deps.importModule(specifier);
      },
    };
    const code = await runUpgrade(['--registry', url, '--quiet', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(imported).toEqual([url]);
  });

  it('strips a leading UTF-8 BOM from file input', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': `\uFEFF${JSON.stringify({ version: 1, title: 'x' })}` },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(['--registry', 'registry.js', '--quiet', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toBe('{"version":2,"title":"x","tags":[]}\n');
  });

  it('strips a leading UTF-8 BOM from stdin input', async () => {
    const { deps, io } = makeDeps(
      {},
      { 'registry.js': buildRegistry() },
      `\uFEFF${JSON.stringify({ version: 1, title: 'piped' })}`,
    );
    const code = await runUpgrade(['--registry', 'registry.js', '--quiet', '-'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toBe('{"version":2,"title":"piped","tags":[]}\n');
  });

  it('loads a tsc-compiled CommonJS default export end to end', async () => {
    const reg = buildRegistry()['default'];
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': { default: { __esModule: true, default: reg } } },
    );
    const code = await runUpgrade(['--registry', 'registry.js', '--quiet', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toBe('{"version":2,"title":"x","tags":[]}\n');
  });

  it('reads from stdin when input is "-"', async () => {
    const { deps, io } = makeDeps(
      {},
      { 'registry.js': buildRegistry() },
      JSON.stringify({ version: 1, title: 'piped' }),
    );
    const code = await runUpgrade(['--registry', 'registry.js', '-'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    const printed = JSON.parse(io.stdout.join('')) as { title: string };
    expect(printed.title).toBe('piped');
  });

  it('suppresses warnings on --quiet', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': buildRegistry() },
    );
    await runUpgrade(['--registry', 'registry.js', '--quiet', 'doc.json'], deps);
    expect(io.stderr.join('')).toBe('');
  });
});

describe('runUpgrade – failure modes', () => {
  it('returns Misuse and prints help on bad arguments', async () => {
    const { deps, io } = makeDeps({}, {});
    const code = await runUpgrade(['no-registry'], deps);
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toMatch(/--registry/);
  });

  it('returns Ok and prints usage on --help', async () => {
    const { deps, io } = makeDeps({}, {});
    const code = await runUpgrade(['--help'], deps);
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout.join('')).toMatch(/Usage: versioned-json upgrade/);
  });

  it('returns Misuse when the registry module cannot be imported', async () => {
    const { deps, io } = makeDeps({ 'doc.json': '{}' }, {});
    const code = await runUpgrade(['--registry', 'missing.js', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toMatch(/Failed to load registry/);
  });

  it('returns Misuse when the module exports no recognisable Registry', async () => {
    const { deps, io } = makeDeps({ 'doc.json': '{}' }, { 'registry.js': { unrelated: 1 } });
    const code = await runUpgrade(['--registry', 'registry.js', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toMatch(/does not export a Registry/);
  });

  it('returns Misuse when the input file is missing', async () => {
    const { deps, io } = makeDeps({}, { 'registry.js': buildRegistry() });
    const code = await runUpgrade(['--registry', 'registry.js', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toMatch(/Failed to read input/);
  });

  it('returns Misuse when the input is not valid JSON', async () => {
    const { deps, io } = makeDeps({ 'doc.json': 'not-json' }, { 'registry.js': buildRegistry() });
    const code = await runUpgrade(['--registry', 'registry.js', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toMatch(/not valid JSON/);
  });

  it('returns Misuse when --out cannot be written', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'registry.js': buildRegistry() },
    );
    // Override writeFile to reject.
    const failing: UpgradeDeps = {
      ...deps,
      writeFile: () => Promise.reject(new Error('EACCES: read-only filesystem')),
    };
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--out', '/ro/out.json', 'doc.json'],
      failing,
    );
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toMatch(/Failed to write output/);
  });

  it('returns DocumentFailed and prints errors when validation fails', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 2 /* missing title */ }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(['--registry', 'registry.js', 'doc.json'], deps);
    expect(code).toBe(UpgradeExitCode.DocumentFailed);
    const stderr = io.stderr.join('');
    expect(stderr).toMatch(/error \[BAD_TITLE\]/);
    expect(stderr).toMatch(/detected=2 target=2/);
  });

  it('--allow-failed: failed document exits 0 with empty stdout, no --out write, issues on stderr', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 2 }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--allow-failed', '--out', 'out.json', 'doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout).toEqual([]);
    expect(io.files.size).toBe(0);
    expect(io.stderr.join('')).toContain('error [BAD_TITLE] title: title required\n');
  });

  it('--allow-failed without --out also writes nothing to stdout', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 2 }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--allow-failed', '--pretty', 'doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(io.stdout).toEqual([]);
    expect(io.files.size).toBe(0);
  });

  it('a failed document never touches --out (default exit code 1)', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 2 }) },
      { 'registry.js': buildRegistry() },
    );
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--out', 'out.json', 'doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.DocumentFailed);
    expect(io.stdout).toEqual([]);
    expect(io.files.size).toBe(0);
  });

  it('documents the exact --allow-failed semantics in --help', async () => {
    const { deps, io } = makeDeps({}, {});
    await runUpgrade(['--help'], deps);
    const help = io.stdout.join('');
    expect(help).toContain('--allow-failed');
    expect(help.replace(/\s+/g, ' ')).toContain(
      '--allow-failed Exit 0 even when the document fails validation or migration. ' +
        'Nothing is written to stdout or --out; the issues are still reported on stderr.',
    );
    expect(help).toContain('--registry <path>   Required. Path or file:// URL');
  });

  it('prints a readable message for non-Error throws (never "undefined")', async () => {
    const importFails = makeDeps({ 'doc.json': '{}' }, {});
    const code1 = await runUpgrade(['--registry', 'r.js', 'doc.json'], {
      ...importFails.deps,
      importModule: () => rejectWith('boom string'),
    });
    expect(code1).toBe(UpgradeExitCode.Misuse);
    expect(importFails.io.stderr.join('')).toBe(
      'Failed to load registry from "r.js": boom string\n',
    );

    const readFails = makeDeps({}, { 'r.js': buildRegistry() });
    const code2 = await runUpgrade(['--registry', 'r.js', 'doc.json'], {
      ...readFails.deps,
      readFile: () => rejectWith(undefined),
    });
    expect(code2).toBe(UpgradeExitCode.Misuse);
    expect(readFails.io.stderr.join('')).toBe('Failed to read input "doc.json": unknown error\n');

    const writeFails = makeDeps(
      { 'doc.json': JSON.stringify({ version: 1, title: 'x' }) },
      { 'r.js': buildRegistry() },
    );
    const code3 = await runUpgrade(
      ['--registry', 'r.js', '--quiet', '--out', 'o.json', 'doc.json'],
      {
        ...writeFails.deps,
        writeFile: () => rejectWith({ code: 'EACCES' }),
      },
    );
    expect(code3).toBe(UpgradeExitCode.Misuse);
    expect(writeFails.io.stderr.join('')).toBe(
      'Failed to write output "o.json": {"code":"EACCES"}\n',
    );
  });

  it('exits 2 with a clear message when registry.process throws an Error', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': '{"version":1}' },
      {
        'registry.js': {
          default: {
            process: () => {
              const err = new Error('hook exploded');
              err.stack = [
                'Error: hook exploded',
                '    at onMigration (file:///app/registry.js:3:9)',
                '    at process (file:///app/registry.js:7:5)',
              ].join('\n');
              throw err;
            },
          },
        },
      },
    );
    const code = await runUpgrade(
      ['--registry', 'registry.js', '--out', 'out.json', 'doc.json'],
      deps,
    );
    expect(code).toBe(UpgradeExitCode.Misuse);
    // The stack frames follow the message so the failing hook can be found.
    expect(io.stderr.join('')).toBe(
      'registry threw while processing "doc.json": hook exploded\n' +
        '    at onMigration (file:///app/registry.js:3:9)\n' +
        '    at process (file:///app/registry.js:7:5)\n',
    );
    expect(io.stdout).toEqual([]);
    expect(io.files.size).toBe(0);
  });

  it('exits 2 when registry.process throws a non-Error value (stdin input)', async () => {
    const { deps, io } = makeDeps(
      {},
      {
        'registry.js': {
          default: {
            process: () => {
              // eslint-disable-next-line @typescript-eslint/only-throw-error
              throw 'plain string';
            },
          },
        },
      },
      '{}',
    );
    const code = await runUpgrade(['--registry', 'registry.js', '-'], deps);
    expect(code).toBe(UpgradeExitCode.Misuse);
    expect(io.stderr.join('')).toBe('registry threw while processing stdin: plain string\n');
    expect(io.stdout).toEqual([]);
  });

  it('suppresses the meta summary on failure when --quiet is set', async () => {
    const { deps, io } = makeDeps(
      { 'doc.json': JSON.stringify({ version: 2 }) },
      { 'registry.js': buildRegistry() },
    );
    await runUpgrade(['--registry', 'registry.js', '--quiet', 'doc.json'], deps);
    const stderr = io.stderr.join('');
    // Errors are still printed (they are the whole reason to run the
    // command), but the trailing `meta  detected=...` line is silenced.
    expect(stderr).toMatch(/error \[BAD_TITLE\]/);
    expect(stderr).not.toMatch(/^meta/m);
  });
});
