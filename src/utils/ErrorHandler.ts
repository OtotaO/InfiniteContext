/**
 * Error handling for InfiniteContext: typed errors, a process-wide handler
 * that logs and notifies listeners, and a wrapper for async functions.
 *
 * Importing this module has no side effects. Errors are logged to stderr;
 * nothing is written to disk until `errorHandler.configure({ logDirectory })`
 * is called. Memories are private and must stay erasable, so log entries never
 * contain call arguments, memory content or credentials.
 */

import fs from 'fs';
import path from 'path';
import { types } from 'util';
import { definedProps } from '../core/ChunkUtils.js';
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from './FileUtils.js';

export interface InfiniteContextErrorOptions {
  code: string;
  details?: Record<string, unknown>;
  recoverable?: boolean;
  cause?: unknown;
}

export class InfiniteContextError extends Error {
  public code: string;
  public details?: Record<string, unknown>;
  public recoverable: boolean;
  public timestamp: string;

  constructor(message: string, options: InfiniteContextErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = this.constructor.name;
    this.code = options.code;
    this.details = options.details;
    this.recoverable = options.recoverable ?? false;
    this.timestamp = new Date().toISOString();
  }
}

type OptionalCodeOptions = Partial<InfiniteContextErrorOptions>;

export class StorageError extends InfiniteContextError {
  constructor(message: string, options: OptionalCodeOptions = {}) {
    super(message, { ...options, code: options.code || 'STORAGE_ERROR' });
  }
}

export class VectorStoreError extends InfiniteContextError {
  constructor(message: string, options: OptionalCodeOptions = {}) {
    super(message, { ...options, code: options.code || 'VECTOR_STORE_ERROR' });
  }
}

export class EmbeddingError extends InfiniteContextError {
  constructor(message: string, options: OptionalCodeOptions = {}) {
    super(message, { ...options, code: options.code || 'EMBEDDING_ERROR' });
  }
}

export class SummarizationError extends InfiniteContextError {
  constructor(message: string, options: OptionalCodeOptions = {}) {
    super(message, { ...options, code: options.code || 'SUMMARIZATION_ERROR' });
  }
}

export class ConfigurationError extends InfiniteContextError {
  constructor(message: string, options: OptionalCodeOptions = {}) {
    super(message, { ...options, code: options.code || 'CONFIGURATION_ERROR' });
  }
}

export const ErrorCodes = {
  // Storage errors
  STORAGE_PROVIDER_NOT_FOUND: 'STORAGE_PROVIDER_NOT_FOUND',
  STORAGE_PROVIDER_CONNECTION_FAILED: 'STORAGE_PROVIDER_CONNECTION_FAILED',
  STORAGE_PROVIDER_DISCONNECTED: 'STORAGE_PROVIDER_DISCONNECTED',
  STORAGE_QUOTA_EXCEEDED: 'STORAGE_QUOTA_EXCEEDED',
  STORAGE_WRITE_FAILED: 'STORAGE_WRITE_FAILED',
  STORAGE_READ_FAILED: 'STORAGE_READ_FAILED',
  STORAGE_DELETE_FAILED: 'STORAGE_DELETE_FAILED',
  
  // Vector store errors
  VECTOR_STORE_INITIALIZATION_FAILED: 'VECTOR_STORE_INITIALIZATION_FAILED',
  VECTOR_STORE_ADD_FAILED: 'VECTOR_STORE_ADD_FAILED',
  VECTOR_STORE_SEARCH_FAILED: 'VECTOR_STORE_SEARCH_FAILED',
  VECTOR_STORE_DIMENSION_MISMATCH: 'VECTOR_STORE_DIMENSION_MISMATCH',
  
  // Embedding errors
  EMBEDDING_GENERATION_FAILED: 'EMBEDDING_GENERATION_FAILED',
  EMBEDDING_MODEL_NOT_FOUND: 'EMBEDDING_MODEL_NOT_FOUND',
  EMBEDDING_API_ERROR: 'EMBEDDING_API_ERROR',
  
  // Summarization errors
  SUMMARIZATION_FAILED: 'SUMMARIZATION_FAILED',
  SUMMARIZATION_MODEL_NOT_FOUND: 'SUMMARIZATION_MODEL_NOT_FOUND',
  SUMMARIZATION_API_ERROR: 'SUMMARIZATION_API_ERROR',
  
  // Configuration errors
  CONFIGURATION_INVALID: 'CONFIGURATION_INVALID',
  CONFIGURATION_MISSING: 'CONFIGURATION_MISSING',
  
  // General errors
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
  OPERATION_TIMEOUT: 'OPERATION_TIMEOUT',
  OPERATION_ABORTED: 'OPERATION_ABORTED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
};

