import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Response } from 'express';
import { map, type Observable } from 'rxjs';

/**
 * A request that succeeds with nothing to say is answered "204 No Content", never "200" or "201" with an empty
 * body: a client that reads the reply as JSON fails on an empty body ("Unexpected end of JSON input"), and a saved
 * action looks like an error to the person who made it. Answers a handler wrote itself are left alone.
 */
@Injectable()
export class EmptyReplyInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      map((data) => {
        if (data === undefined || data === null) {
          const res = ctx.switchToHttp().getResponse<Response>();
          if (!res.headersSent && (res.statusCode === 200 || res.statusCode === 201))
            res.status(204);
        }
        return data;
      }),
    );
  }
}
