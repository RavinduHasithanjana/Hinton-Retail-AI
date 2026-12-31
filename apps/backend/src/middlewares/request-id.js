import { randomUUID } from 'node:crypto';

/** Attaches a request id (X-Request-Id) to every request and response. */
export function requestId() {
  return (req, res, next) => {
    const incoming = req.get('x-request-id');
    const id =
      typeof incoming === 'string' && incoming.length > 0 && incoming.length <= 64
        ? incoming
        : randomUUID();
    req.requestId = id;
    res.setHeader('X-Request-Id', id);
    next();
  };
}
