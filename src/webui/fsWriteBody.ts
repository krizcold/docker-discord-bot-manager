/**
 * The JSON bodies of the local socket. Every route takes up to JSON_BODY_LIMIT_KB; the ones in LARGE_BODIES carry whole
 * files and take 2 MB through largeJsonBody, the one way to take more.
 */

import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import { JSON_BODY_LIMIT_KB, RequestBodyError } from './requestErrors';

/** The routes that the default parser passes by. Each of them has to run largeJsonBody itself. */
export const LARGE_BODIES: ReadonlyArray<{ method: string; address: string }> = [
  { method: 'PUT', address: '/api/bots/:id/fs/write' },
  { method: 'POST', address: '/api/bots/add' },
  { method: 'POST', address: '/api/bots/:id/changes' },
  { method: 'POST', address: '/api/bots/:id/changes/check' },
];

// As Express matches a route: without regard to capitals, and with or without a slash at the end.
const passedBy = LARGE_BODIES.map(({ method, address }) => ({ method, address: new RegExp(`^${address.replace(/:\w+/g, '[^/]+')}/?$`, 'i') }));

/** The JSON parser for every route but those of LARGE_BODIES. Its errors go on as a RequestBodyError. */
export function jsonBodies(): RequestHandler {
  const parse = express.json({ limit: JSON_BODY_LIMIT_KB * 1024 });
  return (req: Request, res: Response, next: NextFunction) => {
    if (passedBy.some(({ method, address }) => req.method === method && address.test(req.path))) { next(); return; }
    parse(req, res, (err?: unknown) => (err ? next(new RequestBodyError(err)) : next()));
  };
}

// The Files editor saves a file of up to 1 MB, and JSON takes two bytes for a line end or a quote.
// Of any content type: one that the parser passes by reaches the route as {}, which a save takes for a request of its own.
const parseLarge = express.json({ limit: '2mb', type: () => true });

/** The parser of a route in LARGE_BODIES. It answers its errors with the route's own two sentences and hands none on, since they carry the body. */
export function largeJsonBody({ tooLarge, damaged }: { tooLarge: string; damaged: string }): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    parseLarge(req, res, (err?: unknown) => {
      if (!err) { next(); return; }
      const large = (err as { type?: string }).type === 'entity.too.large';
      res.status(large ? 413 : 400).json({ success: false, error: large ? tooLarge : damaged });
    });
  };
}

export const fsWriteBody = largeJsonBody({
  tooLarge: 'Too large to save here (over 1 MB); the file was not changed',
  damaged: 'The save request was not valid JSON; the file was not changed',
});
