/**
 * The identifiers that exist only inside the signed XML (spec 021, phase 10): the provider's API
 * returns none of them. Read from ZATCA's published UBL layout; not yet checked against a real file.
 *
 * A narrow reader rather than an XML parser: it looks for four values, accepts each only in its
 * expected form, and answers null for anything else. The XML itself stays the record.
 */
export interface SignedXmlIdentifiers {
  /** The document's own `cbc:UUID`. */
  uuid: string | null;
  /** ICV: the device's invoice counter. */
  counter: number | null;
  /** This invoice's hash: the signature's digest of the signed invoice. */
  invoiceHash: string | null;
  /** PIH: the hash of the device's previous invoice. */
  previousHash: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUNTER = /^\d{1,15}$/;
const HASH = /^[A-Za-z0-9+/]{20,196}={0,2}$/;

interface Element {
  attributes: string;
  content: string;
  start: number;
  end: number;
}

/** Elements of this local name, whatever their prefix. They are not nested in themselves here. */
function elements(xml: string, name: string): Element[] {
  const open = new RegExp(`<(?:[\\w.-]+:)?${name}(?=[\\s/>])([^<>]*)>`, 'g');
  const close = new RegExp(`</(?:[\\w.-]+:)?${name}\\s*>`, 'g');
  const found: Element[] = [];
  for (let tag = open.exec(xml); tag; tag = open.exec(xml)) {
    if (tag[1].endsWith('/')) continue;
    close.lastIndex = open.lastIndex;
    const closing = close.exec(xml);
    if (!closing) break;
    found.push({
      attributes: tag[1],
      content: xml.slice(open.lastIndex, closing.index),
      start: tag.index,
      end: close.lastIndex,
    });
    open.lastIndex = close.lastIndex;
  }
  return found;
}

function without(xml: string, name: string): string {
  let rest = '';
  let from = 0;
  for (const element of elements(xml, name)) {
    rest += xml.slice(from, element.start);
    from = element.end;
  }
  return rest + xml.slice(from);
}

function value(xml: string, name: string, form: RegExp): string | null {
  const text = elements(xml, name)[0]?.content.trim();
  return text && form.test(text) ? text : null;
}

export function readSignedXmlIdentifiers(xml: string): SignedXmlIdentifiers {
  const references = elements(xml, 'AdditionalDocumentReference');
  const reference = (id: string) =>
    references.find((r) => elements(r.content, 'ID')[0]?.content.trim() === id)
      ?.content ?? '';

  const signed = elements(xml, 'Reference').find((r) =>
    /\bId\s*=\s*["']invoiceSignedData["']/.test(r.attributes),
  );
  // The references and the signature carry UUIDs of their own.
  const body = without(
    without(without(xml, 'UBLExtensions'), 'AdditionalDocumentReference'),
    'Signature',
  );
  const counter = value(reference('ICV'), 'UUID', COUNTER);
  return {
    uuid: value(body, 'UUID', UUID),
    counter: counter === null ? null : Number(counter),
    invoiceHash: signed ? value(signed.content, 'DigestValue', HASH) : null,
    previousHash: value(reference('PIH'), 'EmbeddedDocumentBinaryObject', HASH),
  };
}
