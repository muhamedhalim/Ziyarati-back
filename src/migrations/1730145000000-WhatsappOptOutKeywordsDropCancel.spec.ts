import { WhatsappOptOutKeywordsDropCancel1730145000000 } from './1730145000000-WhatsappOptOutKeywordsDropCancel';

const OLD_DEFAULT =
  'stop,unsubscribe,cancel,opt out,optout,إلغاء,إيقاف,توقف,الغاء الاشتراك';

async function run(rows: Array<{ id: string; value: unknown }>) {
  const query = jest.fn(async (sql: string) =>
    sql.startsWith('SELECT') ? rows : [],
  );
  await new WhatsappOptOutKeywordsDropCancel1730145000000().up({
    query,
  } as never);
  return query.mock.calls.filter(([sql]) => !String(sql).startsWith('SELECT'));
}

describe('WhatsappOptOutKeywordsDropCancel migration', () => {
  it('removes only "cancel" and "إلغاء" from the old stored default', async () => {
    const writes = await run([{ id: 'r1', value: OLD_DEFAULT }]);

    expect(writes).toHaveLength(1);
    const [sql, params] = writes[0] as unknown as [string, unknown[]];
    expect(sql).toContain('UPDATE "system_settings"');
    expect(JSON.parse(params[0] as string)).toBe(
      'stop,unsubscribe,opt out,optout,إيقاف,توقف,الغاء الاشتراك',
    );
    expect(params[1]).toBe('r1');
  });

  it("keeps an admin's own additions, spelling and order", async () => {
    const writes = await run([
      { id: 'r1', value: 'STOP, Cancel ،quit، إلغاء ,Arrêt' },
    ]);
    const [, params] = writes[0] as unknown as [string, unknown[]];
    expect(JSON.parse(params[0] as string)).toBe('STOP,quit,Arrêt');
  });

  it('deletes the row when nothing is left, so the registry default applies', async () => {
    const writes = await run([{ id: 'r1', value: 'cancel, إلغاء' }]);
    expect(writes).toHaveLength(1);
    expect(String(writes[0][0])).toContain('DELETE FROM "system_settings"');
  });

  it('is a no-op when the stored value has neither word (idempotent)', async () => {
    expect(await run([{ id: 'r1', value: 'stop,توقف' }])).toHaveLength(0);
    // second run over an already-migrated value
    expect(
      await run([
        {
          id: 'r1',
          value: 'stop,unsubscribe,opt out,optout,إيقاف,توقف,الغاء الاشتراك',
        },
      ]),
    ).toHaveLength(0);
  });

  it('does nothing when there is no row or the value is not a string', async () => {
    expect(await run([])).toHaveLength(0);
    expect(await run([{ id: 'r1', value: null }])).toHaveLength(0);
    expect(await run([{ id: 'r1', value: 42 }])).toHaveLength(0);
  });

  it('does not mistake a longer keyword for "cancel"', async () => {
    expect(
      await run([{ id: 'r1', value: 'stop,cancel subscription' }]),
    ).toHaveLength(0);
  });
});
