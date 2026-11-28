import { X509Certificate, createPrivateKey } from 'node:crypto';

import * as forge from 'node-forge';

import { ErrorCode } from '../../../common/errors';
import { NPHIES_REASON, nphiesError } from '../nphies.errors';

/**
 * PKCS#12 (`.p12` / `.pfx`) reader for client-certificate upload (spec 020, Phase 2 close-out, decision 4).
 *
 * Library: `node-forge` 1.4.3 (BSD-3-Clause elected from its BSD-3-Clause OR GPL-2.0 licence; no runtime dependencies;
 * no advisory in `npm audit` at the time of adding). It is used ONLY to open the container: verify the MAC, decrypt
 * the key bag, list the certificate bags. Every certificate and key is then re-read and checked by Node's own
 * `X509Certificate` and `createPrivateKey`, and the result goes through the same `parseCredential` checks as a PEM
 * upload (key matches certificate, not expired), so a container cannot get anything past that path.
 *
 * Limits, each refused with a clear message (never silently accepted):
 *  - RSA private keys only. node-forge cannot read other key types out of a PKCS#12; upload a PEM pair instead.
 *  - exactly one private key in the container;
 *  - a bounded size; a malformed, truncated, tampered or wrongly-passworded container is `CREDENTIAL_INVALID`.
 *
 * Secrets: the bytes and the password are never logged, echoed in an error or stored; the caller discards them. The
 * password is optional because some containers are written with an empty one.
 */
export const MAX_PKCS12_BYTES = 64 * 1024;

export interface OpenedPkcs12 {
  /** Leaf first, then the chain in issuer order, as PEM certificate blocks. */
  certificatePem: string;
  /** PKCS#1 RSA private key PEM; `parseCredential` re-exports it as unencrypted PKCS#8. */
  privateKeyPem: string;
}

const invalid = (message: string) =>
  nphiesError(ErrorCode.BAD_REQUEST, NPHIES_REASON.CREDENTIAL_INVALID, message);

/** Pure. Throws a client-safe error; never echoes the container or the password. */
export function openPkcs12(
  container: Buffer,
  password: string | undefined,
): OpenedPkcs12 {
  if (container.length === 0) {
    throw invalid('The PKCS#12 bundle is empty.');
  }
  if (container.length > MAX_PKCS12_BYTES) {
    throw invalid('The PKCS#12 bundle is too large.');
  }
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const der = forge.util.createBuffer(container.toString('binary'));
    const asn1 = forge.asn1.fromDer(der, true);
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, true, password ?? '');
  } catch {
    // wrong password, failed MAC, truncated, tampered, an unsupported key type or not a PKCS#12 at all
    throw invalid(
      'The PKCS#12 bundle could not be opened. Check the file and the password. Only RSA keys are supported in PKCS#12; upload a PEM pair for other key types.',
    );
  }

  const allKeyBags = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag as string
    ] ?? []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[
      forge.pki.oids.keyBag as string
    ] ?? []),
  ];
  // node-forge leaves `key` undefined for a key type it cannot read (EC and others)
  const keyBags = allKeyBags.filter((b) => b.key);
  if (allKeyBags.length > 0 && keyBags.length === 0) {
    throw invalid(
      'The private key in the PKCS#12 bundle is not an RSA key, which is the only type supported in PKCS#12. Upload a PEM pair instead.',
    );
  }
  if (keyBags.length !== 1) {
    throw invalid(
      keyBags.length === 0
        ? 'The PKCS#12 bundle contains no private key.'
        : 'The PKCS#12 bundle must contain exactly one private key.',
    );
  }
  const certBags =
    p12.getBags({ bagType: forge.pki.oids.certBag })[
      forge.pki.oids.certBag as string
    ] ?? [];
  if (certBags.length === 0) {
    throw invalid('The PKCS#12 bundle contains no certificate.');
  }

  const privateKeyPem = forge.pki.privateKeyToPem(keyBags[0].key!);
  let key;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    throw invalid('The private key in the PKCS#12 bundle could not be read.');
  }
  let certs: X509Certificate[];
  try {
    certs = certBags
      .filter((b) => b.cert)
      .map((b) => new X509Certificate(forge.pki.certificateToPem(b.cert!)));
  } catch {
    throw invalid('A certificate in the PKCS#12 bundle could not be read.');
  }
  const leaf = certs.find((c) => c.checkPrivateKey(key));
  if (!leaf) {
    throw nphiesError(
      ErrorCode.BAD_REQUEST,
      NPHIES_REASON.CREDENTIAL_KEY_MISMATCH,
      'The private key does not match any certificate in the PKCS#12 bundle.',
    );
  }
  // leaf, then each certificate that issued the previous one, then whatever is left
  const ordered: X509Certificate[] = [leaf];
  const rest = certs.filter((c) => c !== leaf);
  for (let next = true; next; ) {
    const last = ordered[ordered.length - 1];
    const issuer = rest.find(
      (c) => c.subject === last.issuer && !ordered.includes(c),
    );
    next = !!issuer;
    if (issuer) ordered.push(issuer);
  }
  for (const c of rest) if (!ordered.includes(c)) ordered.push(c);

  return {
    certificatePem: ordered.map((c) => c.toString().trim()).join('\n'),
    privateKeyPem,
  };
}
