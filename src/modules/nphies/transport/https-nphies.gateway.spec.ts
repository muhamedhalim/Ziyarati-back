import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import { AddressInfo } from 'node:net';

import {
  createThrowawayPki,
  ThrowawayPki,
} from './__test-utils__/throwaway-certs';
import { HttpsNphiesGateway } from './https-nphies.gateway';
import {
  NphiesClientCredential,
  NphiesTransportRefusedError,
} from './nphies-gateway.provider.interface';

const BODY = Buffer.from(
  '{"resourceType":"Bundle","synthetic":"SYNTH-BODY-MARKER"}',
);

describe('HttpsNphiesGateway (T060, T064, T069)', () => {
  let pki: ThrowawayPki;
  const servers: Array<{ close: () => void }> = [];

  beforeAll(() => {
    pki = createThrowawayPki();
  });
  afterEach(() => {
    while (servers.length) servers.pop()!.close();
  });

  const credential = (
    env: 'oba' | 'production' = 'production',
  ): NphiesClientCredential => ({
    environment: env,
    certificatePem: pki.client.certPem,
    privateKeyPem: pki.client.keyPem,
    fingerprintSha256: pki.client.fingerprintSha256,
  });

  interface Seen {
    count: number;
    peer: string[];
    paths: string[];
    contentTypes: string[];
    bodies: Buffer[];
  }

  async function startServer(
    opts: {
      useUntrusted?: boolean;
      delayMs?: number;
      respond?: (res: http.ServerResponse) => void;
    } = {},
  ): Promise<{ port: number; seen: Seen }> {
    const seen: Seen = {
      count: 0,
      peer: [],
      paths: [],
      contentTypes: [],
      bodies: [],
    };
    const id = opts.useUntrusted ? pki.untrustedServer : pki.server;
    const server = https.createServer(
      {
        cert: id.certPem,
        key: id.keyPem,
        ca: pki.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          seen.count += 1;
          seen.peer.push(
            (req.socket as any).getPeerCertificate().fingerprint256,
          );
          seen.paths.push(req.url ?? '');
          seen.contentTypes.push(String(req.headers['content-type']));
          seen.bodies.push(Buffer.concat(chunks));
          const reply = () => {
            if (opts.respond) return opts.respond(res);
            res.statusCode = 200;
            res.end('{"resourceType":"Bundle","synthetic":"reply"}');
          };
          if (opts.delayMs) setTimeout(reply, opts.delayMs);
          else reply();
        });
      },
    );
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push({ close: () => server.close() });
    return { port: (server.address() as AddressInfo).port, seen };
  }

  const gateway = (port: number, extra: Record<string, unknown> = {}) =>
    new HttpsNphiesGateway({
      environment: 'production',
      baseUrl: `https://localhost:${port}/base`,
      caBundlePem: pki.caCertPem,
      ...extra,
    });

  const send = (gw: HttpsNphiesGateway, over: Record<string, unknown> = {}) =>
    gw.transmit({
      messageId: 'm1',
      correlationId: 'c1',
      body: BODY,
      credential: credential(),
      timeoutMs: 3000,
      ...over,
    });

  it('presents the client certificate and posts the exact bytes to $process-message', async () => {
    const { port, seen } = await startServer();
    const r = await send(gateway(port));
    expect(r.kind).toBe('HTTP');
    expect(seen.count).toBe(1);
    expect(seen.paths[0]).toBe('/base/$process-message');
    expect(seen.contentTypes[0]).toBe('application/fhir+json');
    expect(seen.bodies[0].equals(BODY)).toBe(true);
    const expected = pki.client.fingerprintSha256
      .match(/../g)!
      .join(':')
      .toUpperCase();
    expect(seen.peer[0]).toBe(expected);
  });

  it('the handshake fails without a client certificate', async () => {
    const { port, seen } = await startServer();
    const outcome = await new Promise<string>((resolve) => {
      const req = https.request(
        {
          host: '127.0.0.1',
          port,
          servername: 'localhost',
          method: 'POST',
          ca: pki.caCertPem,
          rejectUnauthorized: true,
        },
        () => resolve('responded'),
      );
      req.on('error', () => resolve('failed'));
      req.end('x');
    });
    expect(outcome).toBe('failed');
    expect(seen.count).toBe(0);
  });

  it('rejects an untrusted server certificate and sends nothing', async () => {
    const { port, seen } = await startServer({ useUntrusted: true });
    const r = await send(gateway(port));
    expect(r).toMatchObject({ kind: 'NO_RESPONSE', reason: 'CONNECTION' });
    expect(seen.count).toBe(0);
  });

  it('refuses http:// in production without opening a socket', async () => {
    let connections = 0;
    const tcp = net.createServer((sock) => {
      connections += 1;
      sock.destroy();
    });
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    servers.push({ close: () => tcp.close() });
    const port = (tcp.address() as AddressInfo).port;
    const gw = new HttpsNphiesGateway({
      environment: 'production',
      baseUrl: `http://127.0.0.1:${port}/x`,
    });
    await expect(send(gw)).rejects.toMatchObject({ refusal: 'INSECURE_URL' });
    expect(connections).toBe(0);
  });

  it('refuses an unconfigured URL', async () => {
    const gw = new HttpsNphiesGateway({
      environment: 'production',
      baseUrl: null,
    });
    await expect(send(gw)).rejects.toMatchObject({
      refusal: 'URL_NOT_CONFIGURED',
    });
  });

  it('oba refuses to transmit until T063 and opens no socket', async () => {
    const { port, seen } = await startServer();
    const gw = new HttpsNphiesGateway({
      environment: 'oba',
      baseUrl: `https://localhost:${port}/`,
      caBundlePem: pki.caCertPem,
    });
    await expect(
      send(gw, { credential: credential('oba') }),
    ).rejects.toMatchObject({ refusal: 'OBA_MODE_NOT_CONFIRMED' });
    expect(seen.count).toBe(0);
  });

  it('refuses a credential of another environment and a missing credential', async () => {
    const { port, seen } = await startServer();
    await expect(
      send(gateway(port), { credential: credential('oba') }),
    ).rejects.toMatchObject({ refusal: 'ENVIRONMENT_MISMATCH' });
    await expect(
      send(gateway(port), { credential: undefined }),
    ).rejects.toBeInstanceOf(NphiesTransportRefusedError);
    expect(seen.count).toBe(0);
  });

  it('a timeout gives NO_RESPONSE', async () => {
    const { port } = await startServer({ delayMs: 800 });
    const r = await send(gateway(port), { timeoutMs: 150 });
    expect(r).toMatchObject({ kind: 'NO_RESPONSE', reason: 'TIMEOUT' });
  });

  it('returns a non-200 status and body unchanged for the classifier', async () => {
    const { port } = await startServer({
      respond: (res) => {
        res.statusCode = 400;
        res.end('{"resourceType":"OperationOutcome"}');
      },
    });
    const r = await send(gateway(port));
    expect(r).toMatchObject({ kind: 'HTTP', status: 400 });
    expect(r.kind === 'HTTP' && r.body.toString()).toBe(
      '{"resourceType":"OperationOutcome"}',
    );
  });

  describe('egress proxy (T064)', () => {
    async function startProxy(opts: { refuse?: boolean } = {}) {
      const tunnelled: Buffer[] = [];
      let connects = 0;
      const proxy = http.createServer();
      proxy.on('connect', (req, clientSocket, head) => {
        connects += 1;
        if (opts.refuse) {
          clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
          return;
        }
        const [host, port] = String(req.url).split(':');
        const upstream = net.connect(Number(port), host, () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        clientSocket.on('data', (c) => tunnelled.push(c));
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
      });
      await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
      servers.push({ close: () => proxy.close() });
      return {
        port: (proxy.address() as AddressInfo).port,
        tunnelled,
        connects: () => connects,
      };
    }

    it('tunnels through CONNECT, TLS end to end: the proxy never sees plaintext', async () => {
      const { port, seen } = await startServer();
      const proxy = await startProxy();
      const r = await send(
        gateway(port, { egressProxyUrl: `http://127.0.0.1:${proxy.port}` }),
      );
      expect(r.kind).toBe('HTTP');
      expect(proxy.connects()).toBe(1);
      expect(seen.count).toBe(1);
      expect(seen.bodies[0].equals(BODY)).toBe(true);
      const seenByProxy = Buffer.concat(proxy.tunnelled).toString('latin1');
      expect(seenByProxy).not.toContain('SYNTH-BODY-MARKER');
      expect(seenByProxy).not.toContain('$process-message');
    });

    it('never falls back to a direct connection when the proxy refuses', async () => {
      const { port, seen } = await startServer();
      const proxy = await startProxy({ refuse: true });
      const r = await send(
        gateway(port, { egressProxyUrl: `http://127.0.0.1:${proxy.port}` }),
      );
      expect(r).toMatchObject({ kind: 'NO_RESPONSE', reason: 'CONNECTION' });
      expect(seen.count).toBe(0);
    });

    it('with no proxy configured the connection is direct and the proxy is untouched', async () => {
      const { port, seen } = await startServer();
      const proxy = await startProxy();
      const r = await send(gateway(port));
      expect(r.kind).toBe('HTTP');
      expect(seen.count).toBe(1);
      expect(proxy.connects()).toBe(0);
    });
  });

  it('the throwaway helper leaves nothing on disk', () => {
    const left = fs
      .readdirSync(os.tmpdir())
      .filter((n: string) => n.startsWith('nphies-throwaway-'));
    expect(left).toEqual([]);
  });
});
