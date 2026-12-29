import type { ErrorRequestHandler, Express, Request, Response } from 'express';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { errorPayload, type ErrorPayload } from '../errors.js';

/** Programs read JSON, and those at /mcp JSON-RPC. Express would answer with a page that has the stack and the folders of this computer. */
function answer(req: Request, res: Response, status: number, payload: ErrorPayload): void {
  const rpc = req.originalUrl.split('?', 1)[0] === '/mcp';
  res.status(status).json(rpc ? { jsonrpc: '2.0', id: null, error: { code: status === 400 ? -32700 : -32000, message: payload.error, data: payload } } : payload);
}

/** What no route took, and what one failed with. Goes after all routes. */
export function answerFailures(app: Express): void {
  app.use(['/api', '/mcp'], (req, res) => {
    answer(req, res, 404, { error: `Waymark ${runtimeBuildInfo().version} has no ${req.method} ${req.originalUrl.split('?', 1)[0]}.`, code: 'UNSUPPORTED' });
  });
  const failed: ErrorRequestHandler = (error, req, res, next) => {
    if (res.headersSent) { next(error); return; }  // the connection ends, so nobody takes a part for the whole
    const status = Number(error?.status) || 500, payload = errorPayload(error);
    if (error?.type === 'entity.parse.failed') payload.error = `The body is not valid JSON: ${payload.error}`;
    if (status < 500) payload.code = 'USAGE'; else console.error(error);
    answer(req, res, status, payload);
  };
  app.use(failed);
}
