/**
 * The `infinite-context` command line, separated from the executable entry
 * point (`src/cli.ts`) so that everything it touches can be replaced in tests.
 */

import { Command, CommanderError, InvalidArgumentError } from 'commander';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import type { Readable, Writable } from 'stream';
import { pathExists } from '../utils/FileUtils.js';
import { definedProps } from '../core/ChunkUtils.js';
import type { Chunk, InfiniteContext, MemoryQuery, StorageTier } from '../index.js';

/** The part of the library the command line uses. */
export type CliContext = Pick<
  InfiniteContext,
  | 'initialize'
  | 'shutdown'
  | 'flush'
  | 'storeContent'
  | 'retrieveContent'
  | 'summarize'
  | 'getMemoryStats'
  | 'checkMemory'
  | 'listMemories'
  | 'redactMemories'
  | 'deleteMemories'
  | 'exportMemories'
  | 'exportChunks'
  | 'importChunks'
  | 'createBackup'
  | 'listBackups'
  | 'findLatestBackup'
  | 'recoverFromBackup'
  | 'verifyGovernanceReceipts'
  | 'getUnhealthyChunks'
>;

export interface CliContextSettings {
  basePath: string;
  embeddingModel: string;
  /** Undefined leaves the choice to the library. */
  llmModel?: string;
  /** Undefined for commands that work without a key. */
  apiKey?: string;
}

/** Signals the command line reacts to by saving its state before leaving. */
export type InterruptSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

export interface CliDependencies {
  version: string;
  env: Record<string, string | undefined>;
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable & { isTTY?: boolean };
  stderr: Writable;
  /** Where signals are delivered, normally `process`. */
  signals?: {
    once(signal: InterruptSignal, listener: () => void): unknown;
    off(signal: InterruptSignal, listener: () => void): unknown;
  };
  createContext(settings: CliContextSettings): CliContext;
  /** Reserve a data directory for this run; resolves to a function that releases it. */
  lock(directory: string): Promise<() => Promise<void>>;
}

const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';
const SIGNAL_EXIT_CODES: Record<InterruptSignal, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const BYTES_PER_MB = 1024 * 1024;
/** How many unreadable memories a warning explains one by one. */
const MAX_REASONS = 3;

/** Whether a command can work without an OpenAI API key. */
type KeyUse = 'required' | 'optional' | 'unused';

interface GlobalOptions {
  basePath?: string;
  embeddingModel?: string;
  llmModel?: string;
}

interface FilterOptions {
  user?: string;
  domain?: string;
  bucket?: string;
  tags?: string[];
  sensitivity?: string;
}

// ---------------------------------------------------------------------------
// Values given by the user
// ---------------------------------------------------------------------------

function integer(min: number, max = Number.MAX_SAFE_INTEGER): (raw: string) => number {
  const range = max === Number.MAX_SAFE_INTEGER ? `of at least ${min}` : `from ${min} to ${max}`;
  return (raw) => {
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(value >= min && value <= max)) throw new InvalidArgumentError(`Expected a whole number ${range}.`);
    return value;
  };
}

function score(raw: string): number {
  const value = raw.trim() === '' ? NaN : Number(raw);
  if (!(value >= 0 && value <= 1)) throw new InvalidArgumentError('Expected a number from 0 to 1.');
  return value;
}

function nonEmpty(raw: string): string {
  if (raw.trim() === '') throw new InvalidArgumentError('Expected a non-empty value.');
  return raw;
}

function tagList(raw: string): string[] {
  const tags = raw.split(',').map((tag) => tag.trim()).filter(Boolean);
  if (tags.length === 0) throw new InvalidArgumentError('Expected at least one tag.');
  return tags;
}

const realPath = (dir: string) => fs.realpath(dir).catch(() => dir);

/** Resolve a directory, expanding the `~` that .env files do not. */
export function resolveDirectory(raw: string): string {
  const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')
    ? path.join(os.homedir(), raw.slice(1))
    : raw;
  return path.resolve(expanded);
}

