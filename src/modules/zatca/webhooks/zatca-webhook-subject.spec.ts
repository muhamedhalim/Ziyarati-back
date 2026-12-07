import { subjectOf } from './zatca-webhook.service';

const REF = '0b7e6f0e-3c1f-4a43-9e43-6f7e0c2b9d11';

describe('subjectOf (Wafeq webhook body)', () => {
  it('reads the documented envelope: payload.document.id and event_type', () => {
    // Shape from zatca.wafeq.com/reference/webhook.
    expect(
      subjectOf({
        payload: {
          document: {
            id: '61d7226e-c04a-4e55-a459-ad442812dbf0',
            document_number: 'INV-2023-001',
            issue_datetime: '2023-09-04T13:05:38.113425Z',
            supply_date: '2023-01-01',
          },
          status: 'reported',
          response: { status: 200 },
        },
        event_id: '68158622-72be-4e53-8a2d-5e813c959abf',
        event_type: 'zatca.simplified_invoice.reported',
        timestamp: '2023-09-04T13:05:44.887378Z',
      }),
    ).toEqual({
      type: 'zatca.simplified_invoice.reported',
      documentId: '61d7226e-c04a-4e55-a459-ad442812dbf0',
      reference: null,
    });
  });

  it('takes our reference when the event carries the whole invoice', () => {
    expect(
      subjectOf({
        event_type: 'zatca.simplified_invoice.failed',
        payload: {
          reference: REF,
          document: { id: 'zinv_1' },
          status: 'failed',
        },
      }),
    ).toEqual({
      type: 'zatca.simplified_invoice.failed',
      documentId: 'zinv_1',
      reference: REF,
    });
  });

  it('ignores a reference that is not one of our ids', () => {
    expect(
      subjectOf({ payload: { reference: 'ORD-1', document: { id: 'zinv_1' } } })
        .reference,
    ).toBeNull();
  });

  it('still reads the older data/document guess', () => {
    expect(
      subjectOf({
        type: 't',
        data: { document: { id: 'zinv_2', reference: REF } },
      }),
    ).toEqual({ type: 't', documentId: 'zinv_2', reference: REF });
  });

  it('names nothing for an unrelated body', () => {
    expect(subjectOf('x')).toEqual({
      type: null,
      documentId: null,
      reference: null,
    });
    expect(
      subjectOf({ payload: { document: { id: 42 } } }).documentId,
    ).toBeNull();
  });
});
