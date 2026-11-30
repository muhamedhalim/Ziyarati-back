import { describeToday } from './turn-clock';

describe('describeToday', () => {
  // 21:30 UTC on Tue 6 Oct 2026: already Wed 7 Oct in Riyadh (UTC+3).
  const NOW = new Date('2026-10-06T21:30:00Z');

  it('states the date and weekday in the given zone, not the server’s', () => {
    expect(describeToday('Asia/Riyadh', NOW)).toContain(
      'today: 2026-10-07 (Wednesday, Asia/Riyadh)',
    );
    expect(describeToday('America/Los_Angeles', NOW)).toContain(
      'today: 2026-10-06 (Tuesday, America/Los_Angeles)',
    );
  });

  it('defaults to Asia/Riyadh (never UTC) when no zone is given', () => {
    expect(describeToday(undefined, NOW)).toContain('(Wednesday, Asia/Riyadh)');
    expect(describeToday(null, NOW)).toContain('(Wednesday, Asia/Riyadh)');
    expect(describeToday('  ', NOW)).toContain('(Wednesday, Asia/Riyadh)');
  });

  it('an unrecognised zone costs the zone, never the line', () => {
    const line = describeToday('Not/AZone', NOW);
    // The bad zone reads as the platform zone — and the line says so.
    expect(line).toContain('today: 2026-10-07 (Wednesday, Asia/Riyadh)');
  });

  it('tells the model to resolve relative dates from it and to emit YYYY-MM-DD', () => {
    const line = describeToday('UTC', NOW);
    expect(line).toContain('never from memory');
    expect(line).toContain('YYYY-MM-DD');
  });
});
