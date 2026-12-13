import { Logger } from '@nestjs/common';

import { reportSendUncertain } from './send-uncertain.telemetry';
import { LOG_EVENT } from '../../common/logging/log-events';

describe('[IDM] reportSendUncertain', () => {
  it('counts the outcome and logs one stable event with ids only', () => {
    const logger = new Logger('t');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const metrics = { recordOutcomeUnknown: jest.fn() };

    reportSendUncertain(logger, metrics, 'campaign', {
      tenantId: 't1',
      recordId: 'r1',
    });

    expect(metrics.recordOutcomeUnknown).toHaveBeenCalledWith(
      'meta',
      'campaign',
    );
    const line = warn.mock.calls[0][0] as Record<string, unknown>;
    expect(line.event).toBe(LOG_EVENT.WHATSAPP_SEND_UNCERTAIN);
    expect(line).toMatchObject({
      flow: 'campaign',
      tenant_id: 't1',
      record_id: 'r1',
    });
    expect(JSON.stringify(line)).not.toMatch(/phone|body|token/i);
  });

  it('never throws, even if telemetry itself fails', () => {
    const logger = new Logger('t');
    const metrics = {
      recordOutcomeUnknown: jest.fn(() => {
        throw new Error('registry');
      }),
    };
    expect(() =>
      reportSendUncertain(logger, metrics, 'template', {}),
    ).not.toThrow();
  });

  it('works without a metrics service', () => {
    const logger = new Logger('t');
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(() =>
      reportSendUncertain(logger, undefined, 'workflow', {}),
    ).not.toThrow();
  });
});
