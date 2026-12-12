import { TenantSettingsViewService } from './tenant-settings-view.service';

/**
 * Settings audit 2026-12-11 (T-02 / T-07): the settings response carries what
 * is actually in effect, so a choice that cannot apply is visible.
 */
describe('TenantSettingsViewService', () => {
  const build = (
    capability: { available: boolean; reason?: string },
    configured: boolean,
  ) => {
    const payments = { resolve: jest.fn().mockResolvedValue(capability) };
    const dataSource = { query: jest.fn().mockResolvedValue([{ configured }]) };
    return {
      svc: new TenantSettingsViewService(
        payments as never,
        dataSource as never,
      ),
      payments,
      dataSource,
    };
  };
  const row = {
    id: 's1',
    payment_required: true,
    ai_schedule_mode: 'WORKING_HOURS',
  } as never;

  it('keeps every stored field and adds the effective state', async () => {
    const f = build(
      { available: false, reason: 'CLINIC_NOT_ONBOARDED' },
      false,
    );
    const view = await f.svc.view('t1', row);
    expect(view).toMatchObject({
      id: 's1',
      payment_required: true,
      ai_schedule_mode: 'WORKING_HOURS',
      online_payment_available: false,
      online_payment_unavailable_reason: 'CLINIC_NOT_ONBOARDED',
      ai_schedule_applies: false,
    });
  });

  it('reports online payment available and hours configured', async () => {
    const f = build({ available: true }, true);
    const view = await f.svc.view('t1', row);
    expect(view.online_payment_available).toBe(true);
    expect(view.online_payment_unavailable_reason).toBeNull();
    expect(view.ai_schedule_applies).toBe(true);
  });

  it('asks both questions for the caller tenant only, counting active branches', async () => {
    const f = build({ available: true }, true);
    await f.svc.view('t1', row);
    expect(f.payments.resolve).toHaveBeenCalledWith('t1');
    const [sql, params] = f.dataSource.query.mock.calls[0];
    expect(params).toEqual(['t1']);
    expect(sql).toContain('b.is_active = true');
    expect(sql).toContain('wh."tenantId" = $1');
  });
});
