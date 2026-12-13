/**
 * Node-backed IO wiring for the CLI. Kept apart from `./index.ts` (which has
 * process-level side effects) so it can be tested against the real filesystem.
 *
 * @packageDocumentation
 */

import {
  chmod,
  lstat,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { UpgradeDeps } from './upgrade.js';

const isMissing = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Writes `data` to `path` atomically: the content goes to a temporary file in
 * the same directory (same filesystem, so `rename` is atomic) and is renamed
 * over the target. Readers never observe a half-written file, and a failure
 * leaves any existing target untouched. The temp file is removed on failure.
 * An existing target keeps its permission bits.
 *
 * - A symbolic link is followed: the link survives and its target receives
 *   the content (a dangling link gets its target created).
 * - A target that exists but is not a regular file (a device such as
 *   `/dev/null` or `/dev/stdout`, a named pipe, a process substitution) is
 *   written directly, as a plain `writeFile` would.
 *
 * @internal
 */
export const writeFileAtomic = async (path: string, data: string): Promise<void> => {
  let target: string;
  try {
    target = await realpath(path);
  } catch (e) {
    if (!isMissing(e)) throw e;
    // Missing target. A dangling symbolic link still has to keep the link:
    // write through it so the link's target is created.
    const link = await lstat(path).catch(() => undefined);
    if (link?.isSymbolicLink() === true) {
      await writeFile(path, data, 'utf-8');
      return;
    }
    target = path;
  }
  const existing = await stat(target).catch((e: unknown) => {
    if (isMissing(e)) return undefined;
    throw e;
  });
  if (existing !== undefined && !existing.isFile()) {
    await writeFile(target, data, 'utf-8');
    return;
  }
  const tmp = join(
    dirname(target),
    `.${basename(target)}.${String(process.pid)}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    await writeFile(tmp, data, { encoding: 'utf-8', flag: 'wx' });
    if (existing !== undefined) await chmod(tmp, existing.mode & 0o7777);
    await rename(tmp, target);
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
};

/**
 * Swallows `EPIPE` errors on a stream (for example `versioned-json ... | head`
 * closing the pipe early) so the process still exits with the exit code the
 * run computed. Any other stream error is rethrown, which keeps Node's
 * default "crash on unhandled stream error" behaviour for real failures.
 *
 * @internal
 */
export const ignoreEpipe = (stream: {
  on: (event: 'error', listener: (err: NodeJS.ErrnoException) => void) => unknown;
}): void => {
  stream.on('error', (err) => {
    if (err.code === 'EPIPE') return;
    throw err;
  });
};

/**
 * Process-level handles {@link createNodeDeps} reads from. Injectable so tests
 * can run the real filesystem wiring without touching the real stdio.
 *
 * @internal
 */
export interface NodeIO {
  readonly cwd: () => string;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: { readonly write: (text: string) => unknown };
}

/**
 * Builds the {@link UpgradeDeps} backed by Node's fs, dynamic `import()` and
 * the given stdio handles.
 *
 * @internal
 */
export const createNodeDeps = (io: NodeIO): UpgradeDeps => ({
  readFile: (path) => readFile(path, 'utf-8'),
  writeFile: writeFileAtomic,
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of io.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks).toString('utf-8');
  },
  stdout: (text) => {
    io.stdout.write(text);
  },
  stderr: (text) => {
    io.stderr.write(text);
  },
  importModule: (specifier) =>
    import(specifier.startsWith('file://') ? specifier : pathToFileURL(specifier).href),
  resolvePath: (path) => resolvePath(io.cwd(), path),
});
