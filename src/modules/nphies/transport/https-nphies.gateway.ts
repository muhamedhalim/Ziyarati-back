import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';

import { Logger } from '@nestjs/common';

import {
  NphiesClientCredential,
  NphiesGatewayProvider,
  NphiesTransmitRequest,
  NphiesTransmitResult,
  NphiesTransportRefusedError,
} from './nphies-gateway.provider.interface';

export interface HttpsGatewaySettings {
  environment: 'oba' | 'production';
  /** From per-environment configuration; never a code constant (G-1). */
  baseUrl: string | null;
  /** Trust anchors for the NPHIES server certificate. Absent: the platform roots. Real bundle: MISS-06. */
  caBundlePem?: string | null;
  /** Optional egress proxy (HTTP CONNECT). TLS stays end to end (T064, R-16, OD-10). */
  egressProxyUrl?: string | null;
  /** Defensive cap on a response body. */
  maxResponseBytes?: number;
}

const DEFAULT_MAX_RESPONSE_BYTES = 25 * 1024 * 1024;

/** A TLS agent that tunnels through an HTTP CONNECT proxy and never falls back to a direct connection. */
class ConnectProxyAgent extends https.Agent {
  constructor(
    private readonly proxy: URL,
    options: https.AgentOptions,
  ) {
    super(options);
  }

  // The documented async form of `createConnection` (node:https Agent); typed loosely on purpose.
  createConnection(
    options: tls.ConnectionOptions & { host?: string; port?: number },
    callback: (err: Error | null, socket?: any) => void,
  ): any {
    const target = `${options.host}:${options.port ?? 443}`;
    const headers: Record<string, string> = { Host: target };
    if (this.proxy.username) {
      const cred = `${decodeURIComponent(this.proxy.username)}:${decodeURIComponent(this.proxy.password)}`;
      headers['Proxy-Authorization'] =
        `Basic ${Buffer.from(cred).toString('base64')}`;
    }
    const connect = http.request({
      host: this.proxy.hostname,
      port: this.proxy.port ? Number(this.proxy.port) : 80,
      method: 'CONNECT',
      path: target,
      headers,
    });
    connect.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        callback(
          Object.assign(new Error('proxy refused CONNECT'), {
            code: `PROXY_${res.statusCode}`,
          }),
        );
        return;
      }
      const secure = tls.connect({
        ...options,
        socket,
        servername: options.servername ?? options.host,
      });
      callback(null, secure);
    });
    connect.once('error', (err) => callback(err));
    connect.end();
  }
}

/**
 * HTTPS gateway with mutual TLS (spec 020, tasks T060, T064). Production only: `oba` refuses to transmit
 * until NPHIES confirms the OBA transport and identity mode (T063). The body is the exact stored bytes; it
 * is never altered or logged. A transmit that cannot even attempt a connection throws
 * `NphiesTransportRefusedError` and opens no socket.
 */
export class HttpsNphiesGateway implements NphiesGatewayProvider {
  readonly environment: 'oba' | 'production';
  private readonly logger = new Logger('HttpsNphiesGateway');

  constructor(private readonly settings: HttpsGatewaySettings) {
    this.environment = settings.environment;
  }

  /** Refusals that need no socket (G-1, G-2, G-3, T063). */
  assertReady(credential: NphiesClientCredential | undefined): void {
    this.preflight(credential);
  }

  private preflight(cred: NphiesClientCredential | undefined): URL {
    // The OBA mode is not built until NPHIES confirms it (T063, OQ-NET-02, OQ-ID-01, MISS-07).
    if (this.environment === 'oba')
      throw new NphiesTransportRefusedError('OBA_MODE_NOT_CONFIRMED');
    if (!cred) throw new NphiesTransportRefusedError('NO_USABLE_CREDENTIAL');
    if (cred.environment !== this.environment)
      throw new NphiesTransportRefusedError('ENVIRONMENT_MISMATCH');
    const base = this.settings.baseUrl;
    if (!base) throw new NphiesTransportRefusedError('URL_NOT_CONFIGURED');
    let baseUrl: URL;
    try {
      baseUrl = new URL(base.endsWith('/') ? base : `${base}/`);
    } catch {
      throw new NphiesTransportRefusedError('URL_NOT_CONFIGURED');
    }
    if (baseUrl.protocol !== 'https:')
      throw new NphiesTransportRefusedError('INSECURE_URL');
    return new URL('$process-message', baseUrl);
  }

  async transmit(req: NphiesTransmitRequest): Promise<NphiesTransmitResult> {
    const cred = req.credential as NphiesClientCredential;
    const target = this.preflight(req.credential);

    const agentOptions: https.AgentOptions = {
      cert: cred.certificatePem,
      key: cred.privateKeyPem,
      ...(this.settings.caBundlePem ? { ca: this.settings.caBundlePem } : {}),
      rejectUnauthorized: true,
      keepAlive: false,
    };
    const proxyRaw = this.settings.egressProxyUrl;
    let agent: https.Agent;
    if (proxyRaw) {
      const proxy = new URL(proxyRaw);
      if (proxy.protocol !== 'http:') {
        throw new NphiesTransportRefusedError(
          'INSECURE_URL',
          'proxy must be an http: CONNECT endpoint',
        );
      }
      agent = new ConnectProxyAgent(proxy, agentOptions);
    } else {
      agent = new https.Agent(agentOptions);
    }

    const started = Date.now();
    const max = this.settings.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

    const result = await new Promise<NphiesTransmitResult>((resolve) => {
      let settled = false;
      const done = (r: NphiesTransmitResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        request.destroy();
        done({
          kind: 'NO_RESPONSE',
          reason: 'TIMEOUT',
          elapsedMs: Date.now() - started,
        });
      }, req.timeoutMs);

      const request = https.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          method: 'POST',
          agent,
          // G-8: only the media type is assumed. Any other NPHIES header is UNKNOWN (MISS-07).
          headers: {
            'Content-Type': 'application/fhir+json',
            'Content-Length': String(req.body.length),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > max) {
              request.destroy();
              done({
                kind: 'NO_RESPONSE',
                reason: 'CONNECTION',
                elapsedMs: Date.now() - started,
                errorCode: 'RESPONSE_TOO_LARGE',
              });
              return;
            }
            chunks.push(c);
          });
          res.on('end', () =>
            done({
              kind: 'HTTP',
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks),
              elapsedMs: Date.now() - started,
            }),
          );
          res.on('error', (e: NodeJS.ErrnoException) =>
            done({
              kind: 'NO_RESPONSE',
              reason: 'CONNECTION',
              elapsedMs: Date.now() - started,
              errorCode: e.code ?? 'RESPONSE_ERROR',
            }),
          );
        },
      );
      request.on('error', (e: NodeJS.ErrnoException) =>
        done({
          kind: 'NO_RESPONSE',
          reason: 'CONNECTION',
          elapsedMs: Date.now() - started,
          errorCode: e.code ?? 'CONNECTION_ERROR',
        }),
      );
      request.end(req.body);
    });

    agent.destroy();
    // G-7: ids, fingerprint, kind, status and elapsed time only.
    this.logger.log(
      JSON.stringify({
        messageId: req.messageId,
        correlationId: req.correlationId,
        fingerprint: cred.fingerprintSha256,
        kind: result.kind,
        status: result.kind === 'HTTP' ? result.status : undefined,
        elapsedMs: result.elapsedMs,
      }),
    );
    return result;
  }
}
