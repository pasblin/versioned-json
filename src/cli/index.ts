#!/usr/bin/env node
/**
 * `versioned-json` CLI entry point.
 *
 * Dispatches to the `upgrade` subcommand and wires Node's stdio, fs and
 * dynamic import to the {@link runUpgrade} core function.
 *
 * @packageDocumentation
 */

import process from 'node:process';

import { createNodeDeps, ignoreEpipe } from './io.js';
import { runUpgrade, UpgradeExitCode } from './upgrade.js';

// A closed pipe on the other end (`... | head`) must not crash with a stack
// trace: keep going and exit with the code the run computed.
ignoreEpipe(process.stdout);
ignoreEpipe(process.stderr);

const deps = createNodeDeps({
  cwd: () => process.cwd(),
  stdin: process.stdin as AsyncIterable<Buffer | string>,
  stdout: process.stdout,
  stderr: process.stderr,
});

const TOP_USAGE = `Usage: versioned-json <command> [options]

Commands:
  upgrade <input>   Migrate a JSON document up to the latest version.

Run "versioned-json upgrade --help" for details.`;

const main = async (argv: readonly string[]): Promise<number> => {
  const [command, ...rest] = argv;

  if (command === undefined || command === '--help' || command === '-h') {
    deps.stdout(`${TOP_USAGE}\n`);
    return UpgradeExitCode.Ok;
  }

  if (command === 'upgrade') {
    return runUpgrade(rest, deps);
  }

  deps.stderr(`Unknown command: ${command}\n\n${TOP_USAGE}\n`);
  return UpgradeExitCode.Misuse;
};

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`Unexpected CLI error: ${String(err)}\n`);
    process.exitCode = UpgradeExitCode.Misuse;
  },
);
