import { Logger } from '@nestjs/common';
import type { Response } from 'express';
import { pipeline, type Readable } from 'stream';

const logger = new Logger('StreamToResponse');

/**
 * Sends a storage object stream to an HTTP response.
 *
 * Replaces a bare `body.pipe(res)`: `.pipe()` attaches no error handler, so an S3 read that fails
 * after the headers were sent (connection reset, throttling, a deleted object) emits an unhandled
 * `error` event. The process-level handler treats that as fatal and restarts the worker process
 * (audit finding F-48), and two of the three callers are anonymous routes.
 *
 * `pipeline` instead:
 *  - tears the response down on a source error (the client sees a failed transfer, nothing leaks),
 *  - aborts the upstream S3 read when the client disconnects early (no leaked sockets),
 *  - reports the failure once, at warn level, without the object key.
 */
export function streamToResponse(
  body: NodeJS.ReadableStream,
  res: Response,
): void {
  pipeline(body as Readable, res, (err) => {
    if (!err) return;
    // A client that goes away mid-download is routine, not worth a log line.
    if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      logger.warn(`Object stream aborted: ${err.message}`);
    }
    if (!res.destroyed) res.destroy();
  });
}
