import { createOperation, executeTransaction, TransactionStatus } from '../../src/utils/TransactionManager.js';

describe('executeTransaction', () => {
  it('returns all results when every operation succeeds', async () => {
    const result = await executeTransaction([1, 2].map(n => createOperation(`op ${n}`, async () => n, async () => {})));
    expect(result).toEqual({ status: TransactionStatus.COMMITTED, results: [1, 2] });
  });

  it('rolls back in reverse order, including the operation that failed halfway', async () => {
    const effects: string[] = [];
    const operation = (name: string, fails = false) => createOperation(
      name,
      async () => {
        effects.push(name);
        if (fails) throw new Error('boom');
      },
      async () => {
        effects.splice(effects.indexOf(name), 1);
        order.push(name);
      }
    );
    const order: string[] = [];
    const result = await executeTransaction([operation('a'), operation('b', true), operation('c')]);
    expect(result.status).toBe(TransactionStatus.ROLLED_BACK);
    expect(result.error?.message).toBe('boom');
    expect(result.rollbackErrors).toBeUndefined();
    expect(effects).toEqual([]);
    expect(order).toEqual(['b', 'a']);
  });

  it('reports rollback failures and still attempts the remaining rollbacks', async () => {
    let undone = false;
    const result = await executeTransaction([
      createOperation('first', async () => {}, async () => { undone = true; }),
      createOperation('second', async () => {}, async () => { throw new Error('stuck'); }),
      createOperation('third', async () => { throw 'plain string'; }, async () => {}),
    ]);
    expect(result.status).toBe(TransactionStatus.ROLLBACK_FAILED);
    expect(result.error?.message).toBe('plain string');
    expect(result.rollbackErrors).toEqual([{ description: 'second', error: new Error('stuck') }]);
    expect(undone).toBe(true);
  });
});
