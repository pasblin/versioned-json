import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeDeps, ignoreEpipe, writeFileAtomic } from './io.js';
import { runUpgrade, UpgradeExitCode } from './upgrade.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vj-cli-io-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const registrySource = `
export default {
  process: (input) => ({
    ok: true,
    data: { ...input, upgraded: true },
    warnings: [],
    meta: {},
  }),
};
`;

describe('writeFileAtomic', () => {
  it('creates a new file with the exact content and leaves no temp file behind', async () => {
    const target = join(dir, 'out.json');
    await writeFileAtomic(target, '{"a":1}\n');
    expect(await readFile(target, 'utf-8')).toBe('{"a":1}\n');
    expect(await readdir(dir)).toEqual(['out.json']);
  });

  it('replaces an existing file without leaving a temp file', async () => {
    const target = join(dir, 'out.json');
    await writeFile(target, 'old');
    await writeFileAtomic(target, 'new');
    expect(await readFile(target, 'utf-8')).toBe('new');
    expect(await readdir(dir)).toEqual(['out.json']);
  });

  // Windows only maps chmod to the read-only bit and reports 0o666 for any
  // writable file, so POSIX permission bits cannot be asserted there.
  it.skipIf(process.platform === 'win32')(
    'keeps the permission bits of the file it replaces',
    async () => {
      const target = join(dir, 'out.json');
      await writeFile(target, 'old');
      await chmod(target, 0o600);
      await writeFileAtomic(target, 'new');
      expect((await stat(target)).mode & 0o777).toBe(0o600);
    },
  );

  it('rejects and cleans the temp file when the final rename fails', async () => {
    const target = join(dir, 'out.json');
    // A non-empty directory cannot be replaced by a file: rename fails.
    await mkdir(target);
    await writeFile(join(target, 'keep.txt'), 'keep');
    await expect(writeFileAtomic(target, 'new')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['out.json']);
    expect(await readFile(join(target, 'keep.txt'), 'utf-8')).toBe('keep');
  });

  it('rejects when the target directory does not exist', async () => {
    await expect(writeFileAtomic(join(dir, 'missing', 'out.json'), 'x')).rejects.toThrow(/ENOENT/);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('ignoreEpipe', () => {
  it('swallows EPIPE errors emitted by the stream', () => {
    const stream = new EventEmitter();
    ignoreEpipe(stream);
    const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => stream.emit('error', err)).not.toThrow();
  });

  it('rethrows any other stream error', () => {
    const stream = new EventEmitter();
    ignoreEpipe(stream);
    const err = Object.assign(new Error('disk on fire'), { code: 'EIO' });
    expect(() => stream.emit('error', err)).toThrow('disk on fire');
  });
});

describe('createNodeDeps + runUpgrade (real filesystem)', () => {
  const makeIO = (): {
    out: string[];
    err: string[];
    io: Parameters<typeof createNodeDeps>[0];
  } => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: {
        cwd: () => dir,
        stdin: (async function* () {
          await Promise.resolve();
          yield Buffer.from('');
        })(),
        stdout: { write: (t: string) => out.push(t) },
        stderr: { write: (t: string) => err.push(t) },
      },
    };
  };

  it('loads a registry from a file:// URL', async () => {
    await writeFile(join(dir, 'registry.mjs'), registrySource);
    await writeFile(join(dir, 'doc.json'), '{"a":1}');
    const { io, out, err } = makeIO();
    const url = pathToFileURL(join(dir, 'registry.mjs')).href;
    const code = await runUpgrade(['--registry', url, 'doc.json'], createNodeDeps(io));
    expect(err.join('')).toBe('');
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(out.join('')).toBe('{"a":1,"upgraded":true}\n');
  });

  it('resolves a relative registry path against the working directory', async () => {
    await writeFile(join(dir, 'registry.mjs'), registrySource);
    await writeFile(join(dir, 'doc.json'), '{"a":1}');
    const { io, out } = makeIO();
    const code = await runUpgrade(['--registry', 'registry.mjs', 'doc.json'], createNodeDeps(io));
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(out.join('')).toBe('{"a":1,"upgraded":true}\n');
  });

  it('upgrades in place when --out equals the input', async () => {
    await writeFile(join(dir, 'registry.mjs'), registrySource);
    await writeFile(join(dir, 'doc.json'), '\uFEFF{"a":1}');
    const { io, out } = makeIO();
    const code = await runUpgrade(
      ['--registry', 'registry.mjs', '--out', 'doc.json', 'doc.json'],
      createNodeDeps(io),
    );
    expect(code).toBe(UpgradeExitCode.Ok);
    expect(out.join('')).toBe('');
    expect(await readFile(join(dir, 'doc.json'), 'utf-8')).toBe('{"a":1,"upgraded":true}\n');
    expect(await readdir(dir)).toEqual(['doc.json', 'registry.mjs']);
  });

  it('leaves an existing --out file untouched when the document fails', async () => {
    await writeFile(
      join(dir, 'registry.mjs'),
      `export default { process: () => ({ ok: false, errors: [{ severity: 'error', code: 'X', message: 'nope', path: '' }], warnings: [], meta: {} }) };`,
    );
    await writeFile(join(dir, 'doc.json'), '{"a":1}');
    await writeFile(join(dir, 'out.json'), 'precious');
    const { io } = makeIO();
    const code = await runUpgrade(
      ['--registry', 'registry.mjs', '--out', 'out.json', 'doc.json'],
      createNodeDeps(io),
    );
    expect(code).toBe(UpgradeExitCode.DocumentFailed);
    expect(await readFile(join(dir, 'out.json'), 'utf-8')).toBe('precious');
    expect(await readdir(dir)).toEqual(['doc.json', 'out.json', 'registry.mjs']);
  });
});
