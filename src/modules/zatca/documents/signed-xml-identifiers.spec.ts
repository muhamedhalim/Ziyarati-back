import { readSignedXmlIdentifiers } from './signed-xml-identifiers';

const HASH = 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzk=';
const PREVIOUS =
  'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==';
const UUID = '3cf5ee18-ee25-44ea-a444-2c37ba7f28be';

/** The layout of ZATCA's published sample, with other UUIDs ahead of the document's own. */
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">
  <ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent>
    <cbc:UUID>00000000-0000-0000-0000-000000000000</cbc:UUID>
    <ds:Signature Id="signature"><ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="x"/>
      <ds:Reference Id="invoiceSignedData" URI="">
        <ds:DigestMethod Algorithm="y"/>
        <ds:DigestValue>${HASH}</ds:DigestValue>
      </ds:Reference>
      <ds:Reference Type="z" URI="#xadesSignedProperties">
        <ds:DigestValue>c2lnbmVkLXByb3BlcnRpZXMtZGlnZXN0</ds:DigestValue>
      </ds:Reference>
    </ds:SignedInfo></ds:Signature>
  </ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>
  <cbc:ID>INV-2026-000001</cbc:ID>
  <cbc:UUID>${UUID}</cbc:UUID>
  <cac:AdditionalDocumentReference>
    <cbc:ID>ICV</cbc:ID><cbc:UUID>23</cbc:UUID>
  </cac:AdditionalDocumentReference>
  <cac:AdditionalDocumentReference>
    <cbc:ID>PIH</cbc:ID>
    <cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${PREVIOUS}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment>
  </cac:AdditionalDocumentReference>
  <cac:Signature><cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID></cac:Signature>
</Invoice>`;

const nothing = {
  uuid: null,
  counter: null,
  invoiceHash: null,
  previousHash: null,
};

describe('readSignedXmlIdentifiers', () => {
  it('reads the UUID, counter and both hashes', () => {
    expect(readSignedXmlIdentifiers(xml)).toEqual({
      uuid: UUID,
      counter: 23,
      invoiceHash: HASH,
      previousHash: PREVIOUS,
    });
  });

  it('answers null for a value that is missing or not in its form', () => {
    expect(readSignedXmlIdentifiers('<SimulatedInvoice id="1"/>')).toEqual(
      nothing,
    );
    expect(
      readSignedXmlIdentifiers(
        xml
          .replace(UUID, 'not-a-uuid')
          .replace('>23<', '>twenty<')
          .replace(HASH, '<script>')
          .replace(PREVIOUS, 'short'),
      ),
    ).toEqual(nothing);
  });

  it('does not stall on a large unterminated document', () => {
    const started = Date.now();
    expect(readSignedXmlIdentifiers('<cbc:UUID>'.repeat(50_000))).toEqual(
      nothing,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
