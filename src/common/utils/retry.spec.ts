import { isTransientError, retryWithBackoff } from './retry';

describe('retry utility', () => {
  describe('isTransientError', () => {
    it('should treat ECONNRESET as transient', () => {
      expect(isTransientError({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(true);
    });

    it('should treat ETIMEDOUT as transient', () => {
      expect(isTransientError({ code: 'ETIMEDOUT', message: 'timeout' })).toBe(true);
    });

    it('should treat PROTOCOL_CONNECTION_LOST as transient', () => {
      expect(isTransientError({ code: 'PROTOCOL_CONNECTION_LOST', message: 'Connection lost: The server closed the connection.' })).toBe(true);
    });

    it('should treat pg "Connection terminated unexpectedly" as transient', () => {
      expect(isTransientError({ message: 'Connection terminated unexpectedly' })).toBe(true);
    });

    it('should NOT treat a syntax error as transient', () => {
      expect(isTransientError({ code: 'ER_PARSE_ERROR', message: 'You have an error in your SQL syntax' })).toBe(false);
    });

    it('should NOT treat a duplicate-object error as transient', () => {
      expect(isTransientError({ code: 'ER_DUP_FIELDNAME', message: "Duplicate column name 'foo'" })).toBe(false);
    });

    it('should NOT treat a constraint violation as transient', () => {
      expect(isTransientError({ code: '23505', message: 'duplicate key value violates unique constraint' })).toBe(false);
    });

    it('should handle null/undefined gracefully', () => {
      expect(isTransientError(null)).toBe(false);
      expect(isTransientError(undefined)).toBe(false);
    });
  });

  describe('retryWithBackoff', () => {
    it('should return the result immediately on success without retrying', async () => {
      const fn = jest.fn().mockResolvedValue('ok');
      const result = await retryWithBackoff(fn, { baseDelayMs: 1 });
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('should retry on a transient error and eventually succeed', async () => {
      const fn = jest.fn()
        .mockRejectedValueOnce({ code: 'ECONNRESET', message: 'socket hang up' })
        .mockResolvedValueOnce('ok');

      const result = await retryWithBackoff(fn, { baseDelayMs: 1, maxAttempts: 3 });
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('should give up after maxAttempts and rethrow the last transient error', async () => {
      const err = { code: 'ETIMEDOUT', message: 'timeout' };
      const fn = jest.fn().mockRejectedValue(err);

      await expect(retryWithBackoff(fn, { baseDelayMs: 1, maxAttempts: 3 })).rejects.toEqual(err);
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should NOT retry a non-transient (e.g. syntax) error — fail immediately', async () => {
      const err = { code: 'ER_PARSE_ERROR', message: 'syntax error' };
      const fn = jest.fn().mockRejectedValue(err);

      await expect(retryWithBackoff(fn, { baseDelayMs: 1, maxAttempts: 5 })).rejects.toEqual(err);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('should honor a custom shouldRetry predicate', async () => {
      const err = new Error('custom-retryable');
      const fn = jest.fn().mockRejectedValueOnce(err).mockResolvedValueOnce('ok');

      const result = await retryWithBackoff(fn, {
        baseDelayMs: 1,
        shouldRetry: (e) => e.message === 'custom-retryable',
      });
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });
});
