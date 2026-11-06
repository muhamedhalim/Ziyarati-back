import { WHATSAPP_TEMPLATE_VARIABLE_SOURCE as SRC } from '../../whatsapp.constants';
import {
  EX,
  FamilySpec,
  call,
  reply,
  rescheduleLink,
} from '../template-library.family';

/**
 * Appointment lifecycle and clinical-care families. All UTILITY: each one
 * confirms, reminds or updates something about the patient's OWN booking or
 * visit, and none carries promotional wording (the catalog spec enforces it).
 *
 * Nothing clinical is ever a placeholder: no diagnosis, test name, result,
 * medicine or dose — those stay inside the clinic. A message only says that
 * something is due/ready and how to reach the clinic.
 */

const APPT = {
  '1': SRC.PATIENT_FIRST_NAME,
  '2': SRC.CLINIC_NAME,
  '3': SRC.APPOINTMENT_DATE,
  '4': SRC.APPOINTMENT_TIME,
} as const;
const NAME_CLINIC = {
  '1': SRC.PATIENT_FIRST_NAME,
  '2': SRC.CLINIC_NAME,
} as const;
const NAME_CLINIC_DATE = { ...NAME_CLINIC, '3': SRC.APPOINTMENT_DATE } as const;
const NAME_CLINIC_DOCTOR = { ...NAME_CLINIC, '3': SRC.DOCTOR_NAME } as const;

const A = EX.ar;
const E = EX.en;

