/**
 * All-or-nothing execution of a list of operations: when one fails, everything
 * already done is rolled back, and rollback failures are reported to the caller.
 */

export enum TransactionStatus {
  PENDING = 'pending',
  COMMITTED = 'committed',
  /** An operation failed and every side effect was undone. */
  ROLLED_BACK = 'rolled_back',
  /** An operation failed and at least one rollback failed too: the state is inconsistent. */
  ROLLBACK_FAILED = 'rollback_failed',
}

export interface TransactionOperation<T = unknown> {
  execute: () => Promise<T>;
  /**
   * Undo the operation. Also called for the operation that failed, which may
   * have done all, part or none of its work, so it must tolerate all three.
   */
  rollback: () => Promise<void>;
  description: string;
}

export interface RollbackFailure {
  /** Description of the operation that could not be rolled back. */
  description: string;
  error: Error;
}

export interface TransactionResult<T = unknown> {
  status: TransactionStatus;
  /** Results of the operations that completed (and were undone unless committed). */
  results: T[];
  /** The error that made the transaction fail. */
  error?: Error;
  /** Present when the status is `ROLLBACK_FAILED`. */
  rollbackErrors?: RollbackFailure[];
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Transaction manager for atomic operations
 */
export class TransactionManager {
  private static instance: TransactionManager;

  private constructor() {
    // Private constructor to enforce singleton pattern
  }

  public static getInstance(): TransactionManager {
    if (!TransactionManager.instance) {
      TransactionManager.instance = new TransactionManager();
    }
    return TransactionManager.instance;
  }

  /**
   * Execute operations in order. On failure, the failing operation and all
   * completed ones are rolled back in reverse order; every rollback is
   * attempted even if another one fails.
   *
   * @param operations - The operations to execute
   * @returns The transaction result; this method does not throw
   */
  public async executeTransaction<T = unknown>(operations: TransactionOperation<T>[]): Promise<TransactionResult<T>> {
    const results: T[] = [];
    const started: TransactionOperation<T>[] = [];

    try {
      for (const operation of operations) {
        started.push(operation);
        results.push(await operation.execute());
      }
      return { status: TransactionStatus.COMMITTED, results };
    } catch (error) {
      const rollbackErrors: RollbackFailure[] = [];
      for (const operation of started.reverse()) {
        try {
          await operation.rollback();
        } catch (rollbackError) {
          rollbackErrors.push({ description: operation.description, error: toError(rollbackError) });
        }
      }
      return rollbackErrors.length > 0
        ? { status: TransactionStatus.ROLLBACK_FAILED, results, error: toError(error), rollbackErrors }
        : { status: TransactionStatus.ROLLED_BACK, results, error: toError(error) };
    }
  }

  /**
   * Create a transaction operation
   *
   * @param description - Description of the operation
   * @param execute - Function to execute the operation
   * @param rollback - Function to undo the operation; see {@link TransactionOperation.rollback}
   * @returns The transaction operation
   */
  public createOperation<T = unknown>(
    description: string,
    execute: () => Promise<T>,
    rollback: () => Promise<void>
  ): TransactionOperation<T> {
    return { execute, rollback, description };
  }
}

// Export the singleton instance
export const transactionManager = TransactionManager.getInstance();

/** Create a transaction operation. See {@link TransactionManager.createOperation}. */
export function createOperation<T = unknown>(
  description: string,
  execute: () => Promise<T>,
  rollback: () => Promise<void>
): TransactionOperation<T> {
  return transactionManager.createOperation(description, execute, rollback);
}

/** Execute operations as one transaction. See {@link TransactionManager.executeTransaction}. */
export function executeTransaction<T = unknown>(
  operations: TransactionOperation<T>[]
): Promise<TransactionResult<T>> {
  return transactionManager.executeTransaction(operations);
}
