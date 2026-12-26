import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import {
  ConfigurationError,
  ErrorCodes,
  InfiniteContextError,
  StorageError,
  errorHandler,
  withErrorHandling,
} from '../../src/utils/ErrorHandler.js';

const SECRET = 'PRIVATE fictional memory text';

describe('ErrorHandler', () => {
  let dir: string;
  let logFile: string;
  let stderr: string;
  let write: jest.SpyInstance;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ic-errors-'));
    logFile = path.join(dir, 'logs', 'error.log');
    stderr = '';
    write = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    });
    errorHandler.configure({ logDirectory: path.dirname(logFile), console: true, level: 'warn' });
  });

  afterEach(async () => {
    await errorHandler.close();
    write.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  const lastEntry = async () => JSON.parse((await readFile(logFile, 'utf-8')).trim().split('\n').pop()!);

  it('can be imported when the home directory is unusable, and writes no files by default', () => {
    jest.isolateModules(() => {
      jest.doMock('os', () => ({ ...jest.requireActual('os'), homedir: () => '/dev/null/home' }));
       
      const fresh = require('../../src/utils/ErrorHandler') as typeof import('../../src/utils/ErrorHandler.js');
      fresh.errorHandler.handleError(new Error('still works'));
      jest.dontMock('os');
    });
    expect(stderr).toContain('still works');
    expect(stderr).not.toContain('cannot write');
  });

  it('keeps log files private, including one that already existed', async () => {
    await errorHandler.close();
    await writeFile(logFile, '', { mode: 0o644 });
    errorHandler.configure({ logDirectory: path.dirname(logFile) });
    errorHandler.handleError(new Error('boom'));
    expect((await stat(logFile)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(logFile))).mode & 0o777).toBe(0o700);
    expect((await lastEntry()).message).toBe('boom');
  });

  it('refuses an unusable log directory and keeps the previous one', async () => {
    const file = path.join(dir, 'file');
    await writeFile(file, '');
    expect(() => errorHandler.configure({ logDirectory: path.join(file, 'logs') })).toThrow(ConfigurationError);
    errorHandler.handleError(new Error('still logged'));
    expect((await lastEntry()).message).toBe('still logged');
  });

  it('stops writing files after close', async () => {
    errorHandler.handleError(new Error('before'));
    await errorHandler.close();
    errorHandler.handleError(new Error('after'));
    expect(await readFile(logFile, 'utf-8')).not.toContain('after');
    expect(stderr).toContain('after');
  });

  it('rotates a full log file', async () => {
    await writeFile(logFile, Buffer.alloc(5 * 1024 * 1024, 'x'));
    errorHandler.handleError(new Error('fresh file'));
    expect((await readdir(path.dirname(logFile))).sort()).toEqual(['error.log', 'error.log.1']);
    expect((await lastEntry()).message).toBe('fresh file');
  });

  it('survives a log directory that disappears', async () => {
    await rm(path.dirname(logFile), { recursive: true });
    expect(errorHandler.handleError(new Error('one'))).toBe(false);
    errorHandler.handleError(new Error('two'));
    expect(stderr.match(/cannot write/g)).toHaveLength(1);
  });

  it('honours the level and console settings', () => {
    errorHandler.configure({ level: 'error' });
    errorHandler.handleError(new StorageError('minor', { recoverable: true }));
    errorHandler.handleError(new StorageError('major', {}));
    errorHandler.configure({ console: false });
    errorHandler.handleError(new StorageError('quiet'));
    expect(stderr).toContain('major');
    expect(stderr).not.toMatch(/minor|quiet/);
  });

  it('never logs private values or credentials from details', async () => {
    const httpError = Object.assign(new Error('Request failed'), {
      code: 'ENOSPC',
      config: { headers: { Authorization: SECRET } },
    });
    const circular: Record<string, unknown> = { ok: 1 };
    circular.self = circular;
    errorHandler.handleError(new StorageError('Write failed', {
      details: {
        path: '/some/file',
        content: SECRET,
        nested: { prompt: SECRET, output: [SECRET], arguments: [SECRET], refresh_token: SECRET, maxTokens: 7 },
        embedding: [0.98765, 0.2],
        coordinates: Array.from({ length: 64 }, () => 0.98765),
        size: 5n,
        circular,
        error: httpError,
      },
    }));
    const text = await readFile(logFile, 'utf-8');
    expect(text).not.toContain(SECRET);
    expect(stderr).not.toContain(SECRET);
    expect(text).not.toContain('0.98765');
    expect((await lastEntry()).details).toMatchObject({
      path: '/some/file',
      nested: { maxTokens: 7 },
      size: '5',
      circular: { ok: 1, self: '[circular]' },
      error: { name: 'Error', message: 'Request failed', code: 'ENOSPC', stack: expect.any(String) },
    });
  });

  it('accepts anything that can be thrown', () => {
    const seen: InfiniteContextError[] = [];
    const listener = (error: InfiniteContextError) => void seen.push(error);
    errorHandler.addErrorListener(listener);
    const hostile = { get boom() { throw new Error('getter'); } };
    for (const value of [undefined, null, 'text', 42, {}]) {
      expect(errorHandler.handleError(value)).toBe(false);
    }
    expect(errorHandler.handleError(new StorageError('details', { details: { hostile } }))).toBe(false);
    expect(errorHandler.removeErrorListener(listener)).toBe(true);
    expect(errorHandler.removeErrorListener(listener)).toBe(false);
    expect(seen).toHaveLength(6);
    expect(seen[0].code).toBe(ErrorCodes.UNKNOWN_ERROR);
    expect(seen[2].message).toBe('text');
  });

  it('accepts errors that cannot be changed or read', async () => {
    const seen: InfiniteContextError[] = [];
    const listener = (error: InfiniteContextError) => void seen.push(error);
    errorHandler.addErrorListener(listener);
    const frozen = Object.freeze(new StorageError('frozen', { code: 'FROZEN', recoverable: true, details: { path: '/a' } }));
    expect(errorHandler.handleError(frozen, { step: 'save' })).toBe(true);
    expect(frozen.details).toEqual({ path: '/a' });
    expect(await lastEntry()).toMatchObject({
      name: 'StorageError', message: 'frozen', code: 'FROZEN', stack: expect.any(String), details: { path: '/a', step: 'save' },
    });
    expect(seen[0]).toBeInstanceOf(StorageError);

    const { proxy, revoke } = Proxy.revocable(new Error('gone'), {});
    revoke();
    const unreadable = [Error, StorageError].map((Kind) =>
      Object.defineProperty(new Kind('hidden'), 'message', { get() { throw new Error('getter'); } }));
    for (const error of [...unreadable, proxy]) {
      expect(errorHandler.handleError(error, { step: 'save' })).toBe(false);
      expect(await lastEntry()).toMatchObject({ code: ErrorCodes.UNKNOWN_ERROR, message: 'An error that cannot be read was thrown' });
      expect(seen.at(-1)!.details).toEqual({ step: 'save' });
    }
    errorHandler.removeErrorListener(listener);

    const failing = () => { throw unreadable[0]; };
    errorHandler.addErrorListener(failing);
    expect(errorHandler.handleError(new Error('original'))).toBe(false);
    errorHandler.removeErrorListener(failing);
  });

  it('contains failing listeners, sync and async', async () => {
    const failing = [
      () => { throw new Error('sync listener'); },
      async () => { throw new Error('async listener'); },
    ];
    failing.forEach(listener => errorHandler.addErrorListener(listener));
    expect(errorHandler.handleError(new Error('original'))).toBe(false);
    await new Promise(resolve => setImmediate(resolve));
    failing.forEach(listener => errorHandler.removeErrorListener(listener));
    expect(stderr).toContain('sync listener');
    expect(stderr).toContain('async listener');
  });

  describe('withErrorHandling', () => {
    it('passes results and `this` through', async () => {
      const length: Promise<number> = withErrorHandling(async (text: string) => text.length)('abc');
      expect(await length).toBe(3);
      const counter = { step: 2, add: withErrorHandling(async function (this: { step: number }, n: number) { return this.step + n; }) };
      expect(await counter.add(3)).toBe(5);
    });

    it('rethrows a frozen error unchanged', async () => {
      const failure = Object.freeze(new StorageError('frozen'));
      await expect(withErrorHandling(() => { throw failure; })()).rejects.toBe(failure);
    });

    it('rethrows recoverable errors too, without logging the arguments', async () => {
      const failure = new StorageError('nope', { recoverable: true });
      const wrapped = withErrorHandling(async function remember(text: string): Promise<string> {
        if (text) throw failure;
        return text;
      });
      await expect(wrapped(SECRET)).rejects.toBe(failure);
      expect(await readFile(logFile, 'utf-8')).not.toContain(SECRET);
      expect((await lastEntry()).details).toEqual({ functionName: 'remember', argumentCount: 1 });
    });
  });
});
