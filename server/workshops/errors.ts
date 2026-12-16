/**
 * TD-WMS Phase 1 — Safe Domain Error Types
 *
 * All errors returned to clients carry explicit HTTP status codes,
 * machine-readable codes, and user-safe messages — never SQL errors,
 * stack traces, filesystem paths, or other participants' PII.
 */

export class WorkshopDomainError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly fieldErrors?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string>
  ) {
    super(message);
    this.name = 'WorkshopDomainError';
    this.statusCode = statusCode;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

export function isPgErrorCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === code);
}

export function getPgConstraintName(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  return (err as { constraint?: string }).constraint;
}
