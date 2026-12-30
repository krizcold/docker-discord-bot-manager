/**
 * What the two apps' error handlers log and answer. An error of the body parser carries the body and quotes a piece of
 * it, so it is replaced by a RequestBodyError, which holds no part of the request.
 */

/** The largest JSON body of every route on the local socket but those of LARGE_BODIES (fsWriteBody.ts). */
export const JSON_BODY_LIMIT_KB = 100;

function bodySentence(type: string, status: number): string {
  if (type === 'entity.too.large') return `The request body is over ${JSON_BODY_LIMIT_KB} KB. Nothing was changed.`;
  if (type === 'entity.parse.failed') return 'The request body is not valid JSON. Nothing was changed.';
  if (status === 415) return 'The character set or the compression of the request body is not supported. Nothing was changed.';
  return 'The request body could not be read. Nothing was changed.';
}

export class RequestBodyError extends Error {
  readonly type: string;
  readonly status: number;

  constructor(parserError: unknown) {
    const { type, code, status } = parserError as { type?: string; code?: string; status?: number };
    const kind = type ?? code ?? 'unknown';
    super(bodySentence(kind, status ?? 400));
    this.name = 'RequestBodyError';
    this.type = kind;
    this.status = status ?? 400;
  }
}

/** An error's name, message and stack, without its other properties, which can hold a request's body or headers. */
export function errorTrace(err: unknown): string {
  if (!(err instanceof Error)) return typeof err === 'string' ? err : 'a thrown value that is not an error';
  const head = `${err.name}: ${err.message}`;
  const stack = err.stack ?? '';
  return stack.includes(head) ? stack : `${head}\n${stack}`;
}

export const REQUEST_FAILED = 'The manager failed while answering this request';

/** The text of a 500 answer. Express quotes the part of the address it could not decode in its error's message. */
export function failureAnswer(err: unknown): string {
  if (err instanceof URIError && (err as { status?: number }).status === 400) return 'The address of the request could not be decoded. Nothing was changed.';
  return err instanceof Error ? err.message : REQUEST_FAILED;
}