export const CARE_FAMILIES: FamilySpec[] = [
  // ───────────────────────── Booking & confirmation ───────────────────────── //
  {
    family: 'appointment_confirmation',
    arKey: 'appointment_confirmation',
    arName: 'appointment_confirmation_ar',
    purposeKey: 'appointmentConfirmation',
    group: 'booking_confirmation',
    category: 'UTILITY',
    rationale: 'transactional',
    title: {
      ar: 'تأكيد الموعد مع رابط التغيير',
      en: 'Appointment confirmation with reschedule link',
    },
    description: {
      ar: 'يُرسل فور حجز الموعد، مع زر لتغيير الموعد.',
      en: 'Sent right after booking, with a button to reschedule.',
    },
    mapping: { ...APPT, button_0: SRC.RESCHEDULE_TOKEN },
    ar: {
      body:
        'مرحباً {{1}}، تم تأكيد موعدك في {{2}}.\n' +
        'التاريخ: {{3}}\n' +
        'الوقت: {{4}}\n' +
        'لتغيير موعدك استخدم الزر أدناه أو تواصل مع العيادة.',
      examples: [A.name, A.clinic, A.date, A.time],
      buttons: [rescheduleLink('تغيير الموعد')],
    },
    en: {
      body:
        'Hello {{1}}, your appointment at {{2}} is confirmed.\n' +
        'Date: {{3}}\n' +
        'Time: {{4}}\n' +
        'To change your appointment, use the button below or contact the clinic.',
      examples: [E.name, E.clinic, E.date, E.time],
      buttons: [rescheduleLink('Reschedule')],
    },
  },
  {
    family: 'appointment_booked_doctor',
    group: 'booking_confirmation',
    category: 'UTILITY',
    rationale: 'transactional',
    title: {
      ar: 'تأكيد الحجز مع اسم الطبيب',
      en: 'Booking confirmation with doctor',
    },
    description: {
      ar: 'تأكيد حجز يذكر الطبيب والتاريخ والوقت.',
      en: 'Booking confirmation naming the doctor, date and time.',
    },
    mapping: {
      ...NAME_CLINIC,
      '3': SRC.DOCTOR_NAME,
      '4': SRC.APPOINTMENT_DATE,
      '5': SRC.APPOINTMENT_TIME,
    },
    ar: {
      header: 'تأكيد الحجز',
      body:
        'مرحباً {{1}}، تم حجز موعدك في {{2}} مع {{3}}.\n' +
        'التاريخ: {{4}}\n' +
        'الوقت: {{5}}\n' +
        'سنرسل لك تذكيراً قبل الموعد، ويمكنك التواصل مع العيادة لأي استفسار.',
      examples: [A.name, A.clinic, A.doctor, A.date, A.time],
      buttons: [call('ar')],
    },
    en: {
      header: 'Booking confirmed',
      body:
        'Hello {{1}}, your appointment at {{2}} with {{3}} is booked.\n' +
        'Date: {{4}}\n' +
        'Time: {{5}}\n' +
        'We will send you a reminder before the visit. Contact the clinic with any questions.',
      examples: [E.name, E.clinic, E.doctor, E.date, E.time],
      buttons: [call('en')],
    },
  },

  // ───────────────────────────── Reminders ───────────────────────────── //
  {
    family: 'appointment_reminder_24h',
    arKey: 'appointment_reminder_24h',
    arName: 'appointment_reminder_24h',
    purposeKey: 'appointmentReminder24h',
    group: 'appointment_reminders',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير قبل الموعد بيوم', en: 'Reminder one day before' },
    description: {
      ar: 'تذكير بالموعد قبل 24 ساعة.',
      en: 'Appointment reminder 24 hours ahead.',
    },
    mapping: { ...APPT },
    ar: {
      body:
        'مرحباً {{1}}، نذكّرك بموعدك في {{2}} غداً {{3}} الساعة {{4}}.\n' +
        'إذا احتجت إلى تغيير الموعد، يرجى التواصل مع العيادة.',
      examples: [A.name, A.clinic, A.date, A.time],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, this is a reminder of your appointment at {{2}} tomorrow, {{3}} at {{4}}.\n' +
        'If you need to change it, please contact the clinic.',
      examples: [E.name, E.clinic, E.date, E.time],
      buttons: [call('en')],
    },
  },
  {
    family: 'appointment_reminder_same_day',
    group: 'appointment_reminders',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير بموعد اليوم', en: 'Same-day reminder' },
    description: {
      ar: 'تذكير صباح يوم الموعد مع اسم الطبيب.',
      en: 'Morning-of reminder with the doctor’s name.',
    },
    mapping: {
      ...NAME_CLINIC,
      '3': SRC.APPOINTMENT_TIME,
      '4': SRC.DOCTOR_NAME,
    },
    ar: {
      header: 'تذكير بموعد اليوم',
      body:
        'مرحباً {{1}}، نذكّرك بأن موعدك في {{2}} اليوم الساعة {{3}} مع {{4}}.\n' +
        'يرجى الحضور قبل الموعد بعشر دقائق، وإذا تعذّر حضورك فيرجى إبلاغ العيادة.',
      examples: [A.name, A.clinic, A.time, A.doctor],
      buttons: [call('ar')],
    },
    en: {
      header: 'Your appointment is today',
      body:
        'Hello {{1}}, a reminder that your appointment at {{2}} is today at {{3}} with {{4}}.\n' +
        'Please arrive ten minutes early, and let the clinic know if you cannot make it.',
      examples: [E.name, E.clinic, E.time, E.doctor],
      buttons: [call('en')],
    },
  },
  {
    family: 'appointment_reminder_week',
    group: 'appointment_reminders',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير قبل الموعد بأسبوع', en: 'Reminder one week before' },
    description: {
      ar: 'تذكير مبكر مع زر لتأكيد الحضور.',
      en: 'Early reminder with a button to confirm attendance.',
    },
    mapping: { ...APPT },
    ar: {
      body:
        'مرحباً {{1}}، نذكّرك بموعدك القادم في {{2}} يوم {{3}} الساعة {{4}}.\n' +
        'نرجو تأكيد حضورك بالضغط على الزر أدناه، أو التواصل مع العيادة لتغيير الموعد.',
      examples: [A.name, A.clinic, A.date, A.time],
      buttons: [reply('تأكيد الحضور'), call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, a reminder of your upcoming appointment at {{2}} on {{3}} at {{4}}.\n' +
        'Please confirm you will attend using the button below, or contact the clinic to change it.',
      examples: [E.name, E.clinic, E.date, E.time],
      buttons: [reply('I will attend'), call('en')],
    },
  },

  // ───────────────────────── Reschedule & cancel ───────────────────────── //
  {
    family: 'appointment_rescheduled',
    group: 'reschedule_cancel',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'إشعار تغيير الموعد', en: 'Appointment rescheduled' },
    description: {
      ar: 'يُبلغ المريض بالتاريخ والوقت الجديدين.',
      en: 'Tells the patient the new date and time.',
    },
    mapping: { ...APPT },
    ar: {
      header: 'تغيير موعد',
      body:
        'مرحباً {{1}}، تم تغيير موعدك في {{2}}، والموعد الجديد يوم {{3}} الساعة {{4}}.\n' +
        'إذا كان الموعد الجديد غير مناسب لك، يرجى التواصل مع العيادة.',
      examples: [A.name, A.clinic, A.date, A.time],
      buttons: [call('ar')],
    },
    en: {
      header: 'Appointment rescheduled',
      body:
        'Hello {{1}}, your appointment at {{2}} has been moved to {{3}} at {{4}}.\n' +
        'If the new time does not suit you, please contact the clinic.',
      examples: [E.name, E.clinic, E.date, E.time],
      buttons: [call('en')],
    },
  },
  {
    family: 'appointment_cancelled',
    group: 'reschedule_cancel',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'إشعار إلغاء الموعد', en: 'Appointment cancelled' },
    description: {
      ar: 'يؤكد إلغاء الموعد ويوضح طريقة الحجز البديل.',
      en: 'Confirms a cancellation and how to rebook.',
    },
    mapping: { ...NAME_CLINIC_DATE },
    ar: {
      header: 'إلغاء موعد',
      body:
        'مرحباً {{1}}، نود إعلامك بأنه تم إلغاء موعدك في {{2}} المحدد يوم {{3}}.\n' +
        'لتحديد موعد بديل أو لأي استفسار، يرجى التواصل مع العيادة.',
      examples: [A.name, A.clinic, A.date],
      buttons: [call('ar')],
    },
    en: {
      header: 'Appointment cancelled',
      body:
        'Hello {{1}}, your appointment at {{2}} on {{3}} has been cancelled.\n' +
        'To arrange another time or for any question, please contact the clinic.',
      examples: [E.name, E.clinic, E.date],
      buttons: [call('en')],
    },
  },
  {
    family: 'appointment_missed',
    group: 'reschedule_cancel',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'موعد فائت', en: 'Missed appointment' },
    description: {
      ar: 'يُرسل عند عدم حضور المريض لموعده.',
      en: 'Sent when the patient did not attend.',
    },
    mapping: { ...NAME_CLINIC_DATE },
    ar: {
      body:
        'مرحباً {{1}}، لاحظنا أنك لم تتمكن من حضور موعدك في {{2}} يوم {{3}}.\n' +
        'إذا رغبت في تحديد موعد آخر، يرجى التواصل مع العيادة وسيساعدك الفريق.',
      examples: [A.name, A.clinic, A.date],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, we noticed you could not attend your appointment at {{2}} on {{3}}.\n' +
        'If you would like another time, please contact the clinic and our team will help.',
      examples: [E.name, E.clinic, E.date],
      buttons: [call('en')],
    },
  },

  // ───────────────────────────── After the visit ───────────────────────────── //
  {
    family: 'post_visit_checkin',
    group: 'post_visit',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'الاطمئنان بعد الزيارة', en: 'Post-visit check-in' },
    description: {
      ar: 'سؤال عن حال المريض بعد زيارة محددة، دون أي دعوة للحجز.',
      en: 'Asks how the patient is after a specific visit — no booking push.',
    },
    mapping: { ...NAME_CLINIC_DATE },
    ar: {
      body:
        'مرحباً {{1}}، نأمل أن تكون بخير بعد زيارتك إلى {{2}} يوم {{3}}.\n' +
        'إذا لاحظت أي أعراض جديدة أو كان لديك سؤال عن التعليمات التي حصلت عليها، تواصل مع العيادة.',
      examples: [A.name, A.clinic, A.date],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, we hope you are well after your visit to {{2}} on {{3}}.\n' +
        'If you notice any new symptoms or have a question about your instructions, please contact the clinic.',
      examples: [E.name, E.clinic, E.date],
      buttons: [call('en')],
    },
  },

  // ───────────────────────── Case & procedure follow-up ───────────────────────── //
  {
    family: 'procedure_followup',
    group: 'case_followup',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'متابعة بعد إجراء طبي', en: 'Post-procedure follow-up' },
    description: {
      ar: 'متابعة حالة المريض بعد إجراء، مع التذكير بتعليمات الطبيب.',
      en: 'Checks on the patient after a procedure and points to the doctor’s instructions.',
    },
    mapping: { ...NAME_CLINIC_DATE, '4': SRC.DOCTOR_NAME },
    ar: {
      header: 'متابعة بعد الإجراء',
      body:
        'مرحباً {{1}}، يطمئن فريق {{2}} على حالتك بعد الإجراء الذي أجريته يوم {{3}}.\n' +
        'يرجى الالتزام بتعليمات {{4}}، والتواصل مع العيادة فوراً عند ملاحظة ألم شديد أو أي أعراض غير معتادة.',
      examples: [A.name, A.clinic, A.date, A.doctor],
      buttons: [call('ar')],
    },
    en: {
      header: 'After your procedure',
      body:
        'Hello {{1}}, the team at {{2}} is checking on you after your procedure on {{3}}.\n' +
        'Please follow the instructions from {{4}}, and contact the clinic straight away if you have severe pain or unusual symptoms.',
      examples: [E.name, E.clinic, E.date, E.doctor],
      buttons: [call('en')],
    },
  },
  {
    family: 'followup_due_reminder',
    group: 'case_followup',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير بموعد المراجعة', en: 'Follow-up visit due' },
    description: {
      ar: 'يذكّر بمراجعة أوصى بها الطبيب (يناسب قاعدة موعد المراجعة).',
      en: 'Reminds of a follow-up the doctor recommended (fits the follow-up-due rule).',
    },
    mapping: { ...NAME_CLINIC_DOCTOR },
    ar: {
      body:
        'مرحباً {{1}}، حان موعد المراجعة في {{2}} التي أوصى بها {{3}}.\n' +
        'يرجى التواصل مع العيادة لتحديد الوقت المناسب لك.',
      examples: [A.name, A.clinic, A.doctor],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, your follow-up visit at {{2}} recommended by {{3}} is now due.\n' +
        'Please contact the clinic to choose a time that suits you.',
      examples: [E.name, E.clinic, E.doctor],
      buttons: [call('en')],
    },
  },

  // ───────────────────────────── Lab tests ───────────────────────────── //
  {
    family: 'lab_test_reminder',
    group: 'lab_tests',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير بموعد التحاليل', en: 'Lab test reminder' },
    description: {
      ar: 'تذكير بموعد الفحوصات المخبرية وتعليمات التحضير، دون ذكر نوع التحليل.',
      en: 'Reminds of a lab appointment and preparation — never names the test.',
    },
    mapping: { ...APPT },
    ar: {
      header: 'تذكير بالتحاليل',
      body:
        'مرحباً {{1}}، نذكّرك بموعد إجراء الفحوصات المخبرية في {{2}} يوم {{3}} الساعة {{4}}.\n' +
        'يرجى اتباع تعليمات التحضير التي زوّدتك بها العيادة، مثل الصيام إن طُلب منك ذلك.',
      examples: [A.name, A.clinic, A.date, A.time],
      buttons: [call('ar')],
    },
    en: {
      header: 'Lab test reminder',
      body:
        'Hello {{1}}, a reminder of your lab tests at {{2}} on {{3}} at {{4}}.\n' +
        'Please follow the preparation instructions the clinic gave you, such as fasting if you were asked to.',
      examples: [E.name, E.clinic, E.date, E.time],
      buttons: [call('en')],
    },
  },
  {
    family: 'lab_results_ready',
    group: 'lab_tests',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'جاهزية نتائج التحاليل', en: 'Lab results ready' },
    description: {
      ar: 'يُبلغ بجاهزية النتائج فقط — لا تُرسل النتائج نفسها عبر واتساب.',
      en: 'Says results are ready — the results themselves are never sent on WhatsApp.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، نتائج الفحوصات الخاصة بك أصبحت جاهزة لدى {{2}}.\n' +
        'للاطلاع عليها ومناقشتها مع الطبيب، يرجى التواصل مع العيادة لتحديد الطريقة المناسبة.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, your test results are now ready at {{2}}.\n' +
        'To review them and discuss them with your doctor, please contact the clinic to arrange the best way.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },

  // ───────────────────── Medication & medical instructions ───────────────────── //
  {
    family: 'medication_reminder',
    group: 'medication_instructions',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير بالالتزام بالعلاج', en: 'Treatment-plan reminder' },
    description: {
      ar: 'تذكير عام بالالتزام بخطة العلاج، دون ذكر اسم الدواء أو الجرعة.',
      en: 'General reminder to follow the treatment plan — no medicine or dose named.',
    },
    mapping: { ...NAME_CLINIC_DOCTOR },
    ar: {
      header: 'تذكير بالعلاج',
      body:
        'مرحباً {{1}}، يذكّرك فريق {{2}} بالالتزام بالخطة العلاجية التي وصفها لك {{3}} في مواعيدها المحددة.\n' +
        'لا توقف أي دواء أو تغيّر جرعته قبل استشارة الطبيب، وتواصل معنا عند وجود أي استفسار.',
      examples: [A.name, A.clinic, A.doctor],
      buttons: [call('ar')],
    },
    en: {
      header: 'Treatment reminder',
      body:
        'Hello {{1}}, the team at {{2}} reminds you to follow the treatment plan prescribed by {{3}} on schedule.\n' +
        'Do not stop or change any medicine before talking to your doctor, and contact us with any question.',
      examples: [E.name, E.clinic, E.doctor],
      buttons: [call('en')],
    },
  },
  {
    family: 'pre_visit_instructions',
    group: 'medication_instructions',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تعليمات قبل الزيارة', en: 'Pre-visit instructions' },
    description: {
      ar: 'ما يحضره المريض معه وموعد الوصول.',
      en: 'What to bring and when to arrive.',
    },
    mapping: { ...NAME_CLINIC_DATE },
    ar: {
      header: 'تعليمات قبل الزيارة',
      body:
        'مرحباً {{1}}، استعداداً لموعدك في {{2}} يوم {{3}}، يرجى إحضار الهوية الوطنية وأي تقارير طبية أو أدوية تستخدمها حالياً.\n' +
        'ننصح بالحضور قبل الموعد بخمس عشرة دقيقة لإكمال الإجراءات.',
      examples: [A.name, A.clinic, A.date],
      buttons: [call('ar')],
    },
    en: {
      header: 'Before your visit',
      body:
        'Hello {{1}}, ahead of your appointment at {{2}} on {{3}}, please bring your ID and any medical reports or medicines you currently use.\n' +
        'We recommend arriving fifteen minutes early to complete registration.',
      examples: [E.name, E.clinic, E.date],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────────── Welcome ─────────────────────────────── //
  {
    family: 'new_patient_registration',
    group: 'welcome',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تأكيد تسجيل مريض جديد', en: 'New patient registration' },
    description: {
      ar: 'يؤكد فتح ملف المريض — بلا أي محتوى ترويجي.',
      en: 'Confirms the patient file was created — no promotional content.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، تم إنشاء ملفك في {{2}} بنجاح.\n' +
        'ستصلك تفاصيل مواعيدك والتذكيرات عبر هذه المحادثة، ويمكنك التواصل مع العيادة لأي استفسار.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, your patient file at {{2}} has been created.\n' +
        'Your appointment details and reminders will arrive in this chat, and you can contact the clinic with any question.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────────── Feedback ─────────────────────────────── //
  {
    family: 'visit_feedback_request',
    group: 'feedback',
    category: 'UTILITY',
    rationale: 'transaction_feedback',
    title: { ar: 'تقييم زيارة محددة', en: 'Rate a specific visit' },
    description: {
      ar: 'يسأل عن تجربة زيارة بعينها بثلاثة ردود سريعة. Meta قد يصنّفه تسويقياً — التصنيف النهائي لـ Meta.',
      en: 'Asks about one visit with three quick replies. Meta may classify it as marketing — Meta decides.',
    },
    mapping: { ...NAME_CLINIC_DATE },
    ar: {
      body:
        'مرحباً {{1}}، شكراً لزيارتك إلى {{2}} يوم {{3}}.\n' +
        'كيف تقيّم تجربتك؟ اختر أحد الردود أدناه لمساعدتنا على تحسين الخدمة.',
      examples: [A.name, A.clinic, A.date],
      buttons: [reply('ممتازة'), reply('جيدة'), reply('تحتاج إلى تحسين')],
    },
    en: {
      body:
        'Hello {{1}}, thank you for visiting {{2}} on {{3}}.\n' +
        'How would you rate your experience? Choose a reply below to help us improve our service.',
      examples: [E.name, E.clinic, E.date],
      buttons: [reply('Excellent'), reply('Good'), reply('Needs improvement')],
    },
  },

  // ───────────────────────────── Announcements ───────────────────────────── //
  {
    family: 'clinic_closure_notice',
    group: 'announcements',
    category: 'UTILITY',
    rationale: 'transactional',
    title: {
      ar: 'إغلاق طارئ يؤثر على موعد',
      en: 'Closure affecting an appointment',
    },
    description: {
      ar: 'يُرسل فقط لمن لديه موعد في يوم الإغلاق.',
      en: 'Only for patients booked on the closure day.',
    },
    mapping: { ...NAME_CLINIC_DATE },
    ar: {
      header: 'تنبيه بخصوص موعدك',
      body:
        'مرحباً {{1}}، نعتذر عن إغلاق {{2}} بشكل طارئ يوم {{3}}، مما يؤثر على موعدك المحدد في ذلك اليوم.\n' +
        'يرجى التواصل مع العيادة لاختيار موعد بديل يناسبك.',
      examples: [A.name, A.clinic, A.date],
      buttons: [call('ar')],
    },
    en: {
      header: 'About your appointment',
      body:
        'Hello {{1}}, we are sorry that {{2}} must close unexpectedly on {{3}}, which affects your appointment that day.\n' +
        'Please contact the clinic to choose another time that suits you.',
      examples: [E.name, E.clinic, E.date],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────────── Packages ─────────────────────────────── //
  {
    family: 'package_sessions_remaining',
    group: 'packages',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'رصيد جلسات الباقة', en: 'Package sessions remaining' },
    description: {
      ar: 'يُبلغ بعدد الجلسات المتبقية — العدد يُدخل عند الإرسال.',
      en: 'States the sessions left — the number is entered when sending.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      header: 'رصيد الباقة',
      body:
        'مرحباً {{1}}، نود إعلامك بأن عدد الجلسات المتبقية في باقتك لدى {{2}} هو {{3}} من إجمالي جلسات الباقة.\n' +
        'لحجز جلستك القادمة يرجى التواصل مع العيادة.',
      examples: [A.name, A.clinic, '4'],
      buttons: [call('ar')],
    },
    en: {
      header: 'Package balance',
      body:
        'Hello {{1}}, your package at {{2}} has {{3}} sessions remaining as of today.\n' +
        'To book your next session, please contact the clinic.',
      examples: [E.name, E.clinic, '4'],
      buttons: [call('en')],
    },
  },
  {
    family: 'package_expiry_reminder',
    group: 'packages',
    category: 'UTILITY',
    rationale: 'transactional',
    title: { ar: 'تذكير بانتهاء صلاحية الباقة', en: 'Package expiry reminder' },
    description: {
      ar: 'يذكّر بتاريخ انتهاء الباقة — التاريخ يُدخل عند الإرسال.',
      en: 'Reminds of the package end date — entered when sending.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، نذكّرك بأن صلاحية باقتك لدى {{2}} تنتهي بتاريخ {{3}}.\n' +
        'لاستخدام الجلسات المتبقية قبل انتهاء الصلاحية يرجى التواصل مع العيادة.',
      examples: [A.name, A.clinic, '30 نوفمبر 2026'],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, a reminder that your package at {{2}} expires on {{3}}.\n' +
        'To use your remaining sessions before then, please contact the clinic.',
      examples: [E.name, E.clinic, '30 November 2026'],
      buttons: [call('en')],
    },
  },
];
