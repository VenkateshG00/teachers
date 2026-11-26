/**
 * The per-request context handed to every route handler.
 *
 * `principal` is non-null for every route registered on the authenticated router,
 * because the dispatcher in worker/index.ts resolves it before dispatch. A handler
 * therefore never has to remember to check authentication — forgetting is not
 * possible, because the only way to be called is through that path.
 */

import type { Config, Env } from './env.js';
import type { Logger } from './log.js';
import type { Principal } from './auth.js';

export interface PublicContext {
  readonly request: Request;
  readonly url: URL;
  readonly env: Env;
  readonly config: Config;
  readonly log: Logger;
  readonly requestId: string;
  readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface AuthedContext extends PublicContext {
  readonly principal: Principal;
}
