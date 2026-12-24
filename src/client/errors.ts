/** What a tool returns instead of data. `code` is stable; `message` is written for the calling agent. */
export interface RdxErrorBody {
  code: string;
  message: string;
  status?: number;
  [extra: string]: unknown;
}

export class RdxError extends Error {
  readonly body: RdxErrorBody;

  constructor(code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RdxError';
    this.body = { code, message, ...extra };
  }
}
