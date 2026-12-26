export type TokenPaceErrorCode =
  /** One request needs more than a whole window allows, so it could never run. */
  | 'too_large'
  /** The `budget` is used up. */
  | 'budget'
  /** `maxQueue` requests are already waiting. */
  | 'queue_full'
  /** `close()` was called. */
  | 'closed'
  /** One attempt ran longer than `timeoutMs`. */
  | 'timeout';

export class TokenPaceError extends Error {
  override name = 'TokenPaceError';
  constructor(
    readonly code: TokenPaceErrorCode,
    message: string,
  ) {
    super(message);
  }
}
