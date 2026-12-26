#!/usr/bin/env node

/** Executable entry point of the `infinite-context` command. */

import { readFileSync } from 'fs';
import dotenv from 'dotenv';
import { lockDirectory } from './cli/lock.js';
import { printable, runCli } from './cli/program.js';
import { errorHandler, InfiniteContext, OpenAI } from './index.js';

dotenv.config();
// Every error reaches the user once: through the command that failed, or here
// if the command went on without the part that failed.
errorHandler.configure({ console: false });
errorHandler.addErrorListener((error) => {
  if (error.recoverable) process.stderr.write(`Warning: ${printable(error.message)}\n`);
});

// A reader that stops early (`infinite-context list | head`) must not stop
// pending writes from being saved.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
}

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

const exitCode = await runCli(process.argv.slice(2), {
  version: packageJson.version,
  env: process.env,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  signals: process,
  lock: (directory) => lockDirectory(directory),
  createContext: ({ apiKey, ...settings }) => {
    const context = new InfiniteContext({ ...settings, openai: apiKey ? new OpenAI({ apiKey }) : undefined });
    // The alerts command prints them itself; without a handler they are logged too.
    context.addMemoryAlertHandler(() => {});
    return context;
  },
});

// Leave as soon as the output is written: idle connections and an interrupted
// command would otherwise keep the process alive.
for (const stream of [process.stdout, process.stderr]) {
  await new Promise<void>((resolve) => stream.write('', () => resolve()));
}
process.exit(exitCode);