/** Whether a value is an Error, including one created in another realm. */
function isError(value: unknown): value is Error {
  return value instanceof Error || types.isNativeError(value);
}

const OMITTED = '[omitted]';
const MAX_DEPTH = 6;
const MAX_ENTRIES = 50;
const MAX_STRING_LENGTH = 2_000;
const MAX_STACK_LENGTH = 8_000;
/** Longer all-number arrays are treated as embeddings. */
const MAX_NUMBER_ARRAY = 16;

/** Keys that hold memory content, call arguments or raw requests (normalised). */
const PRIVATE_KEYS = new Set([
  'args', 'arguments', 'body', 'chunk', 'chunks', 'config', 'content', 'contents', 'data', 'embedding',
  'embeddings', 'episodetext', 'evidence', 'extractedmemory', 'headers', 'input', 'memory', 'memories',
  'messages', 'metadata', 'output', 'profile', 'prompt', 'query', 'queryvector', 'request', 'response',
  'summaries', 'summary', 'text', 'userprofileattributes', 'value', 'vector',
]);
const SECRET_KEY = /password|passphrase|secret|token|apikey|authorization|credential|cookie|privatekey/;

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}... [truncated]` : text;
}

function isPrivateKey(key: string, value: unknown): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
  // A numeric "maxTokens" is a setting, not a secret.
  return PRIVATE_KEYS.has(normalized) || (typeof value !== 'number' && SECRET_KEY.test(normalized));
}

/**
 * Convert arbitrary error details into plain JSON-safe data: errors keep their
 * message, code and cause, private keys and vectors are dropped, cycles and
 * oversized values are cut.
 */
function sanitize(value: unknown, depth = 0, ancestors: readonly object[] = []): unknown {
  switch (typeof value) {
    case 'string':
      return truncate(value, MAX_STRING_LENGTH);
    case 'number':
    case 'boolean':
    case 'undefined':
      return value;
    case 'bigint':
      return value.toString();
    case 'function':
    case 'symbol':
      return `[${typeof value}]`;
  }
  if (value === null) return null;
  const object = value as object;
  if (ancestors.includes(object)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[nested]';
  const nested = (entry: unknown) => sanitize(entry, depth + 1, [...ancestors, object]);

  if (isError(object)) {
    // Only known fields: HTTP client errors also carry requests with credentials.
    const { name, message, stack, cause } = object;
    const { code, details } = object as Partial<InfiniteContextError>;
    return definedProps({
      name,
      message: truncate(String(message), MAX_STRING_LENGTH),
      code: typeof code === 'string' || typeof code === 'number' ? code : undefined,
      details: details === undefined ? undefined : nested(details),
      cause: cause === undefined ? undefined : nested(cause),
      stack: typeof stack === 'string' ? truncate(stack, MAX_STACK_LENGTH) : undefined,
    });
  }
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? 'Invalid Date' : object.toISOString();
  if (ArrayBuffer.isView(object)) return `[${object.constructor.name} of ${object.byteLength} bytes]`;
  if (object instanceof Map || object instanceof Set) return `[${object.constructor.name} of ${object.size} entries]`;
  if (Array.isArray(object)) {
    if (object.length > MAX_NUMBER_ARRAY && object.every(entry => typeof entry === 'number')) {
      return `[${object.length} numbers]`;
    }
    const kept: unknown[] = object.slice(0, MAX_ENTRIES).map(nested);
    return object.length > MAX_ENTRIES ? [...kept, `[${object.length - MAX_ENTRIES} more]`] : kept;
  }
  return Object.fromEntries(
    Object.entries(object)
      .slice(0, MAX_ENTRIES)
      .map(([key, entry]) => [key, isPrivateKey(key, entry) ? OMITTED : nested(entry)])
  );
}

export type LogLevel = 'silent' | 'error' | 'warn';

export interface ErrorHandlerConfig {
  /** Directory for `error.log` and its rotations. No files are written without it. */
  logDirectory?: string;
  /** `error` logs unrecoverable errors only; `warn` (default) adds recoverable ones. */
  level?: LogLevel;
  /** Whether to log to stderr. Defaults to true. */
  console?: boolean;
}

const LOG_FILE = 'error.log';
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_ROTATED_LOGS = 4;

function writeStderr(line: string): void {
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // Nowhere left to report to.
  }
}

/** Process-wide error handler. Use the exported `errorHandler` instance. */
export class ErrorHandler {
  private static instance?: ErrorHandler;
  private errorListeners: Array<(error: InfiniteContextError) => void> = [];
  private logDirectory?: string;
  private level: LogLevel = 'warn';
  private console = true;
  private fileFailureReported = false;

  private constructor() {}

  public static getInstance(): ErrorHandler {
    return (ErrorHandler.instance ??= new ErrorHandler());
  }

  /**
   * Change where errors are logged. Omitted options keep their current value.
   *
   * @throws ConfigurationError when the log directory cannot be written; the
   * previous configuration then stays in effect
   */
  public configure(config: ErrorHandlerConfig): void {
    if (config.logDirectory !== undefined) {
      const directory = path.resolve(config.logDirectory);
      try {
        fs.mkdirSync(directory, { recursive: true, mode: PRIVATE_DIR_MODE });
        const logPath = path.join(directory, LOG_FILE);
        fs.closeSync(fs.openSync(logPath, 'a', PRIVATE_FILE_MODE));
        fs.chmodSync(logPath, PRIVATE_FILE_MODE);
      } catch (error) {
        throw new ConfigurationError(`Cannot write logs to ${directory}`, {
          code: ErrorCodes.CONFIGURATION_INVALID,
          cause: error,
        });
      }
      this.logDirectory = directory;
      this.fileFailureReported = false;
    }
    this.level = config.level ?? this.level;
    this.console = config.console ?? this.console;
  }

  /**
   * Stop logging to files, so the log directory can be removed. Entries are
   * written synchronously: nothing is pending and no handle stays open.
   */
  public async close(): Promise<void> {
    this.logDirectory = undefined;
  }

  /**
   * Log an error and notify listeners. Never throws, whatever was thrown at it.
   *
   * @param error - The error (or other rejection value) to handle
   * @param context - Extra details; merged into an InfiniteContextError
   * @returns Whether the error is marked recoverable
   */
  public handleError(error: unknown, context?: Record<string, unknown>): boolean {
    const converted = this.record(error, context);
    this.notifyListeners(converted);
    return converted.recoverable;
  }

  public addErrorListener(listener: (error: InfiniteContextError) => void): void {
    this.errorListeners.push(listener);
  }

  /** @returns Whether the listener was registered */
  public removeErrorListener(listener: (error: InfiniteContextError) => void): boolean {
    const index = this.errorListeners.indexOf(listener);
    if (index < 0) return false;
    this.errorListeners.splice(index, 1);
    return true;
  }

  /** Convert and log anything that was thrown. */
  private record(error: unknown, context?: Record<string, unknown>): InfiniteContextError {
    try {
      const converted = this.convertError(error, context);
      this.logError(converted);
      return converted;
    } catch {
      // A proxy, or an error with throwing getters.
      const converted = new InfiniteContextError('An error that cannot be read was thrown', {
        code: ErrorCodes.UNKNOWN_ERROR,
        details: context,
        cause: error,
      });
      this.logError(converted);
      return converted;
    }
  }

  private convertError(error: unknown, context?: Record<string, unknown>): InfiniteContextError {
    if (error instanceof InfiniteContextError) {
      if (!context) return error;
      const details = { ...error.details, ...context };
      try {
        error.details = details;
        return error;
      } catch {
        // A frozen error stays as it is: report one that inherits all the rest.
        return Object.create(error, { details: { value: details, enumerable: true } }) as InfiniteContextError;
      }
    }
    const message = isError(error)
      ? error.message
      : typeof error === 'string' ? error : `Non-error value thrown: ${error === null ? 'null' : typeof error}`;
    return new InfiniteContextError(message, {
      code: ErrorCodes.UNKNOWN_ERROR,
      details: context && { ...context },
      cause: error,
    });
  }

  private logError(error: InfiniteContextError): void {
    const level = error.recoverable ? 'warn' : 'error';
    if (this.level === 'silent' || (this.level === 'error' && level === 'warn')) return;
    if (!this.console && !this.logDirectory) return;

    let entry: Record<string, unknown>;
    try {
      entry = { timestamp: error.timestamp, level, ...(sanitize(error) as Record<string, unknown>) };
    } catch {
      // A throwing getter or proxy in the details must not hide the error itself.
      entry = { timestamp: error.timestamp, level, name: error.name, code: error.code, message: error.message };
    }
    if (this.console) {
      const { name, code, message, details } = entry;
      writeStderr(`infinite-context ${level}: ${name} [${code}] ${message}${details ? ` ${JSON.stringify(details)}` : ''}`);
    }
    this.appendToFile(`${JSON.stringify(entry)}\n`);
  }

  private appendToFile(line: string): void {
    if (!this.logDirectory) return;
    const logPath = path.join(this.logDirectory, LOG_FILE);
    try {
      const size = fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
      if (size > 0 && size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
        this.rotate(logPath);
      }
      fs.appendFileSync(logPath, line, { mode: PRIVATE_FILE_MODE });
      this.fileFailureReported = false;
    } catch (failure) {
      // Logging must never break the operation being reported.
      if (!this.fileFailureReported) {
        this.fileFailureReported = true;
        writeStderr(`infinite-context: cannot write ${logPath}: ${isError(failure) ? failure.message : 'unknown error'}`);
      }
    }
  }

  private rotate(logPath: string): void {
    const rotated = (index: number) => (index === 0 ? logPath : `${logPath}.${index}`);
    for (let index = MAX_ROTATED_LOGS - 1; index >= 0; index--) {
      if (fs.existsSync(rotated(index))) {
        fs.renameSync(rotated(index), rotated(index + 1));
      }
    }
  }

  private notifyListeners(error: InfiniteContextError): void {
    const report = (failure: unknown) => void this.record(failure, { source: 'error listener' });
    for (const listener of [...this.errorListeners]) {
      try {
        // A listener may be async; its rejection must not go unhandled.
        const result: unknown = listener(error);
        if (types.isPromise(result)) result.catch(report);
      } catch (failure) {
        report(failure);
      }
    }
  }
}

/** The process-wide error handler. */
export const errorHandler = ErrorHandler.getInstance();

/**
 * Wrap a function so that failures are logged, then rethrown unchanged.
 *
 * The log names the function and how many arguments it got, never the arguments.
 */
export function withErrorHandling<This, Args extends unknown[], Result>(
  fn: (this: This, ...args: Args) => Result,
  context?: Record<string, unknown>
): (this: This, ...args: Args) => Promise<Awaited<Result>> {
  return async function (this: This, ...args: Args): Promise<Awaited<Result>> {
    try {
      return await fn.apply(this, args);
    } catch (error) {
      errorHandler.handleError(error, { functionName: fn.name, argumentCount: args.length, ...context });
      throw error;
    }
  };
}
