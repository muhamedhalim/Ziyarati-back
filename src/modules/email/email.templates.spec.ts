import {
  EMAIL_TEMPLATES,
  renderEmail,
  type EmailTemplateKey,
  type RenderContext,
} from './email.templates';

/**
 * T155 / LR-003 — Arabic email variants reuse the EXISTING `RenderContext.locale`
 * plumbing (already threaded from `EmailSendJob.locale` through
 * `EmailDeliveryService`); no second mechanism is introduced. Every template key
 * must render distinct, real Arabic content for `locale: 'ar'` — not silently
 * fall back to English — and the Arabic HTML must be RTL so it actually reads
 * correctly, not just contain translated words inside an LTR layout.
 */

const ALL_KEYS = Object.keys(EMAIL_TEMPLATES) as EmailTemplateKey[];

const enCtx: RenderContext = { appUrl: 'https://app.test', locale: 'en' };
const arCtx: RenderContext = { appUrl: 'https://app.test', locale: 'ar' };

const VARS_BY_KEY: Partial<Record<EmailTemplateKey, Record<string, unknown>>> =
  {
    password_reset: {
      name: 'Sara',
      resetUrl: 'https://app.test/reset?token=abc',
    },
    email_verification: {
      name: 'Sara',
      verifyUrl: 'https://app.test/verify?token=abc',
    },
    staff_invitation: {
      name: 'Sara',
      invitationUrl: 'https://app.test/invite?token=abc',
    },
    staff_credentials: {
      name: 'Sara',
      role: 'Receptionist',
      to: 'sara@clinic.com',
      temporaryPassword: 'Ab3xQ9zK2mNp',
      loginUrl: 'https://app.test/auth/login',
    },
  };

function varsFor(key: EmailTemplateKey): Record<string, unknown> {
  return VARS_BY_KEY[key] ?? { name: 'Sara' };
}

