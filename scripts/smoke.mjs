#!/usr/bin/env node
/**
 * Packaging smoke test.
 *
 * Packs the library exactly as `npm publish` would (`npm pack`), installs the
 * tarball into throwaway consumer projects under the OS temp directory (never
 * into this repository) and checks what real consumers see:
 *
 *   a. ESM `import` and CJS `require` of both entries expose the same exports.
 *   b. `tsc --noEmit` passes for a `module: node16` CommonJS consumer and for a
 *      `module: nodenext` ESM consumer importing both entries.
 *   c. A zod 3 consumer infers `data.tags: string[]` from `.default([])`.
 *   d. The built CLI works end to end (file, stdin, `--out`, exit codes 0/1/2).
 *
 * Requires a prior `npm run build` (`dist/` must exist). Needs network access
 * to install `zod` and `typescript` from the registry. Prints one PASS/FAIL
 * line per check and exits non-zero when anything fails.
 *
 * Set SMOKE_KEEP=1 to keep the scratch directory for debugging.
 */

import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const PKG = '@pasblin/versioned-json';
const ZOD3_SPEC = 'zod@3.25';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Under cmd.exe (win32 shell) `^`, `&`, `|`, `<`, `>`, `(`, `)` and `%` are special; double
// quotes make them literal, so quote any argument containing one (e.g. `zod@^4.6.7`).
const quote = (arg) => (/[\s"^&|<>()%]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg);

/** Runs a command synchronously and returns its captured output. */
const run = (command, args, { cwd, input, shell = false } = {}) => {
  const result = spawnSync(command, shell ? args.map(quote) : args, {
    cwd,
    input,
    shell,
    encoding: 'utf-8',
    timeout: 5 * 60 * 1000,
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
    },
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/** `npm` is `npm.cmd` on Windows, which can only be spawned through a shell. */
const npm = (args, cwd) => run('npm', args, { cwd, shell: isWindows });

const mustSucceed = (what, result) => {
  if (result.status !== 0) {
    throw new Error(
      `${what} failed (exit ${String(result.status)}):\n${result.stderr}${result.stdout}`,
    );
  }
  return result;
};

const write = async (path, content) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
};

const indent = (text) =>
  text
    .trim()
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');

let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}\n${indent(error instanceof Error ? error.message : String(error))}`);
  }
};

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

// ---------------------------------------------------------------------------
// Consumer fixtures
// ---------------------------------------------------------------------------

/** Type-level usage of both entries; compiled by every tsc consumer. */
const CONSUMER_TS = `import { createRegistry, defineSchema } from '${PKG}';
import { zodAdapter } from '${PKG}/zod';
import { z } from 'zod';

const Doc = z.object({ version: z.literal(1), title: z.string() });
const schema = defineSchema({ version: 1, validator: zodAdapter(Doc) });
const registry = createRegistry({ schemas: [schema], migrations: [], latest: schema });

const result = registry.process({ version: 1, title: 'x' });
if (result.ok) {
  const title: string = result.data.title;
  void title;
}
`;

const tsconfig = (module) => ({
  compilerOptions: {
    target: 'ES2022',
    module,
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    types: [],
  },
  include: ['index.ts'],
});

const ZOD3_TS = `import { zodAdapter } from '${PKG}/zod';
import { z } from 'zod';

const adapter = zodAdapter(z.object({ tags: z.array(z.string()).default([]) }));
const result = adapter.validate({});
if (result.ok) {
  const tags: string[] = result.data.tags;
  void tags;
  // @ts-expect-error the inferred type must not degrade to \`any\`.
  const wrong: number = result.data.tags;
  void wrong;
}
`;

const CHECK_MJS = `import * as main from '${PKG}';
import * as zod from '${PKG}/zod';
const names = (ns) => Object.keys(ns).filter((k) => k !== 'default').sort();
console.log(JSON.stringify({ main: names(main), zod: names(zod) }));
`;

const CHECK_CJS = `const main = require('${PKG}');
const zod = require('${PKG}/zod');
const names = (ns) => Object.keys(ns).filter((k) => k !== 'default' && k !== '__esModule').sort();
console.log(JSON.stringify({ main: names(main), zod: names(zod) }));
`;

const REGISTRY_MJS = `import { createRegistry, defineMigration, defineSchema, fromValidateFn } from '${PKG}';

const validate = (needTags) =>
  fromValidateFn((x) => {
    const ok =
      typeof x === 'object' &&
      x !== null &&
      typeof x.title === 'string' &&
      (!needTags || Array.isArray(x.tags));
    return ok
      ? { ok: true, data: x, warnings: [] }
      : {
          ok: false,
          errors: [{ severity: 'error', code: 'BAD_DOC', message: 'invalid document', path: 'title' }],
          warnings: [],
        };
  });

const v1 = defineSchema({ version: 1, validator: validate(false) });
const v2 = defineSchema({ version: 2, validator: validate(true) });
const m1to2 = defineMigration({ from: 1, to: 2, up: (d) => ({ ...d, version: 2, tags: [] }) });

export default createRegistry({ schemas: [v1, v2], migrations: [m1to2], latest: v2 });
`;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const main = async () => {
  try {
    await access(join(repoRoot, 'dist', 'index.js'));
  } catch {
    console.log('FAIL setup\n    dist/ not found: run "npm run build" first.');
    return 1;
  }

  const tmp = await mkdtemp(join(tmpdir(), 'versioned-json-smoke-'));
  const keep = process.env['SMOKE_KEEP'] === '1';
  console.log(`scratch: ${tmp}`);

  try {
    // -- Setup: pack and install --------------------------------------------
    const rootPkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf-8'));
    const tsSpec = `typescript@${rootPkg.devDependencies.typescript}`;
    const zod4Spec = `zod@${rootPkg.devDependencies.zod}`;

    const packDir = join(tmp, 'pack');
    await mkdir(packDir);
    // stdout is not parsed: lifecycle output (e.g. `prepare`) can precede npm's own output
    // on some npm versions, so read the produced tarball name from the directory instead.
    mustSucceed(
      'npm pack',
      npm(['pack', '--ignore-scripts', '--pack-destination', packDir], repoRoot),
    );
    const tarballs = (await readdir(packDir)).filter((name) => name.endsWith('.tgz'));
    assert(
      tarballs.length === 1,
      `expected exactly one tarball in ${packDir}, got: ${tarballs.join(', ')}`,
    );
    const tarball = join(packDir, tarballs[0]);

    // Main consumer: tarball + zod 4 + TypeScript. The cjs/ and esm/ projects
    // are sub-folders so they share its node_modules; their own package.json
    // decides the module format.
    const consumer = join(tmp, 'consumer');
    await write(join(consumer, 'package.json'), { name: 'smoke-consumer', private: true });
    mustSucceed(
      'npm install (main consumer)',
      npm(['install', '--ignore-scripts', tarball, zod4Spec, tsSpec], consumer),
    );
    const tsc = join(consumer, 'node_modules', 'typescript', 'bin', 'tsc');

    // zod 3 consumer.
    const zod3 = join(tmp, 'zod3-consumer');
    await write(join(zod3, 'package.json'), { name: 'smoke-zod3', private: true, type: 'module' });
    mustSucceed(
      'npm install (zod 3 consumer)',
      npm(['install', '--ignore-scripts', tarball, ZOD3_SPEC], zod3),
    );

    const cjsDir = join(consumer, 'cjs');
    const esmDir = join(consumer, 'esm');
    await write(join(cjsDir, 'package.json'), { private: true });
    await write(join(cjsDir, 'tsconfig.json'), tsconfig('node16'));
    await write(join(cjsDir, 'index.ts'), CONSUMER_TS);
    await write(join(esmDir, 'package.json'), { private: true, type: 'module' });
    await write(join(esmDir, 'tsconfig.json'), tsconfig('nodenext'));
    await write(join(esmDir, 'index.ts'), CONSUMER_TS);
    await write(join(esmDir, 'check.mjs'), CHECK_MJS);
    await write(join(esmDir, 'check.cjs'), CHECK_CJS);
    await write(join(esmDir, 'registry.mjs'), REGISTRY_MJS);
    await write(join(zod3, 'tsconfig.json'), tsconfig('nodenext'));
    await write(join(zod3, 'index.ts'), ZOD3_TS);

    const typecheck = (dir) => {
      const result = run(process.execPath, [tsc, '-p', join(dir, 'tsconfig.json')], { cwd: dir });
      assert(result.status === 0, `tsc failed:\n${result.stdout}${result.stderr}`);
    };

    // -- a. Runtime: ESM import vs CJS require --------------------------------
    await check('a. ESM import and CJS require expose the same exports (both entries)', () => {
      const esm = mustSucceed(
        'node check.mjs',
        run(process.execPath, ['check.mjs'], { cwd: esmDir }),
      );
      const cjs = mustSucceed(
        'node check.cjs',
        run(process.execPath, ['check.cjs'], { cwd: esmDir }),
      );
      const esmNames = JSON.parse(esm.stdout);
      const cjsNames = JSON.parse(cjs.stdout);
      for (const entry of ['main', 'zod']) {
        assert(esmNames[entry].length > 0, `ESM entry "${entry}" has no exports`);
        assert(
          JSON.stringify(esmNames[entry]) === JSON.stringify(cjsNames[entry]),
          `export names differ for "${entry}":\n  esm: ${esmNames[entry].join(', ')}\n  cjs: ${cjsNames[entry].join(', ')}`,
        );
      }
      assert(esmNames.main.includes('createRegistry'), 'createRegistry missing from main entry');
      assert(esmNames.zod.includes('zodAdapter'), 'zodAdapter missing from zod entry');
    });

    // -- b. Types: node16 CJS and nodenext ESM ---------------------------------
    await check('b1. tsc passes for a module:node16 CommonJS consumer', () => typecheck(cjsDir));
    await check('b2. tsc passes for a module:nodenext ESM consumer', () => typecheck(esmDir));

    // -- c. zod 3 type inference -----------------------------------------------
    await check('c. zod 3 consumer infers data.tags: string[] from .default([])', () =>
      typecheck(zod3),
    );

    // -- d. CLI end to end ------------------------------------------------------
    const cli = join(consumer, 'node_modules', ...PKG.split('/'), 'dist', 'cli', 'index.js');
    const upgrade = (args, input) =>
      run(process.execPath, [cli, 'upgrade', '--registry', './registry.mjs', ...args], {
        cwd: esmDir,
        input,
      });
    const validDoc = JSON.stringify({ version: 1, title: 'hello' });
    const upgraded = { version: 2, title: 'hello', tags: [] };

    await write(join(esmDir, 'valid.json'), validDoc);
    await write(join(esmDir, 'invalid.json'), JSON.stringify({ version: 1 }));

    await check('d1. CLI upgrades a file: exit 0, upgraded JSON on stdout', () => {
      const result = upgrade(['valid.json']);
      assert(result.status === 0, `exit ${String(result.status)}:\n${result.stderr}`);
      assert(
        JSON.stringify(JSON.parse(result.stdout)) === JSON.stringify(upgraded),
        `unexpected stdout: ${result.stdout}`,
      );
    });
    await check('d2. CLI upgrades stdin ("-"): exit 0, upgraded JSON on stdout', () => {
      const result = upgrade(['-'], validDoc);
      assert(result.status === 0, `exit ${String(result.status)}:\n${result.stderr}`);
      assert(
        JSON.stringify(JSON.parse(result.stdout)) === JSON.stringify(upgraded),
        `unexpected stdout: ${result.stdout}`,
      );
    });
    await check('d3. CLI --out writes the file and keeps stdout empty', async () => {
      const result = upgrade(['valid.json', '--out', 'out.json']);
      assert(result.status === 0, `exit ${String(result.status)}:\n${result.stderr}`);
      assert(result.stdout === '', `stdout should be empty, got: ${result.stdout}`);
      const written = JSON.parse(await readFile(join(esmDir, 'out.json'), 'utf-8'));
      assert(
        JSON.stringify(written) === JSON.stringify(upgraded),
        'out.json has unexpected content',
      );
    });
    await check('d4. CLI exits 1 on an invalid document and reports the issue', () => {
      const result = upgrade(['invalid.json']);
      assert(
        result.status === 1,
        `expected exit 1, got ${String(result.status)}:\n${result.stderr}`,
      );
      // A missing CLI file would also exit non-zero; require the registry's own issue.
      assert(
        result.stderr.includes('BAD_DOC'),
        `stderr should report the BAD_DOC issue, got:\n${result.stderr}`,
      );
    });
    await check('d5. CLI exits 2 on a bad flag', () => {
      const result = upgrade(['valid.json', '--definitely-not-a-flag']);
      assert(
        result.status === 2,
        `expected exit 2, got ${String(result.status)}:\n${result.stderr}`,
      );
    });
  } catch (error) {
    failures += 1;
    console.log(`FAIL setup\n${indent(error instanceof Error ? error.message : String(error))}`);
  } finally {
    if (keep) {
      console.log(`kept scratch directory: ${pathToFileURL(tmp).href}`);
    } else {
      await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  console.log(
    failures === 0 ? 'smoke: all checks passed' : `smoke: ${String(failures)} check(s) failed`,
  );
  return failures === 0 ? 0 : 1;
};

process.exitCode = await main();
