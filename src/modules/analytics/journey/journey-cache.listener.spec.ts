import 'reflect-metadata';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants';

import { APPOINTMENT_EVENT } from '../../../events/appointment.events';
import { QUEUE_EVENT } from '../../../events/queue.events';
import { CACHE_NS } from '../analytics-cache.service';
import { JourneyCacheListener } from './journey-cache.listener';

describe('JourneyCacheListener', () => {
  it('drops the tenant journey namespace (and only it)', async () => {
    const cache = { invalidate: jest.fn().mockResolvedValue(undefined) };
    await new JourneyCacheListener(cache as never).onJourneyChanged({
      tenantId: 't1',
    });
    expect(cache.invalidate).toHaveBeenCalledTimes(1);
    expect(cache.invalidate).toHaveBeenCalledWith('t1', CACHE_NS.JOURNEY);
  });

  it('never throws — a cache hiccup must not affect the action that triggered it', async () => {
    const cache = {
      invalidate: jest.fn().mockRejectedValue(new Error('down')),
    };
    await expect(
      new JourneyCacheListener(cache as never).onJourneyChanged({
        tenantId: 't1',
      }),
    ).resolves.toBeUndefined();
  });

  it('listens to every appointment lifecycle event and to check-in/call', () => {
    const meta = (Reflect.getMetadata(
      EVENT_LISTENER_METADATA,
      JourneyCacheListener.prototype.onJourneyChanged,
    ) ?? []) as { event: string }[];
    const events = meta.map((m) => m.event).sort();
    expect(events).toEqual(
      [...Object.values(APPOINTMENT_EVENT), QUEUE_EVENT.ENTRY_CHANGED].sort(),
    );
  });
});
