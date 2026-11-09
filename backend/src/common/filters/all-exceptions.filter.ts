import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

/**
 * Matches absolute filesystem paths that must never reach a client:
 * Windows drives (C:\…), and common unix roots (/home, /srv, /var, /root,
 * /app, /Users, /tmp, /opt). Replaced with a neutral marker — error
 * messages keep their business meaning ("File not found") without
 * disclosing the server's directory layout (security assessment: local
 * file system paths disclosed in error responses).
 */
const PATH_PATTERN =
  /(?:[A-Za-z]:\\[^\s"'<>]*|\/(?:home|srv|var|root|app|Users|opt|tmp|etc|usr)\/[^\s"'<>]*)/g;

/** Keys that carry raw server internals (driver errors, stacks, SQL). */
const STRIP_KEYS = new Set([
  'stack',
  'detail',
  'driverError',
  'query',
  'parameters',
  'internalError',
]);

/**
 * Global catch-all exception filter (OWASP A05 – Security Misconfiguration).
 *
 * Two properties matter:
 * 1. UNHANDLED errors (TypeORM QueryFailedError, fs ENOENT, programming
 *    bugs, …) never reach the client with their raw message. Driver errors
 *    embed SQL, constraint details ("Key (phone)=(+880…) already exists")
 *    and values — i.e. the exact personal data (names, phones, addresses)
 *    the security assessment found disclosed in error responses. They get a
 *    generic 500 here; the real cause is logged server-side only.
 * 2. KNOWN HttpExceptions keep their status and business message, but any
 *    filesystem path or internal key that slipped into the payload is
 *    scrubbed. This holds in EVERY environment — the sanitisation does not
 *    depend on APP_ENV being configured correctly.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      res.status(status).json(this.sanitize(exception.getResponse()));
      return;
    }

    // Unhandled / unknown error: full detail stays in the server log only.
    this.logger.error(
      `Unhandled error on ${req?.method ?? '?'} ${req?.originalUrl ?? req?.url ?? '?'}`,
      exception instanceof Error ? exception.stack : String(exception),
    );

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      // Generic by design: the real message may contain SQL, filesystem
      // paths or personal data (driver constraint details embed values).
      message: 'Internal server error',
    });
  }

  /** Scrub paths and internal-only keys from an outgoing error payload. */
  private sanitize(response: string | object): Record<string, unknown> {
    const body: Record<string, unknown> =
      typeof response === 'string'
        ? { message: response }
        : { ...response };

    for (const key of Object.keys(body)) {
      if (STRIP_KEYS.has(key)) {
        delete body[key];
        continue;
      }
      const value = body[key];
      if (typeof value === 'string') {
        body[key] = value.replace(PATH_PATTERN, '[path]');
      } else if (Array.isArray(value)) {
        body[key] = value.map((v) =>
          typeof v === 'string' ? v.replace(PATH_PATTERN, '[path]') : v,
        );
      }
    }
    return body;
  }
}
