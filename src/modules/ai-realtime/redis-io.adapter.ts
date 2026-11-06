import { INestApplicationContext, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { ServerOptions } from 'socket.io';

import { parseAllowedOrigins } from '../../config/cors-origins';
import {
  WS_REJECT_MESSAGE,
  WsRejectionLog,
  evaluateWsHandshake,
  sanitizeForLog,
} from './ws-handshake-admission';

/**
 * Socket.IO adapter backed by Redis pub/sub (`@socket.io/redis-adapter`) so the
 * realtime gateway scales horizontally — an event emitted on one API instance
 * reaches sockets connected to every other instance. Reuses the SAME `REDIS_URL`
 * as the BullMQ subsystem. Soft: if Redis can't be reached (or no URL), it logs
 * and falls back to the default in-memory adapter, so the app still boots.
 *
 * PERF-INFRA-003 Stage B (production-readiness validation pass) — transport
 * restriction under process-level clustering. The Redis adapter above solves
 * cross-worker EVENT delivery (broadcast/emit), but not cross-worker SESSION
 * affinity: Engine.io's HTTP long-polling transport keeps its per-session
 * handshake state in the ONE worker process that accepted the original
 * handshake, and every subsequent poll must land back on that exact worker.
 * Node's `cluster` module (`cluster-bootstrap.ts`) has no such affinity — each
 * new HTTP request is distributed to an arbitrary worker — so a polling
 * client's second request can land on a worker that has never heard of its
 * session and reject it (measured: `infra003-crossprocess-transport-probe.js`).
 * A persistent WebSocket connection has no such problem: once the upgrade
 * handshake completes on worker W, the OS-level TCP socket is already owned by
 * W and every subsequent frame flows over that same connection — no further
 * HTTP dispatch/routing occurs, so no worker affinity is required.
 *
<<<<<<< HEAD
 * Rather than introduce sticky-session routing (Railway's ingress does not
=======
 * Rather than introduce sticky-session routing (this deployment does not configure ALB stickiness and does not
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
 * provide it, and this project makes a point of never assuming external
 * infrastructure it hasn't verified — see cluster-bootstrap.ts), the smaller
 * and strictly safer fix is to stop offering the transport that needs
 * affinity, but ONLY once clustering is actually active: single-process
 * deployments (the default, `API_CLUSTER_WORKERS<=1`) keep full
 * polling+websocket compatibility, byte-identical to before this change.
<<<<<<< HEAD
=======
 *
 * CSWSH — handshake admission. `createIOServer` is the one place every gateway,
 * namespace and transport passes through (Nest's `IoAdapter.create` routes all
 * of them here), so it is where the `Origin` / Fetch Metadata policy in
 * `ws-handshake-admission.ts` is installed, as engine.io's `allowRequest`. That
 * hook runs on the HANDSHAKE — the first polling GET or the WebSocket upgrade —
 * before a session, a namespace or `handleConnection` exists, so a refused
 * origin costs nothing beyond the header check. It does not run per event, and
 * it never touches the database or Redis.
 *
 * The gateway's `cors` option is NOT that protection and is left as it was: it
 * only shapes the polling transport's response headers. See the policy file for
 * why cookie configuration alone must not be relied on.
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
 */
export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger('RedisIoAdapter');
  private adapterConstructor?: ReturnType<typeof createAdapter>;

  constructor(private readonly app: INestApplicationContext) {
    super(app);
  }

  /** Mirrors cluster-bootstrap.ts's own `API_CLUSTER_WORKERS` parsing exactly. */
  private isClustered(): boolean {
    const requested = Number(process.env.API_CLUSTER_WORKERS ?? 1);
    const numWorkers = Number.isFinite(requested)
      ? Math.max(1, Math.floor(requested))
      : 1;
    return numWorkers > 1;
  }

  async connectToRedis(): Promise<void> {
    const config = this.app.get(ConfigService);
    const url = config.get<string>('REDIS_URL');
    if (!url) {
      this.logger.warn(
        'REDIS_URL not set — realtime gateway uses the in-memory adapter (single instance).',
      );
      return;
    }
    try {
      const pubClient = new Redis(url, {
        lazyConnect: true,
        maxRetriesPerRequest: null,
        connectionName: 'socketio:pub',
      });
      const subClient = pubClient.duplicate({ connectionName: 'socketio:sub' });
      // An ioredis client with no 'error' listener throws an unhandled 'error'
      // event on a later socket error (not just at connect time), which can
      // crash the whole process — these were previously unguarded.
      pubClient.on('error', (err) =>
        this.logger.warn(`Redis pub client error (non-fatal): ${err.message}`),
      );
      subClient.on('error', (err) =>
        this.logger.warn(`Redis sub client error (non-fatal): ${err.message}`),
      );
      await pubClient.connect();
      await subClient.connect();
      this.adapterConstructor = createAdapter(pubClient, subClient);
      this.logger.log(
        'Realtime gateway Redis adapter connected (horizontal scaling enabled).',
      );
    } catch (err) {
      this.logger.warn(
        `Redis adapter unavailable (${(err as Error)?.message}) — in-memory fallback.`,
      );
    }
  }

  /**
   * Builds the engine.io `allowRequest` hook. The allow-list is read from the
   * same `FRONTEND_ORIGIN` variable, through the same parser, as REST CORS and
   * the gateway's `cors` option — deliberately not a second list — and is
   * resolved once, here, so the per-handshake cost is a `Set` lookup.
   *
   * A pre-existing `allowRequest` (none is configured today) is honoured AFTER
   * ours, so nothing added later can loosen this policy by accident.
   */
  private buildAllowRequest(
    downstream?: ServerOptions['allowRequest'],
  ): NonNullable<ServerOptions['allowRequest']> {
    const allowedOrigins = parseAllowedOrigins(process.env.FRONTEND_ORIGIN);
    const allowed = new Set(allowedOrigins);
    const rejections = new WsRejectionLog();

    // Same reasoning as main.ts's CORS line: an allow-list that matches no real
    // origin fails silently for the client and loudly nowhere, so the effective
    // value is stated once at boot. Origins are public by definition.
    this.logger.log(
      `WebSocket origin allow-list: ${allowedOrigins.join(', ')}`,
    );

    return (req, callback) => {
      const verdict = evaluateWsHandshake(req.headers, allowed);
      if (!verdict.allowed) {
        const quiet = rejections.shouldLog(verdict.reason);
        if (quiet) {
          // Origin only — never the Cookie, Authorization or any token. The
          // value is attacker-controlled, so it is bounded and printable-only.
          this.logger.warn(
            `Refused WebSocket handshake: ${verdict.reason} ` +
              `(origin=${sanitizeForLog(req.headers.origin)}` +
              `${quiet.suppressed ? `; ${quiet.suppressed} similar suppressed` : ''})`,
          );
        }
        callback(WS_REJECT_MESSAGE[verdict.reason], false);
        return;
      }
      if (downstream) {
        downstream(req, callback);
        return;
      }
      callback(null, true);
    };
  }

  createIOServer(port: number, options?: ServerOptions): unknown {
<<<<<<< HEAD
    let effectiveOptions = options;
    if (this.isClustered()) {
      effectiveOptions = {
        ...options,
        transports: ['websocket'],
      } as ServerOptions;
=======
    let effectiveOptions: Partial<ServerOptions> = { ...options };
    effectiveOptions.allowRequest = this.buildAllowRequest(
      effectiveOptions.allowRequest,
    );
    if (this.isClustered()) {
      effectiveOptions = {
        ...effectiveOptions,
        transports: ['websocket'],
      };
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
      this.logger.warn(
        'API_CLUSTER_WORKERS > 1 — restricting Socket.IO to the websocket ' +
          'transport only (HTTP long-polling requires per-worker session ' +
          'affinity this deployment does not provide). A client whose ' +
          'websocket upgrade genuinely fails gets a clean, immediate ' +
          'connection error instead of a silent mid-session break.',
      );
    }
<<<<<<< HEAD
    const server = super.createIOServer(port, effectiveOptions);
=======
    const server = super.createIOServer(
      port,
      effectiveOptions as ServerOptions,
    );
>>>>>>> 6bbb9575aa18b9a6a9665091f6f4795eebd4bda4
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }
}
