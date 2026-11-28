import { X509Certificate, randomBytes } from 'node:crypto';

import * as forge from 'node-forge';

import { createThrowawayPki } from '../transport/__test-utils__/throwaway-certs';
import {
  makeEcIdentity,
  makePkcs12,
} from '../transport/__test-utils__/throwaway-pkcs12';
import { parseCredential } from './credential.service';
import { MAX_PKCS12_BYTES, openPkcs12 } from './pkcs12-reader';

/**
 * Decision 4: PKCS#12 support. Every container is built at test time from a throwaway PKI with the openssl command
 * line, in memory, and nothing is written to the repository. Passwords are synthetic.
 */
describe('PKCS#12 client-certificate containers (decision 4)', () => {
  // random per run: no password literal in the repository
  const PASSWORD = `p12-${randomBytes(9).toString('hex')}`;
  const pki = createThrowawayPki();
  const client = pki.client;

  const certCount = (pem: string) =>
    (pem.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;

  describe('a valid container', () => {
    it('opens a modern container (AES / PBKDF2) with its chain: leaf first, key matches', () => {
      const p12 = makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        chainPems: [pki.caCertPem],
        password: PASSWORD,
      });
      const opened = openPkcs12(p12, PASSWORD);
      expect(certCount(opened.certificatePem)).toBe(2);
      const leaf = new X509Certificate(opened.certificatePem);
      expect(leaf.fingerprint256.replace(/:/g, '').toLowerCase()).toBe(
        client.fingerprintSha256,
      );
    });

    it('opens an old-style container (3DES, SHA-1 MAC)', () => {
      const p12 = makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        password: PASSWORD,
        legacy: true,
      });
      expect(certCount(openPkcs12(p12, PASSWORD).certificatePem)).toBe(1);
    });

    it('puts the leaf first even when the chain is listed before it', () => {
      const p12 = makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        chainPems: [pki.caCertPem, pki.otherCaCertPem],
        password: PASSWORD,
      });
      const opened = openPkcs12(p12, PASSWORD);
      const first = new X509Certificate(opened.certificatePem);
      expect(first.subject).toContain('synthetic-client');
      expect(certCount(opened.certificatePem)).toBe(3);
    });

    it('goes through parseCredential exactly like a PEM pair (metadata, unencrypted PKCS#8, fingerprint)', () => {
      const fromPem = parseCredential({
        certificatePem: client.certPem,
        privateKeyPem: client.keyPem,
      });
      const fromP12 = parseCredential({
        pkcs12: makePkcs12({
          certPem: client.certPem,
          keyPem: client.keyPem,
          chainPems: [pki.caCertPem],
          password: PASSWORD,
        }),
        passphrase: PASSWORD,
      });
      expect(fromP12.fingerprintSha256).toBe(fromPem.fingerprintSha256);
      expect(fromP12.subject).toBe(fromPem.subject);
      expect(fromP12.notAfter.getTime()).toBe(fromPem.notAfter.getTime());
      expect(fromP12.privateKeyPem).toContain('BEGIN PRIVATE KEY');
      expect(fromP12.privateKeyPem).not.toContain('ENCRYPTED');
      expect(certCount(fromP12.certificatePem)).toBe(2);
    });

    it('accepts an empty password when the container was written with one', () => {
      const p12 = makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        password: '',
      });
      expect(certCount(openPkcs12(p12, undefined).certificatePem)).toBe(1);
    });
  });

  describe('an invalid container is refused, and nothing is echoed', () => {
    const good = () =>
      makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        password: PASSWORD,
      });
    const refusal = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      return JSON.stringify(
        caught,
        Object.getOwnPropertyNames(caught as object),
      );
    };

    it('a wrong password', () => {
      const wrong = `wrong-${randomBytes(6).toString('hex')}`;
      const text = refusal(() => openPkcs12(good(), wrong));
      expect(text).toMatch(/could not be opened/);
      expect(text).not.toContain(wrong);
      expect(text).not.toContain(PASSWORD);
    });

    it('a missing password for a protected container', () => {
      expect(() => openPkcs12(good(), undefined)).toThrow(
        /could not be opened/,
      );
    });

    it('a corrupted container (one byte flipped in the middle)', () => {
      const p12 = good();
      p12[Math.floor(p12.length / 2)] ^= 0xff;
      expect(() => openPkcs12(p12, PASSWORD)).toThrow(/could not be opened/);
    });

    it('a truncated container', () => {
      const p12 = good();
      expect(() =>
        openPkcs12(p12.subarray(0, p12.length - 40), PASSWORD),
      ).toThrow(/could not be opened/);
    });

    it('an empty container, random bytes and PEM text', () => {
      expect(() => openPkcs12(Buffer.alloc(0), PASSWORD)).toThrow(/empty/);
      expect(() =>
        openPkcs12(Buffer.from('not a container at all'), PASSWORD),
      ).toThrow(/could not be opened/);
      expect(() => openPkcs12(Buffer.from(client.certPem), PASSWORD)).toThrow(
        /could not be opened/,
      );
    });

    it('an oversized container', () => {
      expect(() =>
        openPkcs12(Buffer.alloc(MAX_PKCS12_BYTES + 1, 1), PASSWORD),
      ).toThrow(/too large/);
    });

    it('a container with no private key', () => {
      const p12 = makePkcs12({
        certPem: client.certPem,
        password: PASSWORD,
        noKeys: true,
      });
      expect(() => openPkcs12(p12, PASSWORD)).toThrow(/no private key/);
    });

    it('an EC key: refused with a pointer to the PEM path (node-forge reads RSA keys only)', () => {
      const ec = makeEcIdentity();
      const p12 = makePkcs12({
        certPem: ec.certPem,
        keyPem: ec.keyPem,
        password: PASSWORD,
      });
      expect(() => openPkcs12(p12, PASSWORD)).toThrow(/not an RSA key/);
    });

    it('a key that does not belong to the certificate', () => {
      const other = pki.server;
      const keyForge = forge.pki.privateKeyFromPem(other.keyPem);
      const certForge = forge.pki.certificateFromPem(client.certPem);
      const asn1 = forge.pkcs12.toPkcs12Asn1(keyForge, [certForge], PASSWORD, {
        algorithm: '3des',
      });
      const der = Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
      expect(() => openPkcs12(der, PASSWORD)).toThrow(/does not match/);
    });
  });

  describe('expiry and the PEM path are unchanged', () => {
    it('an expired certificate in a container is refused by the shared check', () => {
      const p12 = makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        password: PASSWORD,
      });
      const later = new Date(Date.now() + 5 * 24 * 3600 * 1000);
      expect(() =>
        parseCredential({ pkcs12: p12, passphrase: PASSWORD }, later),
      ).toThrow(/expired/);
    });

    it('a PEM pair still works, and sending both forms or neither is refused', () => {
      expect(
        parseCredential({
          certificatePem: client.certPem,
          privateKeyPem: client.keyPem,
        }).fingerprintSha256,
      ).toBe(client.fingerprintSha256);
      const p12 = makePkcs12({
        certPem: client.certPem,
        keyPem: client.keyPem,
        password: PASSWORD,
      });
      expect(() =>
        parseCredential({
          pkcs12: p12,
          passphrase: PASSWORD,
          certificatePem: client.certPem,
          privateKeyPem: client.keyPem,
        }),
      ).toThrow(/not both/);
      expect(() => parseCredential({})).toThrow(/Send a PKCS#12/);
    });
  });
});
