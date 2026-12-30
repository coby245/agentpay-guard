export function redactSecrets(text) {
  return String(text).replace(/S[A-Z2-7]{55}/g, '[redacted]');
}

export class CliError extends Error {
  constructor(message, { exitCode = 1, code = null, hint = null, details = null, cause } = {}) {
    super(redactSecrets(message), { cause });
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.code = typeof code === 'string' ? redactSecrets(code) : code;
    this.hint = typeof hint === 'string' ? redactSecrets(hint) : hint;
    this.details = details;
  }
}

export const usage = (message) => new CliError(message, { exitCode: 2 });
export const refused = (message, opts) => new CliError(message, { ...opts, exitCode: 3 });
export const uncertain = (message, opts) => new CliError(message, { ...opts, exitCode: 4 });

export function shopConnectionError(error) {
  if (error?.code !== 'ECONNREFUSED' && error?.cause?.code !== 'ECONNREFUSED') return null;
  return new CliError('The shop refused the connection.', {
    code: 'ECONNREFUSED', hint: 'Check the address and port, and make sure the shop is running.',
  });
}
