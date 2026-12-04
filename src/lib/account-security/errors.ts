import 'server-only';

export class AccountSecurityError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = 'INVALID_SECURITY_REQUEST',
  ) {
    super(message);
    this.name = 'AccountSecurityError';
  }
}

/** A definite refusal can be restarted; an uncertain write must first be reconciled. */
export class AccountSecurityUpstreamError extends AccountSecurityError {
  constructor(
    public definitive: boolean,
    status = 503,
  ) {
    super(
      definitive
        ? 'The account service could not accept this change. Check the details and start again.'
        : 'The account service could not confirm the result. Check its status before trying again.',
      status,
      definitive ? 'CHANGE_REJECTED' : 'RESULT_UNCERTAIN',
    );
  }
}
