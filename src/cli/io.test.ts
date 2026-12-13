import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

  it.skipIf(process.platform === 'win32')(
    'writes through a symbolic link: the link survives and its target gets the content',
    async () => {
      const real = join(dir, 'real.json');
      const link = join(dir, 'link.json');
      await writeFile(real, 'old');
      await symlink(real, link);
      await writeFileAtomic(link, 'new');
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(real, 'utf-8')).toBe('new');
      expect((await readdir(dir)).sort()).toEqual(['link.json', 'real.json']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'creates the target of a dangling symbolic link and keeps the link',
    async () => {
      const real = join(dir, 'missing.json');
      const link = join(dir, 'link.json');
      await symlink(real, link);
      await writeFileAtomic(link, 'new');
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(real, 'utf-8')).toBe('new');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes directly to a non-regular file such as the null device',
    async () => {
      await writeFileAtomic('/dev/null', 'data');
      expect((await stat('/dev/null')).isCharacterDevice()).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes directly into a named pipe so its reader receives the data',
    async () => {
      const fifo = join(dir, 'pipe');
      execFileSync('mkfifo', [fifo]);
      const received = readFile(fifo, 'utf-8');
      await writeFileAtomic(fifo, '{"a":1}\n');
      expect(await received).toBe('{"a":1}\n');
      expect((await lstat(fifo)).isFIFO()).toBe(true);
      expect(await readdir(dir)).toEqual(['pipe']);
    },
  );

  // Root bypasses permission bits, so the read-only guard cannot be observed.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects a read-only target and leaves it untouched, like a plain write',
    async () => {
      const target = join(dir, 'out.json');
      await writeFile(target, 'old');
      await chmod(target, 0o444);
      await expect(writeFileAtomic(target, 'new')).rejects.toThrow(/EACCES/);
      expect(await readFile(target, 'utf-8')).toBe('old');
      expect(await readdir(dir)).toEqual(['out.json']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes in place when the target has other hard links, so every link sees the content',
    async () => {
      const target = join(dir, 'out.json');
      const other = join(dir, 'other.json');
      await writeFile(target, 'old');
      await link(target, other);
      await writeFileAtomic(target, 'new');
      expect(await readFile(other, 'utf-8')).toBe('new');
      expect((await stat(target)).nlink).toBe(2);
      expect((await readdir(dir)).sort()).toEqual(['other.json', 'out.json']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'writes in place when the target is owned by another user, so the file keeps its owner',
    async () => {
      const target = join(dir, 'out.json');
      await writeFile(target, 'old');
      const before = await stat(target);
      // Pretend to run as another user instead of needing root to chown.
      const getuid = vi
        .spyOn(process as Required<typeof process>, 'getuid')
        .mockReturnValue(before.uid + 1);
      try {
        await writeFileAtomic(target, 'new');
      } finally {
        getuid.mockRestore();
      }
      expect(await readFile(target, 'utf-8')).toBe('new');
      // Same inode: the file was written, not replaced, so its owner stays.
      expect((await stat(target)).ino).toBe(before.ino);
      expect(await readdir(dir)).toEqual(['out.json']);
    },
  );

  it('rejects when the target is a directory and leaves it untouched', async () => {
    const target = join(dir, 'out.json');
    // A directory is not a regular file: the direct write fails with EISDIR.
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