function memoryQuery(options: FilterOptions): MemoryQuery {
  // Erasures reject a filter that is present without a value, so unused ones
  // are left out.
  return definedProps({
    userId: options.user,
    domain: options.domain,
    bucketName: options.bucket,
    tags: options.tags,
    sensitivity: options.sensitivity,
  });
}

function hasFilter(options: FilterOptions): boolean {
  return Boolean(options.user || options.domain || options.bucket || options.tags || options.sensitivity);
}

function withFilters(command: Command): Command {
  return command
    .option('-u, --user <id>', 'Only memories of this user', nonEmpty)
    .option('-d, --domain <domain>', 'Only memories in this domain', nonEmpty)
    .option('-b, --bucket <name>', 'Only memories in buckets with this name', nonEmpty)
    .option('-t, --tags <tags>', 'Only memories with all of these comma-separated tags', tagList)
    .option('--sensitivity <level>', 'Only memories of this sensitivity', nonEmpty);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** Stored text must not be able to drive the terminal it is printed on. */
export function printable(text: unknown): string {
  return String(text ?? '').replace(/[^\P{Cc}\n\t]/gu, '');
}

function preview(text: string, length = 80): string {
  const characters = Array.from(printable(text).replace(/\s+/gu, ' ').trim());
  return characters.length > length ? `${characters.slice(0, length - 1).join('')}…` : characters.join('');
}

function megabytes(value: number): string {
  // Providers without a limit report the largest safe integer, in bytes.
  return value >= Number.MAX_SAFE_INTEGER / BYTES_PER_MB / 2 ? 'unlimited' : `${value.toFixed(2)} MB`;
}

function count(amount: number, noun: string): string {
  if (amount === 1) return `1 ${noun}`;
  return `${amount} ${noun.endsWith('y') ? `${noun.slice(0, -1)}ies` : `${noun}s`}`;
}

function messageOf(error: unknown): string {
  return printable(error instanceof Error ? error.message || error.name : error);
}

// ---------------------------------------------------------------------------
// Session: one library instance per run, always flushed and closed
// ---------------------------------------------------------------------------

export class CliSession {
  /** The data directory in use, once it is reserved. */
  public basePath = '';
  /** Ends the run early, saving state first. Set by {@link runCli}. */
  public interrupt: (signal: InterruptSignal) => void = () => {};
  private context?: CliContext;
  private unlock?: () => Promise<void>;
  private closing?: Promise<void>;
  private finishing?: { what: string; operation: Promise<unknown> };

  constructor(private readonly deps: CliDependencies) {}

  public out(line = ''): void {
    this.deps.stdout.write(`${line}\n`);
  }

  public note(line: string): void {
    this.deps.stderr.write(`${line}\n`);
  }

  /** Reserve the data directory and load the store in it. */
  public async open(globals: GlobalOptions, keyUse: KeyUse): Promise<CliContext> {
    const context = await this.openUnloaded(globals, keyUse);
    await context.initialize({ initializeCategorizer: false });
    // Only a loaded context is closed: there is nothing to save in one that
    // failed to load.
    this.context = context;
    this.warnAboutUnreadable(context);
    return context;
  }

  /** The library leaves out what it cannot read; the user has to know. */
  private warnAboutUnreadable(context: CliContext): void {
    const unreadable = context.getUnhealthyChunks();
    if (unreadable.length === 0) return;
    this.note(`Warning: ${count(unreadable.length, 'memory')} cannot be read:`);
    for (const { reason } of unreadable.slice(0, MAX_REASONS)) this.note(`  ${printable(reason)}`);
    if (unreadable.length > MAX_REASONS) this.note(`  and ${unreadable.length - MAX_REASONS} more`);
  }

  /** Reserve the data directory without reading the store, which may be damaged. */
  public async openUnloaded(globals: GlobalOptions, keyUse: KeyUse): Promise<CliContext> {
    const { env } = this.deps;
    const apiKey = keyUse === 'unused' ? undefined : env.OPENAI_API_KEY?.trim() || undefined;
    if (keyUse === 'required' && !apiKey) {
      throw new Error('This command needs an OpenAI API key: set the OPENAI_API_KEY environment variable.');
    }

    const basePath = resolveDirectory(
      globals.basePath || env.INFINITE_CONTEXT_BASE_PATH || env.STORAGE_BASE_PATH || '~/.infinite-context'
    );
    this.unlock = await this.deps.lock(basePath);
    this.basePath = basePath;
    return this.deps.createContext({
      basePath,
      embeddingModel: globals.embeddingModel || env.INFINITE_CONTEXT_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL,
      llmModel: globals.llmModel || env.INFINITE_CONTEXT_LLM_MODEL || undefined,
      apiKey,
    });
  }

  /**
   * Run something that leaves private copies or a half-replaced store behind
   * when it is cut off: an interrupted run finishes it before it ends.
   */
  public async finish<T>(what: string, start: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error(`Interrupted before the ${what}.`);
    const operation = start();
    this.finishing = { what, operation };
    try {
      return await operation;
    } finally {
      this.finishing = undefined;
    }
  }

  /** Write everything that is pending and release the store. Idempotent. */
  public close(): Promise<void> {
    this.closing ??= (async () => {
      try {
        if (this.finishing) {
          const { what, operation } = this.finishing;
          this.note(`Finishing the ${what} first; interrupt again to end it by force.`);
          await operation.catch((error: unknown) => this.note(`Error: ${messageOf(error)}`));
        }
        await this.context?.shutdown();
      } finally {
        await this.unlock?.();
      }
    })();
    return this.closing;
  }

  public get streams(): Pick<CliDependencies, 'stdin' | 'stdout'> {
    return this.deps;
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function printResults(
  session: CliSession,
  context: CliContext,
  query: string,
  options: { bucket?: string; domain?: string; maxResults: number; minScore: number }
): Promise<void> {
  const results = await context.retrieveContent(query, {
    bucketName: options.bucket,
    bucketDomain: options.domain,
    maxResults: options.maxResults,
    minScore: options.minScore,
  });

  session.out(`Found ${count(results.length, 'result')}.`);
  if (results.length === 0 && options.minScore > 0) {
    session.note(`Nothing scored ${options.minScore} or more; a lower --min-score returns weaker matches.`);
  }
  results.forEach(({ chunk, score: similarity }, index) => {
    session.out(`\n[${index + 1}] Score: ${similarity.toFixed(3)}`);
    session.out(`Content: ${printable(chunk.content)}`);
    session.out(`Bucket: ${bucketLabel(chunk)}`);
    session.out(`Tags: ${printable((chunk.metadata.tags ?? []).join(', '))}`);
    session.out(`ID: ${printable(chunk.id)}`);
  });
}

async function printSummaries(session: CliSession, context: CliContext, text: string, levels: number): Promise<void> {
  const summaries = await context.summarize(text, { levels });
  if (summaries.length === 0) throw new Error('There was nothing to summarize.');
  summaries.forEach((summary, index) => {
    session.out(`${index > 0 ? '\n' : ''}Level ${index + 1}:`);
    session.out(printable(summary));
  });
}

async function printStats(session: CliSession, context: CliContext): Promise<void> {
  const stats = await context.getMemoryStats();

  session.out('Total:');
  session.out(`  Chunks: ${stats.totalStats.chunkCount}`);
  session.out(`  Size: ${megabytes(stats.totalStats.estimatedSizeMB)}`);
  session.out(`  Available storage: ${megabytes(stats.totalStats.availableStorageMB)}`);

  session.out('\nDomains:');
  for (const domain of stats.domainStats) {
    session.out(`  ${printable(domain.domain)}: ${count(domain.chunkCount, 'chunk')}, ${megabytes(domain.estimatedSizeMB)}`);
  }

  session.out('\nBuckets:');
  for (const bucket of stats.bucketStats) {
    session.out(
      `  ${printable(bucket.name)} (${printable(bucket.domain)}): ` +
        `${count(bucket.chunkCount, 'chunk')}, ${megabytes(bucket.estimatedSizeMB)}`
    );
  }

  session.out('\nStorage providers:');
  for (const provider of stats.providerStats) {
    session.out(`  ${printable(provider.name)} (tier ${provider.tier}):`);
    session.out(`    Used: ${megabytes(provider.quota.used / BYTES_PER_MB)} (${provider.usagePercent.toFixed(2)}%)`);
    session.out(`    Available: ${megabytes(provider.quota.available / BYTES_PER_MB)}`);
    session.out(`    Total: ${megabytes(provider.quota.total / BYTES_PER_MB)}`);
  }
  for (const provider of stats.unavailableProviders) {
    session.out(`  ${printable(provider.name)}: unavailable (${printable(provider.error)})`);
  }
}

async function printAlerts(session: CliSession, context: CliContext): Promise<void> {
  const alerts = await context.checkMemory();
  session.out(`${count(alerts.length, 'alert')} found.`);
  for (const alert of alerts) {
    session.out(`[${alert.severity.toUpperCase()}] ${alert.type}: ${printable(alert.message)}`);
  }
}

function bucketLabel(chunk: Chunk): string {
  const { bucketName, bucket, domain } = chunk.metadata;
  return printable(`${bucketName ?? bucket ?? '(unnamed)'} (${domain})`);
}

function printMemories(session: CliSession, context: CliContext, query: MemoryQuery): void {
  const { chunks, profileMemories, userProfiles } = context.listMemories(query);
  const status = (value: unknown) => (value && value !== 'active' ? ` [${printable(value)}]` : '');

  session.out(`${count(chunks.length, 'chunk')}:`);
  for (const chunk of chunks) {
    session.out(`  ${printable(chunk.id)}  ${bucketLabel(chunk)}${status(chunk.metadata.deletionStatus)}  ${preview(chunk.content)}`);
  }
  if (profileMemories.length > 0) {
    session.out(`${count(profileMemories.length, 'profile memory')}:`);
    for (const memory of profileMemories) {
      const value = typeof memory.value === 'string' ? memory.value : JSON.stringify(memory.value) ?? '';
      session.out(`  ${printable(memory.id)}  ${printable(memory.key)}${status(memory.deletionStatus)}  ${preview(value)}`);
    }
  }
  if (userProfiles.length > 0) {
    session.out(`${count(userProfiles.length, 'extracted profile')}:`);
    for (const profile of userProfiles) {
      session.out(`  ${printable(profile.id)}  user ${printable(profile.userId ?? '(none)')}${status(profile.deletionStatus)}`);
    }
  }
}

const INTERACTIVE_HELP = `Commands:
  store <text>       Store text in memory
  retrieve <query>   Retrieve content that matches a query
  summarize <text>   Summarize text
  list               List stored memories
  stats              Show memory statistics
  alerts             Check memory usage and show alerts
  help               Show this list
  exit               Leave (also Ctrl-D)
Text may be wrapped in quotes to keep leading and trailing spaces.`;

/**
 * Drop one pair of quotes around the whole text, leaving inner ones alone.
 *
 * In `"Yes" means "no"` the outer quotes are no pair: the first one is closed
 * within the text, by a quote after a word and before a space or punctuation.
 */
function unquote(text: string): string {
  const quoted = /^(["'])(?!(?:(?!\1).)*(?<=\S)\1(?!\1)[^\p{L}\p{N}])(.*)\1$/su.exec(text);
  return quoted ? quoted[2] : text;
}

async function runInteractiveLine(session: CliSession, context: CliContext, line: string): Promise<void> {
  const [, name, rest] = /^(\S*)\s*(.*)$/su.exec(line)!;
  const text = unquote(rest);
  const requireText = () => {
    if (text.trim() === '') throw new Error(`"${name}" needs some text after it.`);
    return text;
  };

  switch (name) {
    case 'store': {
      const id = await context.storeContent(requireText(), { metadata: { source: 'cli' } });
      await context.flush();
      session.out(`Content stored with ID: ${id}`);
      return;
    }
    case 'retrieve':
      return printResults(session, context, requireText(), { maxResults: 5, minScore: 0.7 });
    case 'summarize':
      return printSummaries(session, context, requireText(), 1);
    case 'list':
      return printMemories(session, context, {});
    case 'stats':
      return printStats(session, context);
    case 'alerts':
      return printAlerts(session, context);
    case 'help':
      return session.out(INTERACTIVE_HELP);
    default:
      throw new Error(`Unknown command: ${preview(name, 40)}. Type "help" for a list of commands.`);
  }
}

async function runInteractive(session: CliSession, context: CliContext): Promise<void> {
  const { stdin, stdout } = session.streams;
  const terminal = Boolean(stdin.isTTY && stdout.isTTY);
  const rl = readline.createInterface({ input: stdin, output: terminal ? stdout : undefined, terminal, prompt: '> ' });
  // A terminal in raw mode delivers Ctrl-C to readline, not to the process.
  rl.on('SIGINT', () => {
    session.interrupt('SIGINT');
    rl.close();
  });

  if (terminal) {
    session.out('InfiniteContext interactive mode. Type "help" for a list of commands, or "exit" to quit.');
    rl.prompt();
  }

  let failures = 0;
  // Iterating keeps lines that arrive while a command is still running, and
  // ends by itself at the end of the input.
  for await (const input of rl) {
    const line = input.trim();
    if (line === 'exit' || line === 'quit') break;
    if (line !== '') {
      try {
        await runInteractiveLine(session, context, line);
      } catch (error) {
        failures++;
        session.note(`Error: ${messageOf(error)}`);
      }
    }
    if (terminal) rl.prompt();
  }
  rl.close();

  // Someone at a terminal has seen the errors; a script needs the exit code.
  if (!terminal && failures > 0) throw new Error(`${count(failures, 'command')} failed.`);
}

type ExportFormatName = 'json' | 'jsonl' | 'csv';

/** Work out what an export path means: `memories.jsonl.gz` is compressed JSONL. */
function exportTarget(file: string, options: { format?: ExportFormatName; compress?: boolean }) {
  const compress = options.compress || file.toLowerCase().endsWith('.gz');
  // The library appends .gz itself.
  const outputPath = path.resolve(file.toLowerCase().endsWith('.gz') ? file.slice(0, -3) : file);
  const extension = path.extname(outputPath).slice(1).toLowerCase();
  const format = options.format ?? (['json', 'jsonl', 'csv'].includes(extension) ? extension as ExportFormatName : undefined);
  if (!format) throw new Error('Use a .json, .jsonl or .csv file name, or pass --format.');
  if (extension !== format) {
    // Imports read the format from the extension.
    throw new Error(`A ${format} export needs a file name ending in .${format} (or .${format}.gz).`);
  }
  return { compress, outputPath, format };
}

/** Build the command line. Actions throw on failure; {@link runCli} reports it. */
export function buildProgram(deps: CliDependencies, session = new CliSession(deps)): Command {
  const program = new Command();
  const open = (keyUse: KeyUse) => session.open(program.opts(), keyUse);

  // Subcommands copy these settings when they are created, so they come first.
  program
    .exitOverride()
    // `--tags work, old` must not erase everything tagged "work".
    .allowExcessArguments(false)
    .configureOutput({
      writeOut: (text) => deps.stdout.write(text),
      writeErr: (text) => deps.stderr.write(text),
    })
    .name('infinite-context')
    .description('An extensible memory architecture for AI systems')
    .version(deps.version)
    .option(
      '--base-path <dir>',
      'Data directory (env: INFINITE_CONTEXT_BASE_PATH, then STORAGE_BASE_PATH; default: ~/.infinite-context)',
      nonEmpty
    )
    .option(
      '--embedding-model <model>',
      `Embedding model (env: INFINITE_CONTEXT_EMBEDDING_MODEL; default: ${DEFAULT_EMBEDDING_MODEL})`,
      nonEmpty
    )
    .option('--llm-model <model>', 'Model used for summaries (env: INFINITE_CONTEXT_LLM_MODEL)', nonEmpty);

  program
    .command('store')
    .description('Store content')
    .argument('<content>', 'Content to store', nonEmpty)
    .option('-b, --bucket <name>', 'Bucket name', nonEmpty, 'default')
    .option('-d, --domain <domain>', 'Bucket domain', nonEmpty, 'general')
    .option('-t, --tags <tags>', 'Comma-separated tags', tagList)
    .option('-u, --user <id>', 'User the memory belongs to', nonEmpty)
    .option('--no-summarize', 'Do not summarize the content')
    .option('--tier <tier>', 'Preferred storage tier (0-4)', integer(0, 4), 1)
    .action(async (content: string, options) => {
      const context = await open('required');
      const id = await context.storeContent(content, {
        bucketName: options.bucket,
        bucketDomain: options.domain,
        metadata: { source: 'cli', tags: options.tags ?? [] },
        ...(options.user ? { userId: options.user } : {}),
        summarize: options.summarize,
        preferredTier: options.tier as StorageTier,
      });
      await context.flush();
      session.out(`Content stored with ID: ${id}`);
    });

  program
    .command('retrieve')
    .description('Retrieve content that matches a query')
    .argument('<query>', 'Query to search for', nonEmpty)
    .option('-b, --bucket <name>', 'Only buckets with this name', nonEmpty)
    .option('-d, --domain <domain>', 'Only buckets in this domain', nonEmpty)
    .option('-n, --max-results <number>', 'Maximum number of results', integer(1), 5)
    .option('-s, --min-score <number>', 'Minimum similarity score (0-1)', score, 0.7)
    .action(async (query: string, options) => printResults(session, await open('required'), query, options));

  program
    .command('summarize')
    .description('Summarize text without storing it')
    .argument('<text>', 'Text to summarize', nonEmpty)
    .option('-l, --levels <number>', 'Levels of detail (1-3), from the briefest up', integer(1, 3), 1)
    .action(async (text: string, options) => printSummaries(session, await open('required'), text, options.levels));

  program
    .command('stats')
    .description('Show memory usage statistics')
    .action(async () => printStats(session, await open('unused')));

  program
    .command('alerts')
    .description('Check memory usage now and show the resulting alerts')
    .action(async () => printAlerts(session, await open('unused')));

  withFilters(program.command('list').description('List stored memories'))
    .option('--include-expired', 'Include memories past their expiry date')
    .option('--include-deleted', 'Include the markers left by deleted memories')
    .action(async (options) => {
      printMemories(session, await open('unused'), {
        ...memoryQuery(options),
        includeExpired: options.includeExpired,
        includeDeleted: options.includeDeleted,
      });
    });

  for (const { name, done, description } of [
    { name: 'redact', done: 'Redacted', description: 'Permanently erase the content of matching memories, keeping a marker' },
    { name: 'delete', done: 'Deleted', description: 'Permanently delete matching memories, keeping only a deletion marker' },
  ] as const) {
    withFilters(program.command(name).description(`${description} (needs a filter and --yes)`))
      .option('-r, --reason <text>', 'Reason recorded with the operation', nonEmpty)
      .option('--override-legal-hold', 'Also erase memories that are on legal hold')
      .option('-y, --yes', 'Confirm: this cannot be undone')
      .action(async (options) => {
        if (!hasFilter(options)) {
          throw new Error('Say which memories: use --user, --domain, --bucket, --tags or --sensitivity.');
        }
        // An erasure must also reach what ordinary listings hide.
        const query: MemoryQuery = { ...memoryQuery(options), includeExpired: true };
        const context = await open('unused');
        if (!options.yes) {
          const { chunks, profileMemories, userProfiles } = context.listMemories(query);
          const matches = chunks.length + profileMemories.length + userProfiles.length;
          throw new Error(`This would ${name} ${count(matches, 'memory')} for good. Add --yes to confirm.`);
        }
        const settings = { overrideLegalHold: Boolean(options.overrideLegalHold) };
        const result = name === 'redact'
          ? context.redactMemories(query, options.reason, settings)
          : context.deleteMemories(query, options.reason, settings);
        // Claim it only once it is on disk.
        await context.flush();
        session.out(`${done} ${count(result.changed, 'memory')} (${result.matched} matched).`);
        if (result.held) {
          throw new Error(`${count(result.held, 'memory')} on legal hold left untouched; see --override-legal-hold.`);
        }
      });
  }

  program
    .command('backup')
    .description('Create a backup')
    .option('-o, --output <dir>', 'Directory that holds the backups (default: backups/ in the data directory)', nonEmpty)
    .option('--max-backups <number>', 'Remove the oldest backups beyond this number', integer(1))
    .action(async (options) => {
      const context = await open('unused');
      const backup = await session.finish('backup', () => context.createBackup({
        ...(options.output ? { backupPath: resolveDirectory(options.output) } : {}),
        maxBackups: options.maxBackups,
      }));
      session.out(`Backup created: ${backup.id}`);
      const missing = backup.stats.missingChunkCount;
      if (missing > 0) session.note(`Warning: the backup lacks ${count(missing, 'memory')} whose files are missing.`);
    });

  program
    .command('backups')
    .description('List the available backups')
    .option('--from <dir>', 'Directory that holds the backups', nonEmpty)
    .action(async (options) => {
      const context = await session.openUnloaded(program.opts(), 'unused');
      const backups = await context.listBackups(options.from ? resolveDirectory(options.from) : undefined);
      session.out(`${count(backups.length, 'backup')} found.`);
      for (const backup of backups) session.out(`  ${printable(backup.id)}  ${printable(backup.timestamp)}`);
    });

  program
    .command('restore')
    .description('Restore a backup (the most recent one by default)')
    .argument('[backup-id]', 'Backup to restore, as shown by "backups"', nonEmpty)
    .option('--from <dir>', 'Directory that holds the backups', nonEmpty)
    .option('--overwrite', 'Replace the data that is already there')
    .option('--storage <dir>', 'Where to put the memories, if that is outside the data directory', nonEmpty)
    .action(async (backupId: string | undefined, options) => {
      // A store that is too damaged to load is a reason to restore it.
      const context = await session.openUnloaded(program.opts(), 'unused');
      const backupPath = options.from ? resolveDirectory(options.from) : undefined;
      const chosen = backupId ?? (await context.findLatestBackup(backupPath)).id;
      const storage = options.storage && resolveDirectory(options.storage);
      const standard = path.join(session.basePath, 'storage');
      if (storage && await pathExists(standard) && await realPath(storage) !== await realPath(standard)) {
        throw new Error(`Memories are read from ${standard} as long as it exists. Leave out --storage, or move that folder away first.`);
      }
      const restored = await session.finish('restore', () => context.recoverFromBackup({
        backupId: chosen,
        ...(backupPath ? { backupPath } : {}),
        overwriteExisting: Boolean(options.overwrite),
        ...(storage ? { localStoragePath: storage } : {}),
      }).catch((error: unknown) => {
        if (error instanceof Error && error.message.includes('pass localStoragePath')) {
          throw new Error(error.message.replace('pass localStoragePath', 'use --storage <dir>'), { cause: error });
        }
        if (error instanceof Error && error.message.includes(', or name another one in localStoragePaths')) {
          throw new Error(error.message.replace(', or name another one in localStoragePaths', ''), { cause: error });
        }
        if (error instanceof Error && error.message.includes('overwriteExisting')) {
          throw new Error('There is already data here. Use --overwrite to replace it.', { cause: error });
        }
        throw error;
      }));
      if (!restored) throw new Error('The backup could not be restored.');
      session.out(`Backup restored: ${printable(chosen)}`);
    });

  withFilters(program.command('export').description('Export memories to a file'))
    .argument('<file>', 'File to write: .json, .jsonl or .csv, optionally followed by .gz', nonEmpty)
    .option('-f, --format <format>', 'json, jsonl or csv (default: from the file name)', (raw) => {
      if (!['json', 'jsonl', 'csv'].includes(raw)) throw new InvalidArgumentError('Expected json, jsonl or csv.');
      return raw as ExportFormatName;
    })
    .option('-c, --compress', 'Compress with gzip; adds .gz to the file name')
    .option('--no-embeddings', 'Leave out embeddings')
    .option('--no-summaries', 'Leave out summaries')
    .action(async (file: string, options) => {
      const target = exportTarget(file, options);
      const context = await open('unused');
      // exportMemories is the governed read: it records what was disclosed.
      const { chunks, profileMemories, userProfiles } = context.exportMemories(memoryQuery(options));
      const result = await session.finish('export', () => context.exportChunks(chunks, {
        ...target,
        includeEmbeddings: options.embeddings,
        includeSummaries: options.summaries,
      }));
      session.out(`Exported ${count(result.count, 'chunk')} to ${result.path}`);
      const profiles = profileMemories.length + userProfiles.length;
      if (profiles > 0) session.note(`Not included: ${count(profiles, 'profile memory')}; the file formats hold chunks only.`);
      // Whether the filters would have matched them is unknown.
      const unreadable = context.getUnhealthyChunks().length;
      if (unreadable > 0) throw new Error(`The export may be incomplete: ${count(unreadable, 'memory')} could not be read.`);
    });

  program
    .command('import')
    .description('Import chunks from an exported file')
    .argument('<file>', 'File to read', nonEmpty)
    .option('-b, --bucket <name>', 'Bucket to import into', nonEmpty)
    .option('-d, --domain <domain>', 'Domain of that bucket', nonEmpty)
    .option('--embed', 'Create the missing embeddings (needs an OpenAI API key)')
    .action(async (file: string, options) => {
      const context = await open(options.embed ? 'required' : 'unused');
      const result = await context.importChunks({
        inputPath: path.resolve(file),
        bucketName: options.bucket,
        bucketDomain: options.domain,
        generateEmbeddings: options.embed,
      });
      await context.flush();
      session.out(`Imported ${result.succeeded} of ${count(result.total, 'chunk')} (${result.failed} failed, ${result.skipped} skipped).`);
      for (const { index, reason } of result.skippedInvalidChunks) {
        session.note(`  Skipped record ${index + 1}: ${printable(reason)}`);
      }
      for (const error of result.errors) session.note(`  ${messageOf(error)}`);
      // Skipping what is already stored is fine; importing nothing at all is not.
      if (result.failed > 0) throw new Error('Some chunks were not imported.');
      if (result.total > 0 && result.succeeded === 0) throw new Error('Nothing was imported.');
    });

  program
    .command('verify')
    .description('Verify the signed receipts of governance operations')
    .action(async () => {
      const context = await open('unused');
      const result = context.verifyGovernanceReceipts();
      if (!result.valid) {
        throw new Error(`The receipt chain is broken at receipt ${result.brokenIndex + 1} of ${result.count}.`);
      }
      session.out(`${count(result.count, 'governance receipt')} verified.`);
    });

  program
    .command('interactive')
    .alias('i')
    .description('Read commands one per line, from the terminal or a pipe')
    .action(async () => runInteractive(session, await open('optional')));

  return program;
}

/**
 * Run the command line and return its exit code. Pending writes are saved
 * before it returns, including after a failure or a signal.
 *
 * @param args - Arguments without the executable and script names
 */
export async function runCli(args: string[], deps: CliDependencies): Promise<number> {
  const session = new CliSession(deps);
  const program = buildProgram(deps, session);
  if (args.length === 0) {
    program.outputHelp();
    return 0;
  }

  let interruptedBy: InterruptSignal | undefined;
  const close = async (exitCode: number): Promise<number> => {
    try {
      await session.close();
      return exitCode;
    } catch (error) {
      session.note(`Error: not everything was saved: ${messageOf(error)}`);
      return exitCode || 1;
    }
  };
  const interrupted = new Promise<number>((resolve) => {
    session.interrupt = (signal) => {
      interruptedBy ??= signal;
      resolve(close(SIGNAL_EXIT_CODES[signal]));
    };
  });
  const listeners = (Object.keys(SIGNAL_EXIT_CODES) as InterruptSignal[]).map((signal) => {
    // Once only: a second signal ends a process that is stuck while saving.
    const listener = () => session.interrupt(signal);
    deps.signals?.once(signal, listener);
    return { signal, listener };
  });

  const run = async (): Promise<number> => {
    try {
      await program.parseAsync(args, { from: 'user' });
    } catch (error) {
      if (interruptedBy) return interrupted;
      // Commander has already printed its own errors.
      if (!(error instanceof CommanderError)) session.note(`Error: ${messageOf(error)}`);
      return close(error instanceof CommanderError ? error.exitCode : 1);
    }
    return interruptedBy ? interrupted : close(0);
  };

  try {
    return await Promise.race([run(), interrupted]);
  } finally {
    for (const { signal, listener } of listeners) deps.signals?.off(signal, listener);
  }
}