describe('EMAIL_TEMPLATES — Arabic variants (T155)', () => {
  it('every template key renders SOME output for both locales without throwing', () => {
    for (const key of ALL_KEYS) {
      expect(() => renderEmail(key, varsFor(key), enCtx)).not.toThrow();
      expect(() => renderEmail(key, varsFor(key), arCtx)).not.toThrow();
    }
  });

  it('every template key renders genuinely different subject/html text for ar vs en — not a silent English fallback', () => {
    for (const key of ALL_KEYS) {
      const en = renderEmail(key, varsFor(key), enCtx);
      const ar = renderEmail(key, varsFor(key), arCtx);
      expect([key, ar.subject]).not.toEqual([key, en.subject]);
      expect([key, ar.html]).not.toEqual([key, en.html]);
      expect([key, ar.text]).not.toEqual([key, en.text]);
    }
  });

  it('every template key renders actual Arabic-script characters in the ar variant', () => {
    const arabicRun = /[؀-ۿ]{2,}/;
    for (const key of ALL_KEYS) {
      const ar = renderEmail(key, varsFor(key), arCtx);
      expect([key, arabicRun.test(ar.subject)]).toEqual([key, true]);
      expect([key, arabicRun.test(ar.html)]).toEqual([key, true]);
    }
  });

  it('the ar variant HTML document is RTL; the en variant is LTR (whole-message direction, not just translated words)', () => {
    const en = renderEmail('welcome', { name: 'Sara' }, enCtx);
    const ar = renderEmail('welcome', { name: 'Sara' }, arCtx);
    expect(en.html).toMatch(/<html[^>]*\bdir=(["'])ltr\1/);
    expect(ar.html).toMatch(/<html[^>]*\bdir=(["'])rtl\1/);
  });

  it('interpolated user values remain HTML-escaped in the Arabic variant too (no injection regression)', () => {
    const rendered = renderEmail(
      'welcome',
      { name: '<script>alert(1)</script>', clinicName: 'Test' },
      arCtx,
    );
    expect(rendered.html).not.toContain('<script>alert(1)</script>');
  });

  it('an unknown locale falls back to the configured default (English) rather than throwing or rendering blank', () => {
    const rendered = renderEmail(
      'welcome',
      { name: 'Sara' },
      { appUrl: 'https://app.test', locale: 'fr' },
    );
    expect(rendered.subject.length).toBeGreaterThan(0);
  });
});

describe('EMAIL_TEMPLATES — staff_credentials', () => {
  it('shows the recipient email, temporary password and a working login link', () => {
    const rendered = renderEmail(
      'staff_credentials',
      {
        name: 'Sara',
        role: 'Receptionist',
        to: 'sara@clinic.com',
        temporaryPassword: 'Ab3xQ9zK2mNp',
        loginUrl: 'https://app.test/auth/login',
      },
      enCtx,
    );
    expect(rendered.html).toContain('sara@clinic.com');
    expect(rendered.html).toContain('Ab3xQ9zK2mNp');
    expect(rendered.html).toContain('https://app.test/auth/login');
    expect(rendered.text).toContain('Ab3xQ9zK2mNp');
  });

  // StaffService omits `role` entirely for a synthesized custom role (its
  // display name embeds the recipient's own full name — see
  // StaffService.createWithNewUser) — the rendered copy must read cleanly
  // with no dangling "as" and no literal "undefined".
  it('renders cleanly with no role/clinicName supplied (the custom-role path)', () => {
    const rendered = renderEmail(
      'staff_credentials',
      {
        name: 'Sara',
        to: 'sara@clinic.com',
        temporaryPassword: 'Ab3xQ9zK2mNp',
        loginUrl: 'https://app.test/auth/login',
      },
      enCtx,
    );
    expect(rendered.html).not.toContain('undefined');
    expect(rendered.html).not.toMatch(/\bas\s*<\/p>|\bas\s*<\/h1>/);
    expect(rendered.text).not.toContain('undefined');
    expect(rendered.html).toContain('Ab3xQ9zK2mNp');
  });
});

/**
 * Phase 11 (US7, T132/FR-E009) — the marketing family (`campaign_marketing`)
 * must be provably SEPARATE from every transactional template: no
 * transactional key gains unsubscribe semantics, and rendering the marketing
 * template does not perturb any transactional key's output. FR-E009's
 * hard requirement (a marketing unsubscribe must never block a reminder or
 * receipt) starts here — if a transactional template ever grew an
 * unsubscribe link, an email client or a future refactor could plausibly wire
 * it to the same suppression path, which is exactly the regression this
 * pins against.
 */
describe('EMAIL_TEMPLATES — marketing vs transactional separation (T132)', () => {
  const TRANSACTIONAL_KEYS = ALL_KEYS.filter((k) => k !== 'campaign_marketing');

  it('no transactional template renders an "unsubscribe" footer (en or ar)', () => {
    for (const key of TRANSACTIONAL_KEYS) {
      const en = renderEmail(key, varsFor(key), enCtx);
      const ar = renderEmail(key, varsFor(key), arCtx);
      expect([key, /unsubscribe/i.test(en.html)]).toEqual([key, false]);
      expect([
        key,
        /إلغاء الاشتراك في الرسائل التسويقية/.test(ar.html),
      ]).toEqual([key, false]);
    }
  });

  it("rendering campaign_marketing does not change any transactional template's output (pure functions, no shared mutable state)", () => {
    const before = TRANSACTIONAL_KEYS.map((key) =>
      renderEmail(key, varsFor(key), enCtx),
    );
    renderEmail(
      'campaign_marketing',
      {
        subject: 'Sale',
        body: 'Big news',
        unsubscribeUrl: 'https://app.test/unsubscribe/tok',
      },
      enCtx,
    );
    const after = TRANSACTIONAL_KEYS.map((key) =>
      renderEmail(key, varsFor(key), enCtx),
    );
    expect(after).toEqual(before);
  });

  it('campaign_marketing carries an unsubscribe link when one is supplied, and escapes clinic-authored body content', () => {
    const rendered = renderEmail(
      'campaign_marketing',
      {
        name: 'Sara',
        subject: '20% off this month',
        body: 'Hi <script>alert(1)</script>\nSecond line',
        unsubscribeUrl: 'https://app.test/unsubscribe/tok',
      },
      enCtx,
    );
    expect(rendered.html).toContain('unsubscribe/tok');
    expect(/unsubscribe/i.test(rendered.html)).toBe(true);
    expect(rendered.html).not.toContain('<script>alert(1)</script>');
    expect(rendered.html).toContain('Second line');
  });

  it('campaign_marketing renders with no unsubscribe link at all when none is supplied (never throws, never fabricates one)', () => {
    const rendered = renderEmail(
      'campaign_marketing',
      { name: 'Sara', subject: 'Hello', body: 'Just checking in' },
      enCtx,
    );
    expect(/unsubscribe/i.test(rendered.html)).toBe(false);
  });
});

describe('EMAIL_TEMPLATES — minimal appointment notices (residency plan P8)', () => {
  const appt = {
    name: 'Sara',
    service: 'Fertility consultation',
    doctor: 'Dr Omar',
    doctorName: 'Dr Omar',
    specialty: 'Oncology',
    reason: 'patient reported chest pain',
    dateTime: '2026-10-07 09:30',
    clinicName: 'Noor Clinic',
  };
  const detail = ['Fertility', 'Omar', 'Oncology', 'chest pain'];

  it.each([
    'appointment_confirmation',
    'appointment_reminder',
    'appointment_cancelled',
    'appointment_rescheduled',
  ] as const)('%s carries date and clinic but no care detail by default, in both languages', (key) => {
    for (const ctx of [enCtx, arCtx]) {
      const out = renderEmail(key, appt, ctx);
      const everything = `${out.subject}${out.html}${out.text}`;
      for (const word of detail) expect(everything).not.toContain(word);
    }
    const en = renderEmail(key, appt, enCtx);
    if (key !== 'appointment_rescheduled' && key !== 'appointment_cancelled') {
      expect(en.text).toContain('Noor Clinic');
    }
    expect(en.text).toContain('2026-10-07 09:30');
  });

  it('restores the detail only when the platform opts in', () => {
    const out = renderEmail('appointment_confirmation', appt, {
      ...enCtx,
      includeHealthDetail: true,
    });
    expect(out.text).toContain('Fertility consultation');
    const cancelled = renderEmail('appointment_cancelled', appt, {
      ...enCtx,
      includeHealthDetail: true,
    });
    expect(cancelled.text).toContain('chest pain');
  });

  it('does not mutate the caller’s variables', () => {
    const copy = JSON.stringify(appt);
    renderEmail('appointment_confirmation', appt, enCtx);
    expect(JSON.stringify(appt)).toBe(copy);
  });

  it('strips identifiers from caller-supplied notice text but leaves the sentence readable', () => {
    for (const key of ['patient_notification', 'doctor_notification', 'security_alert', 'generic']) {
      const out = renderEmail(
        key,
        { title: 'Update', message: 'Your ID 1012345678 and card 4111111111111111 changed.' },
        enCtx,
      );
      const everything = `${out.subject}${out.html}${out.text}`;
      expect(everything).not.toContain('1012345678');
      expect(everything).not.toContain('4111111111111111');
      expect(everything).toContain('changed.');
    }
  });

  it('does not touch templates that are not appointment or free-text notices', () => {
    const out = renderEmail('payment_failed', { name: 'Sara', amount: 'SAR 250', reason: 'card declined' }, enCtx);
    expect(out.text).toContain('card declined');
  });
});

describe('EMAIL_TEMPLATES — brand name', () => {
  const noBrandCtx: RenderContext = { appUrl: 'https://app.test', locale: 'en' };

  it.each(ALL_KEYS)(
    '%s shows ZiyaraTech and never "Ziyarati" (en + ar)',
    (key) => {
      for (const ctx of [noBrandCtx, arCtx]) {
        const r = renderEmail(key, varsFor(key), ctx);
        const all = `${r.subject}\n${r.html}\n${r.text}`;
        expect(all).not.toMatch(/Ziyarati/i);
        expect(r.html).toContain('ZiyaraTech');
      }
    },
  );

  it('keeps activation and reset links intact', () => {
    const reset = renderEmail('password_reset', varsFor('password_reset'), enCtx);
    expect(reset.html).toContain('https://app.test/reset?token=abc');
    expect(reset.text).toContain('https://app.test/reset?token=abc');
    const verify = renderEmail(
      'email_verification',
      varsFor('email_verification'),
      enCtx,
    );
    expect(verify.text).toContain('https://app.test/verify?token=abc');
  });
});

describe('EMAIL_TEMPLATES — trial_engagement (free-trial welcome / follow-up / final)', () => {
  type Stage = 'WELCOME' | 'FOLLOW_UP' | 'FINAL';
  const vars = (stage: Stage, over: Record<string, unknown> = {}) => ({
    stage,
    name: 'Sara',
    clinicName: 'Noor Clinic',
    daysRemaining: 10,
    durationDays: 14,
    progressPercent: 29,
    endsOn: '2026-06-15',
    ...over,
  });
  const render = (stage: Stage, ctx: RenderContext, over: Record<string, unknown> = {}) =>
    renderEmail('trial_engagement', vars(stage, over), ctx);
  const STAGES: Stage[] = ['WELCOME', 'FOLLOW_UP', 'FINAL'];

  it.each(STAGES)('%s: a distinct subject in each language, and the clinic + owner are named', (stage) => {
    const en = render(stage, enCtx);
    const ar = render(stage, arCtx);
    expect(en.subject).not.toBe(ar.subject);
    expect(en.html).toContain('Hi Sara,');
    expect(en.html).toContain('Noor Clinic');
    expect(ar.html).toContain('مرحبًا Sara،');
    expect(ar.html).toContain('Noor Clinic');
    expect(ar.subject).toMatch(/[؀-ۿ]/);
  });

  it('shows the server-computed countdown and the trial end date, formatted for the language', () => {
    const en = render('FOLLOW_UP', enCtx);
    expect(en.subject).toBe('10 days left in your free trial');
    expect(en.html).toContain('>10<');
    expect(en.html).toContain('days left');
    expect(en.html).toContain('15 June 2026');
    const ar = render('FOLLOW_UP', arCtx);
    expect(ar.subject).toBe('متبقٍ 10 أيام في فترتك التجريبية');
    expect(ar.html).toContain('2026');
  });

  it('uses the right singular/plural for one day left (en) and Arabic number agreement', () => {
    expect(render('FINAL', enCtx, { daysRemaining: 1 }).subject).toBe('Your free trial ends in 1 day');
    expect(render('FINAL', arCtx, { daysRemaining: 1 }).subject).toContain('يوم واحد');
    expect(render('FINAL', arCtx, { daysRemaining: 2 }).subject).toContain('يومان');
    expect(render('FINAL', arCtx, { daysRemaining: 14 }).subject).toContain('14 يومًا');
  });

  it('WELCOME has no satisfaction question; FOLLOW_UP and FINAL ask it with five rating links', () => {
    const welcome = render('WELCOME', enCtx);
    expect(welcome.html).not.toContain('?rating=');
    expect(welcome.html).not.toContain('How satisfied');
    for (const stage of ['FOLLOW_UP', 'FINAL'] as Stage[]) {
      const out = render(stage, enCtx);
      expect(out.html).toContain('How satisfied are you');
      for (let n = 1; n <= 5; n++) {
        expect(out.html).toContain(`href="https://app.test/app/trial-feedback?rating=${n}"`);
      }
      expect(out.html).toContain('Share your feedback');
      expect(out.text).toContain('https://app.test/app/trial-feedback');
    }
  });

  it('the primary button matches the stage: dashboard for welcome/follow-up, billing for the final notice', () => {
    expect(render('WELCOME', enCtx).html).toContain('href="https://app.test/app/dashboard"');
    expect(render('FOLLOW_UP', enCtx).html).toContain('href="https://app.test/app/dashboard"');
    const final = render('FINAL', enCtx);
    expect(final.html).toContain('href="https://app.test/app/billing"');
    expect(final.html).toContain('Choose a plan');
  });

  it('the footer links to notification settings, and nothing marketing is added (no unsubscribe)', () => {
    for (const ctx of [enCtx, arCtx]) {
      const out = render('FOLLOW_UP', ctx);
      expect(out.html).toContain('href="https://app.test/app/notifications-inbox?prefs=1"');
      expect(out.html.toLowerCase()).not.toContain('unsubscribe');
      expect(out.text).toContain('https://app.test/app/notifications-inbox?prefs=1');
    }
  });
});

describe('EMAIL_TEMPLATES — trial_engagement: client safety, RTL, escaping, resilience', () => {
  type Stage = 'WELCOME' | 'FOLLOW_UP' | 'FINAL';
  const STAGES: Stage[] = ['WELCOME', 'FOLLOW_UP', 'FINAL'];
  const base = (stage: Stage, over: Record<string, unknown> = {}) => ({
    stage,
    name: 'Sara',
    clinicName: 'Noor Clinic',
    daysRemaining: 10,
    durationDays: 14,
    progressPercent: 29,
    endsOn: '2026-06-15',
    ...over,
  });
  const render = (stage: Stage, ctx: RenderContext, over: Record<string, unknown> = {}) =>
    renderEmail('trial_engagement', base(stage, over), ctx);

  it('is a self-contained, client-safe document: tables + inline CSS, no script, no external assets', () => {
    for (const stage of STAGES) {
      const { html } = render(stage, enCtx);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<link|<style|@import|javascript:/i);
      expect(html).not.toMatch(/<img|url\(/i);
      expect(html).toContain('<table role="presentation"');
      expect(html).toContain('max-width:560px'); // responsive container
    }
  });

  it('Arabic renders right-to-left, with the low/high rating captions on the matching sides', () => {
    const ar = render('FOLLOW_UP', arCtx).html;
    expect(ar).toContain('dir="rtl"');
    // the first cell of an RTL table sits on the right, so the "low" caption aligns right
    expect(ar).toMatch(/<td align="right"[^>]*>غير راضٍ<\/td><td align="left"[^>]*>راضٍ جدًا<\/td>/);
    const en = render('FOLLOW_UP', enCtx).html;
    expect(en).toMatch(/<td align="left"[^>]*>Not satisfied<\/td><td align="right"[^>]*>Very satisfied<\/td>/);
  });

  it('draws the progress bar from the server percentage, clamped, with no empty cells at the ends', () => {
    const bar = (pct: unknown) => render('FOLLOW_UP', enCtx, { progressPercent: pct }).html;
    const FILLED = 'style="background:#0f766e;height:8px';
    const REST = 'style="background:#e5e9f0;height:8px';
    expect(bar(29)).toContain('width="29%"');
    expect(bar(29)).toContain('width="71%"');
    expect(bar(0)).not.toContain(FILLED);
    expect(bar(0)).toContain('width="100%"');
    expect(bar(100)).not.toContain(REST);
    expect(bar(250)).not.toContain(REST); // clamped to 100
    expect(bar(-40)).not.toContain(FILLED); // clamped to 0
    expect(bar('not a number')).not.toContain(FILLED);
  });

  it('escapes every caller-supplied value — clinic name, owner name and date text cannot inject markup', () => {
    for (const ctx of [enCtx, arCtx]) {
      const out = render('FOLLOW_UP', ctx, {
        clinicName: '<script>alert(1)</script>"><img src=x onerror=alert(2)>',
        name: '<b onmouseover=alert(3)>Sara</b>',
        endsOn: '"><script>alert(4)</script>',
      });
      expect(out.html).not.toContain('<script>alert');
      expect(out.html).not.toContain('<img src=x');
      expect(out.html).not.toContain('<b onmouseover');
      expect(out.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    }
  });

  it('degrades gracefully with only a stage: no "undefined", no "NaN"', () => {
    for (const stage of STAGES) {
      for (const ctx of [enCtx, arCtx]) {
        const out = renderEmail('trial_engagement', { stage }, ctx);
        for (const part of [out.subject, out.html, out.text]) {
          expect(part).not.toContain('undefined');
          expect(part).not.toContain('NaN');
        }
        expect(out.html.length).toBeGreaterThan(500);
      }
    }
  });

  it('treats an unknown stage as a follow-up rather than failing', () => {
    expect(render('FOLLOW_UP', enCtx, { stage: 'WHAT' }).html).toContain('How is your free trial going?');
  });

  it('the plain-text alternative carries the headline facts', () => {
    const { text } = render('FINAL', enCtx);
    expect(text).toContain('Your free trial ends soon');
    expect(text).toContain('Hi Sara,');
    expect(text).toContain('10 days left');
    expect(text).toContain('https://app.test/app/billing');
  });

  it('the retired trial_ending template is gone and trial_engagement replaces it', () => {
    expect(Object.keys(EMAIL_TEMPLATES)).not.toContain('trial_ending');
    expect(Object.keys(EMAIL_TEMPLATES)).toContain('trial_engagement');
  });
});

// Owner decision D4 — the clinic's AUTOMATIC trial adds three copy variants.
describe('EMAIL_TEMPLATES — trial_engagement: the automatic-trial stages (REMINDER / ENDING / ENDED)', () => {
  type Stage = 'REMINDER' | 'ENDING' | 'ENDED';
  const STAGES: Stage[] = ['REMINDER', 'ENDING', 'ENDED'];
  const vars = (stage: Stage, over: Record<string, unknown> = {}) => ({
    stage,
    name: 'Sara',
    clinicName: 'Noor Clinic',
    daysRemaining: 7,
    durationDays: 14,
    progressPercent: 50,
    endsOn: '2026-06-15',
    ...over,
  });
  const render = (stage: Stage, ctx: RenderContext, over: Record<string, unknown> = {}) =>
    renderEmail('trial_engagement', vars(stage, over), ctx);

  it.each(STAGES)('%s renders in both languages with a distinct subject and the clinic named', (stage) => {
    const en = render(stage, enCtx);
    const ar = render(stage, arCtx);
    expect(en.subject).not.toBe(ar.subject);
    expect(ar.subject).toMatch(/[؀-ۿ]/);
    expect(en.html).toContain('Noor Clinic');
    expect(ar.html).toContain('dir="rtl"');
  });

  it.each(STAGES)('%s has NO satisfaction question — a clinic trial has no feedback record to attach it to', (stage) => {
    const { html, text } = render(stage, enCtx);
    expect(html).not.toContain('/app/trial-feedback');
    expect(text).not.toContain('/app/trial-feedback');
  });

  it('REMINDER (day 7) shows the real days left and points at the dashboard', () => {
    const en = render('REMINDER', enCtx, { daysRemaining: 7 });
    expect(en.subject).toBe('7 days left in your free trial');
    expect(en.html).toContain('https://app.test/app/dashboard');
  });

  it('ENDING (days 10 and 13) reads true for any days left and points at billing', () => {
    expect(render('ENDING', enCtx, { daysRemaining: 4 }).subject).toBe(
      'Your free trial ends in 4 days',
    );
    expect(render('ENDING', enCtx, { daysRemaining: 1 }).subject).toBe(
      'Your free trial ends in 1 day',
    );
    expect(render('ENDING', enCtx).html).toContain('https://app.test/app/billing');
  });

  it('ENDED says "subscribe now" in both languages, links to billing and shows no countdown', () => {
    const en = render('ENDED', enCtx, { daysRemaining: 0, progressPercent: 100 });
    expect(en.subject).toBe('Your free trial has ended — subscribe now');
    expect(en.html).toContain('Subscribe now');
    expect(en.html).toContain('https://app.test/app/billing');
    expect(en.html).toContain('15 June 2026');
    // no "0 days left" card and no full progress bar
    expect(en.html).not.toContain('days left');
    expect(en.html).not.toContain('of your trial has passed');
    expect(en.text).not.toContain('days left');

    const ar = render('ENDED', arCtx, { daysRemaining: 0, progressPercent: 100 });
    expect(ar.subject).toBe('انتهت فترتك التجريبية — اشترك الآن');
    expect(ar.html).toContain('اشترك الآن');
  });

  it('never prints undefined / NaN for any stage with no variables at all', () => {
    for (const stage of STAGES) {
      for (const ctx of [enCtx, arCtx]) {
        const out = renderEmail('trial_engagement', { stage }, ctx);
        for (const part of [out.subject, out.html, out.text]) {
          expect(part).not.toContain('undefined');
          expect(part).not.toContain('NaN');
        }
      }
    }
  });
});

// SUB-19 — the lock points that used to pass in silence, and a corrected warning.
describe('EMAIL_TEMPLATES — the lock notices and the corrected grace warning (D2)', () => {
  it('grace_expired tells the clinic it is locked and links to billing', () => {
    const en = renderEmail('subscription_grace_expired', { name: 'Sara', graceEndsAt: '2026-06-15' }, enCtx);
    expect(en.subject).toBe('Your grace period has ended — access is locked');
    expect(en.html).toContain('locked');
    expect(en.html).toContain('https://app.test/app/billing');
    expect(renderEmail('subscription_grace_expired', { name: 'Sara' }, arCtx).subject).toContain('مُقفل');
  });

  it('subscription_ended names the plan and says subscribe again', () => {
    const en = renderEmail('subscription_ended', { name: 'Sara', planName: 'Pro', endsAt: '2026-06-15' }, enCtx);
    expect(en.html).toContain('Pro');
    expect(en.html).toContain('Subscribe now');
  });

  it('grace_ending_soon no longer promises read access or "paused billable actions" — after grace it is a full lock', () => {
    for (const ctx of [enCtx, arCtx]) {
      const out = renderEmail('subscription_grace_ending_soon', { name: 'Sara', graceEndsAt: '2026-06-15' }, ctx);
      expect(out.html).not.toContain('fully accessible');
      expect(out.html).not.toContain('billable actions');
      expect(out.html).not.toContain('متاحة بالكامل');
    }
    expect(
      renderEmail('subscription_grace_ending_soon', { name: 'Sara', graceEndsAt: '2026-06-15' }, enCtx).html,
    ).toContain('locked');
  });
});
