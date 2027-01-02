/** A safe, user-facing failure: only `status` and `code` reach the browser. */
export class LanError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
