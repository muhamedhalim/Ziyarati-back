import { WHATSAPP_TEMPLATE_VARIABLE_SOURCE as SRC } from '../../whatsapp.constants';
import { EX, FamilySpec, call, link } from '../template-library.family';

/**
 * Marketing families: occasions, offers, seasonal campaigns, win-back,
 * birthdays, awareness and general announcements. All proposed as MARKETING
 * because that is what they are — greetings, promotions and general content
 * not tied to the patient's own booking. Sending them requires the patient's
 * marketing consent, and each automatically carries the opt-out footer and
 * a leading "stop" quick reply (see `expandFamily`).
 *
 * Offer values (discount, end date, service, doctor joining…) are left
 * UNBOUND on purpose: the clinic types them, so a template can never go out
 * with placeholder text.
 */

const NAME_CLINIC = {
  '1': SRC.PATIENT_FIRST_NAME,
  '2': SRC.CLINIC_NAME,
} as const;
const A = EX.ar;
const E = EX.en;

/** Greeting with name + clinic only (the common occasion shape). */
function greeting(
  family: string,
  title: { ar: string; en: string },
  occasion: FamilySpec['occasion'],
  ar: { header: string; body: string },
  en: { header: string; body: string },
  opts: {
    withCall?: boolean;
    group?: FamilySpec['group'];
    description?: { ar: string; en: string };
  } = {},
): FamilySpec {
  return {
    family,
    group: opts.group ?? 'saudi_occasions',
    category: 'MARKETING',
    rationale: 'greeting',
    title,
    description: opts.description ?? {
      ar: `تهنئة ${title.ar} باسم المريض والعيادة.`,
      en: `${title.en} greeting with the patient and clinic name.`,
    },
    mapping: { ...NAME_CLINIC },
    occasion,
    ar: {
      ...ar,
      examples: [A.name, A.clinic],
      buttons: opts.withCall ? [call('ar')] : [],
    },
    en: {
      ...en,
      examples: [E.name, E.clinic],
      buttons: opts.withCall ? [call('en')] : [],
    },
  };
}

export const MARKETING_FAMILIES: FamilySpec[] = [
  // ─────────────────────── Saudi holidays & occasions ─────────────────────── //
  greeting(
    'founding_day_greeting',
    { ar: 'يوم التأسيس', en: 'Saudi Founding Day' },
    { calendar: 'gregorian', month: 2, day: 22 },
    {
      header: 'يوم التأسيس السعودي',
      body:
        'مرحباً {{1}}، بمناسبة يوم التأسيس يهنئكم فريق {{2}} بذكرى تأسيس الدولة السعودية، ونستذكر معاً ثلاثة قرون من الفخر والاعتزاز.\n' +
        'دمتم ودام الوطن بخير وعافية.',
    },
    {
      header: 'Saudi Founding Day',
      body:
        'Hello {{1}}, on Saudi Founding Day the team at {{2}} celebrates with you three centuries of heritage and pride.\n' +
        'Wishing you and our nation lasting health and prosperity.',
    },
  ),
  greeting(
    'flag_day_greeting',
    { ar: 'يوم العلم', en: 'Saudi Flag Day' },
    { calendar: 'gregorian', month: 3, day: 11 },
    {
      header: 'يوم العلم السعودي',
      body:
        'مرحباً {{1}}، في يوم العلم يشارككم فريق {{2}} الاعتزاز برايتنا الخضراء، رمز التوحيد والعزة والوحدة.\n' +
        'كل عام ووطننا شامخ ورايته خفاقة.',
    },
    {
      header: 'Saudi Flag Day',
      body:
        'Hello {{1}}, on Saudi Flag Day the team at {{2}} shares your pride in our green flag, a symbol of unity and dignity.\n' +
        'May our nation and its flag always fly high.',
    },
  ),
  greeting(
    'national_day_greeting',
    { ar: 'اليوم الوطني', en: 'Saudi National Day' },
    { calendar: 'gregorian', month: 9, day: 23 },
    {
      header: 'اليوم الوطني السعودي',
      body:
        'مرحباً {{1}}، يهنئكم فريق {{2}} باليوم الوطني السعودي، ونسأل الله أن يديم على وطننا الأمن والازدهار.\n' +
        'كل عام وأنتم ووطننا بخير وصحة.',
    },
    {
      header: 'Saudi National Day',
      body:
        'Hello {{1}}, the team at {{2}} wishes you a happy Saudi National Day. May our country continue to enjoy security and prosperity.\n' +
        'Wishing you good health always.',
    },
  ),
  greeting(
    'ramadan_greeting',
    { ar: 'حلول شهر رمضان', en: 'Start of Ramadan' },
    { calendar: 'hijri', hijriMonth: 9, hijriDay: 1 },
    {
      header: 'رمضان كريم',
      body:
        'مرحباً {{1}}، يبارك لكم فريق {{2}} بحلول شهر رمضان المبارك، أعاده الله عليكم بالصحة والعافية.\n' +
        'ننصحكم بشرب كمية كافية من الماء بين الإفطار والسحور، وسنكون في خدمتكم طوال الشهر الكريم.',
    },
    {
      header: 'Ramadan Kareem',
      body:
        'Hello {{1}}, the team at {{2}} wishes you a blessed Ramadan filled with health and peace.\n' +
        'Remember to drink enough water between iftar and suhoor. We are here for you throughout the holy month.',
    },
  ),
  greeting(
    'ramadan_last_ten',
    { ar: 'العشر الأواخر من رمضان', en: 'Last ten nights of Ramadan' },
    { calendar: 'hijri', hijriMonth: 9, hijriDay: 21 },
    {
      header: 'العشر الأواخر من رمضان',
      body:
        'مرحباً {{1}}، مع دخول العشر الأواخر من رمضان يسأل فريق {{2}} الله أن يتقبل منكم صالح الأعمال.\n' +
        'حافظوا على نوم كافٍ وغذاء متوازن لتستمتعوا بهذه الليالي المباركة بصحة ونشاط.',
    },
    {
      header: 'The last ten nights of Ramadan',
      body:
        'Hello {{1}}, as the last ten nights of Ramadan begin, the team at {{2}} prays that your worship is accepted.\n' +
        'Keep a balanced diet and enough rest to enjoy these blessed nights in good health.',
    },
  ),
  greeting(
    'eid_al_fitr_greeting',
    { ar: 'عيد الفطر', en: 'Eid al-Fitr' },
    { calendar: 'hijri', hijriMonth: 10, hijriDay: 1 },
    {
      header: 'عيد الفطر المبارك',
      body:
        'مرحباً {{1}}، يهنئكم فريق {{2}} بعيد الفطر المبارك، تقبل الله منا ومنكم صالح الأعمال.\n' +
        'كل عام وأنتم بخير وصحة وسعادة.',
    },
    {
      header: 'Eid al-Fitr Mubarak',
      body:
        'Hello {{1}}, the team at {{2}} wishes you and your family a joyful Eid al-Fitr. May Allah accept your fasting and prayers.\n' +
        'Eid Mubarak and good health to you all.',
    },
  ),
  greeting(
    'eid_al_adha_greeting',
    { ar: 'عيد الأضحى', en: 'Eid al-Adha' },
    { calendar: 'hijri', hijriMonth: 12, hijriDay: 10 },
    {
      header: 'عيد الأضحى المبارك',
      body:
        'مرحباً {{1}}، يهنئكم فريق {{2}} بعيد الأضحى المبارك، أعاده الله عليكم وعلى أسرتكم بالخير واليمن والبركات.\n' +
        'كل عام وأنتم بخير.',
    },
    {
      header: 'Eid al-Adha Mubarak',
      body:
        'Hello {{1}}, the team at {{2}} wishes you and your loved ones a blessed Eid al-Adha full of joy and good health.\n' +
        'Eid Mubarak to you and your family.',
    },
  ),
  greeting(
    'hajj_season_health',
    { ar: 'موسم الحج', en: 'Hajj season' },
    { calendar: 'hijri', hijriMonth: 11 },
    {
      header: 'موسم الحج',
      body:
        'مرحباً {{1}}، مع اقتراب موسم الحج يتمنى فريق {{2}} لضيوف الرحمن حجاً مبروراً.\n' +
        'ننصح بأخذ التطعيمات المطلوبة قبل السفر، وشرب الماء باستمرار، والوقاية من الشمس. يسعدنا تقديم الاستشارة قبل رحلتكم.',
    },
    {
      header: 'Hajj season',
      body:
        'Hello {{1}}, as Hajj season approaches, the team at {{2}} wishes all pilgrims an accepted Hajj.\n' +
        'Get the required vaccinations before travelling, stay hydrated and protect yourself from the sun. We are happy to advise you before your journey.',
    },
    {
      withCall: true,
      description: {
        ar: 'تهنئة ونصائح صحية للحجاج قبل السفر (يُرسل في ذي القعدة).',
        en: 'Greeting and health tips for pilgrims before travel (send in Dhu al-Qadah).',
      },
    },
  ),
  greeting(
    'umrah_season_health',
    { ar: 'موسم العمرة', en: 'Umrah season' },
    { calendar: 'hijri', hijriMonth: 1 },
    {
      header: 'موسم العمرة',
      body:
        'مرحباً {{1}}، إن كنت تخطط لأداء العمرة فإن فريق {{2}} يذكّرك بالاستعداد الصحي الجيد للرحلة.\n' +
        'احرص على أدويتك المعتادة، والحذاء المريح، وشرب الماء بكثرة. تقبل الله طاعتكم.',
    },
    {
      header: 'Umrah season',
      body:
        'Hello {{1}}, if you are planning to perform Umrah, the team at {{2}} reminds you to prepare well for the journey.\n' +
        'Pack your regular medicines, wear comfortable shoes and drink plenty of water. May Allah accept your worship.',
    },
    {
      description: {
        ar: 'نصائح صحية للمعتمرين (موسم العمرة يبدأ بعد الحج، من محرم).',
        en: 'Health tips for Umrah pilgrims (the season opens after Hajj, from Muharram).',
      },
    },
  ),
  greeting(
    'new_year_greeting',
    { ar: 'العام الميلادي الجديد', en: 'Gregorian New Year' },
    { calendar: 'gregorian', month: 1, day: 1 },
    {
      header: 'عام ميلادي جديد',
      body:
        'مرحباً {{1}}، يتمنى لكم فريق {{2}} عاماً ميلادياً جديداً مليئاً بالصحة والعافية.\n' +
        'ابدأ عامك بفحص دوري يطمئنك على صحتك، ونحن في خدمتك دائماً.',
    },
    {
      header: 'Happy New Year',
      body:
        'Hello {{1}}, the team at {{2}} wishes you a new year full of health and wellbeing.\n' +
        'Start the year with a routine check-up for peace of mind. We are always here for you.',
    },
    { withCall: true },
  ),

  // ─────────────────────────── Seasonal campaigns ─────────────────────────── //
  greeting(
    'back_to_school_checkup',
    { ar: 'العودة إلى المدارس', en: 'Back to school' },
    { calendar: 'seasonal', months: [8] },
    {
      header: 'العودة إلى المدارس',
      body:
        'مرحباً {{1}}، مع العودة إلى المدارس يدعوكم {{2}} للاطمئنان على صحة أطفالكم بفحص شامل يشمل النظر والأسنان والتطعيمات.\n' +
        'للحجز تواصلوا معنا عبر الزر أدناه.',
    },
    {
      header: 'Back to school',
      body:
        'Hello {{1}}, with schools reopening, {{2}} invites you to check your children’s health with a full check-up covering eyesight, teeth and vaccinations.\n' +
        'Use the button below to book.',
    },
    {
      withCall: true,
      group: 'seasonal_campaigns',
      description: {
        ar: 'حملة فحص الأطفال قبل بداية العام الدراسي.',
        en: 'Children’s check-up campaign before the school year.',
      },
    },
  ),
  greeting(
    'summer_health_campaign',
    { ar: 'صيف صحي', en: 'Healthy summer' },
    { calendar: 'seasonal', months: [6, 7] },
    {
      header: 'صيف صحي',
      body:
        'مرحباً {{1}}، مع ارتفاع درجات الحرارة ينصحكم فريق {{2}} بشرب الماء بكثرة وتجنب التعرض المباشر للشمس وقت الظهيرة.\n' +
        'إن احتجت إلى استشارة قبل السفر في الإجازة فنحن في خدمتك.',
    },
    {
      header: 'A healthy summer',
      body:
        'Hello {{1}}, as temperatures rise, the team at {{2}} recommends drinking plenty of water and avoiding direct midday sun.\n' +
        'If you need advice before travelling this holiday, we are here for you.',
    },
    {
      withCall: true,
      group: 'seasonal_campaigns',
      description: {
        ar: 'نصائح الصيف والسفر.',
        en: 'Summer and travel health tips.',
      },
    },
  ),
  {
    family: 'white_friday_offer',
    group: 'seasonal_campaigns',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'عروض الجمعة البيضاء', en: 'White Friday offers' },
    description: {
      ar: 'عرض موسمي — نسبة الخصم وتاريخ الانتهاء تكتبهما العيادة.',
      en: 'Seasonal offer — the clinic writes the discount and end date.',
    },
    occasion: { calendar: 'seasonal', months: [11] },
    mapping: { ...NAME_CLINIC },
    ar: {
      header: 'عروض الجمعة البيضاء',
      body:
        'مرحباً {{1}}، بمناسبة الجمعة البيضاء يقدّم {{2}} خصماً بنسبة {{3}} على مجموعة مختارة من الخدمات، ويستمر العرض حتى {{4}}.\n' +
        'تطبق الشروط والأحكام، ولمعرفة التفاصيل اضغط على الزر أدناه.',
      examples: [A.name, A.clinic, '20%', '30 نوفمبر'],
      buttons: [link('تفاصيل العرض')],
    },
    en: {
      header: 'White Friday offers',
      body:
        'Hello {{1}}, this White Friday {{2}} is offering {{3}} off selected services until {{4}}.\n' +
        'Terms and conditions apply. Tap the button below for details.',
      examples: [E.name, E.clinic, '20%', '30 November'],
      buttons: [link('Offer details')],
    },
  },

  // ─────────────────────────── Offers & discounts ─────────────────────────── //
  {
    family: 'clinic_special_offer',
    arKey: 'clinic_special_offer',
    arName: 'clinic_special_offer_ar',
    purposeKey: 'clinicSpecialOffer',
    group: 'offers',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'عرض خاص من العيادة', en: 'Clinic special offer' },
    description: {
      ar: 'عرض على خدمة محددة حتى تاريخ معين.',
      en: 'An offer on one service until a set date.',
    },
    // {{3}} (the offer) and {{4}} (its end date) are the clinic's to write.
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، يقدّم {{2}} عرضاً خاصاً على {{3}} حتى {{4}}.\n' +
        'للتفاصيل والشروط، اضغط على الزر أدناه.',
      examples: [A.name, A.clinic, 'الكشف الأول', '31 أكتوبر'],
      buttons: [link('تفاصيل العرض')],
    },
    en: {
      body:
        'Hello {{1}}, {{2}} has a special offer on {{3}} until {{4}}.\n' +
        'For details and terms, tap the button below.',
      examples: [E.name, E.clinic, 'your first consultation', '31 October'],
      buttons: [link('Offer details')],
    },
  },
  {
    family: 'discount_offer',
    group: 'offers',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'خصم على خدمة', en: 'Service discount' },
    description: {
      ar: 'قيمة الخصم والخدمة وتاريخ الانتهاء تكتبها العيادة، مع زر للحجز.',
      en: 'The clinic writes the discount, service and end date; includes a booking button.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      header: 'عرض خاص لك',
      body:
        'مرحباً {{1}}، يسعد {{2}} أن يقدّم لك خصماً بقيمة {{3}} على خدمة {{4}}، والعرض ساري حتى تاريخ {{5}}.\n' +
        'للحجز والاستفسار عن التفاصيل والشروط، اضغط على الزر أدناه.',
      examples: [A.name, A.clinic, '15%', 'تنظيف الأسنان', '15 ديسمبر'],
      buttons: [link('احجز الآن')],
    },
    en: {
      header: 'A special offer for you',
      body:
        'Hello {{1}}, the team at {{2}} is pleased to offer you {{3}} off {{4}}, valid until {{5}}.\n' +
        'Tap the button below to book and to see the full terms.',
      examples: [E.name, E.clinic, '15%', 'teeth cleaning', '15 December'],
      buttons: [link('Book now')],
    },
  },

  // ─────────────────────────── After the visit (marketing) ─────────────────────────── //
  {
    family: 'post_visit_followup',
    arKey: 'post_visit_followup',
    arName: 'post_visit_followup_ar',
    purposeKey: 'postVisitFollowup',
    group: 'post_visit',
    category: 'MARKETING',
    // Invites another booking — Meta classifies that as MARKETING.
    rationale: 'invites_rebooking',
    title: {
      ar: 'شكر بعد الزيارة مع دعوة للحجز',
      en: 'Thank-you with booking invitation',
    },
    description: {
      ar: 'شكر بعد الزيارة يدعو لحجز زيارة أخرى (لذلك تسويقي).',
      en: 'Thanks the patient and invites another booking (hence marketing).',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، شكراً لزيارتك {{2}}.\n' +
        'إذا احتجت إلى أي مساعدة بخصوص موعدك أو رغبت في حجز زيارة أخرى، يسعد فريق العيادة مساعدتك.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, thank you for visiting {{2}}.\n' +
        'If you need any help with your appointment or would like to book another visit, our team is happy to help.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },
  {
    family: 'followup_booking_invitation',
    arKey: 'followup_booking_invitation',
    arName: 'followup_booking_invitation_ar',
    purposeKey: 'followupBookingInvitation',
    group: 'post_visit',
    category: 'MARKETING',
    rationale: 'invites_rebooking',
    title: { ar: 'دعوة لحجز موعد متابعة', en: 'Follow-up booking invitation' },
    description: {
      ar: 'دعوة عامة لحجز متابعة.',
      en: 'A general invitation to book a follow-up.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، إذا رغبت في حجز موعد متابعة لدى {{2}}، يسعدنا مساعدتك في اختيار الوقت المناسب.\n' +
        'اضغط على الزر أدناه للتواصل مع فريق العيادة.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, if you would like to book a follow-up visit at {{2}}, we are happy to help you find a suitable time.\n' +
        'Tap the button below to reach our team.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────────── Welcome ─────────────────────────────── //
  {
    family: 'new_patient_welcome',
    group: 'welcome',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'ترحيب بمريض جديد', en: 'Welcome a new patient' },
    description: {
      ar: 'رسالة ترحيب تعرّف بخدمات العيادة (تسويقية).',
      en: 'Welcome message introducing the clinic’s services (marketing).',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      header: 'أهلاً بك',
      body:
        'مرحباً {{1}}، أهلاً بك في عائلة {{2}}.\n' +
        'يسعد فريقنا الطبي خدمتك، ويمكنك التعرف على خدماتنا وحجز موعدك القادم بسهولة عبر الزر أدناه.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      header: 'Welcome',
      body:
        'Hello {{1}}, welcome to the {{2}} family.\n' +
        'Our medical team is glad to care for you. Use the button below to learn about our services and book your next visit.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────── Re-engagement ─────────────────────────── //
  {
    family: 'patient_reengagement',
    arKey: 'patient_reengagement',
    arName: 'patient_reengagement_ar',
    purposeKey: 'patientReengagement',
    group: 'reengagement',
    category: 'MARKETING',
    rationale: 'winback',
    title: {
      ar: 'إعادة تواصل مع مريض غير نشط',
      en: 'Re-engage an inactive patient',
    },
    description: {
      ar: 'دعوة لطيفة للعودة إلى العيادة.',
      en: 'A gentle invitation back to the clinic.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، يتطلع فريق {{2}} لخدمتك مرة أخرى.\n' +
        'إذا رغبت في حجز موعد جديد أو كان لديك أي استفسار عن خدمات العيادة، تواصل معنا عبر الزر أدناه.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, the team at {{2}} looks forward to seeing you again.\n' +
        'If you would like to book a new appointment or have any question about our services, contact us with the button below.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },
  {
    family: 'checkup_due_reengagement',
    group: 'reengagement',
    category: 'MARKETING',
    rationale: 'winback',
    title: { ar: 'تذكير بالفحص الدوري', en: 'Routine check-up nudge' },
    description: {
      ar: 'لمرضى لم يزوروا العيادة منذ فترة.',
      en: 'For patients who have not visited for a while.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، مضى وقت منذ زيارتك الأخيرة إلى {{2}}.\n' +
        'الفحص الدوري يساعد على اكتشاف المشكلات الصحية مبكراً، ويسعدنا ترتيب موعد يناسبك.',
      examples: [A.name, A.clinic],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, it has been a while since your last visit to {{2}}.\n' +
        'A routine check-up helps catch health problems early, and we would be glad to arrange a time that suits you.',
      examples: [E.name, E.clinic],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────────── Feedback ─────────────────────────────── //
  {
    family: 'clinic_rating_request',
    group: 'feedback',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'طلب تقييم العيادة', en: 'Ask for a clinic review' },
    description: {
      ar: 'يدعو لتقييم العيادة عبر رابط (مثل صفحة التقييمات).',
      en: 'Invites a public review through a link (e.g. your reviews page).',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، نتمنى أن تكون تجربتك مع {{2}} قد نالت رضاك.\n' +
        'يسعدنا أن تشاركنا تقييمك عبر الرابط أدناه، فرأيك يساعد المرضى الآخرين ويساعدنا على التطور.',
      examples: [A.name, A.clinic],
      buttons: [link('قيّم تجربتك')],
    },
    en: {
      body:
        'Hello {{1}}, we hope you were happy with your experience at {{2}}.\n' +
        'We would love your review through the link below. Your opinion helps other patients and helps us improve.',
      examples: [E.name, E.clinic],
      buttons: [link('Leave a review')],
    },
  },

  // ─────────────────────────────── Birthdays ─────────────────────────────── //
  greeting(
    'birthday_greeting',
    { ar: 'تهنئة عيد الميلاد', en: 'Birthday greeting' },
    undefined,
    {
      header: 'يوم ميلاد سعيد',
      body:
        'مرحباً {{1}}، يتمنى لك فريق {{2}} عاماً جديداً مليئاً بالصحة والسعادة.\n' +
        'كل عام وأنت بخير، ونسعد دائماً بخدمتك.',
    },
    {
      header: 'Happy birthday',
      body:
        'Hello {{1}}, the team at {{2}} wishes you a new year of life full of health and happiness.\n' +
        'Many happy returns. It is always a pleasure to care for you.',
    },
    {
      group: 'birthdays',
      description: {
        ar: 'تهنئة بيوم الميلاد (تناسب قاعدة أعياد الميلاد).',
        en: 'Birthday greeting (fits the birthday rule).',
      },
    },
  ),
  {
    family: 'birthday_gift_offer',
    group: 'birthdays',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'هدية عيد الميلاد', en: 'Birthday gift offer' },
    description: {
      ar: 'تهنئة مع خصم — القيمة وتاريخ الانتهاء تكتبهما العيادة.',
      en: 'Greeting with a discount — the clinic writes the value and end date.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      header: 'يوم ميلاد سعيد',
      body:
        'مرحباً {{1}}، بمناسبة يوم ميلادك يهديك {{2}} خصماً بقيمة {{3}} على خدماتنا حتى {{4}}.\n' +
        'كل عام وأنت بخير، وللحجز اضغط على الزر أدناه.',
      examples: [A.name, A.clinic, '10%', 'نهاية الشهر'],
      buttons: [link('احجز الآن')],
    },
    en: {
      header: 'Happy birthday',
      body:
        'Hello {{1}}, for your birthday {{2}} is giving you {{3}} off our services until {{4}}.\n' +
        'Many happy returns. Tap the button below to book.',
      examples: [E.name, E.clinic, '10%', 'the end of the month'],
      buttons: [link('Book now')],
    },
  },

  // ───────────────────────────── Announcements ───────────────────────────── //
  {
    family: 'holiday_working_hours',
    group: 'announcements',
    category: 'MARKETING',
    // A clinic-wide notice not tied to the patient's own booking: Meta treats
    // that as marketing, so it is not proposed as UTILITY.
    rationale: 'announcement',
    title: { ar: 'مواعيد العمل في الإجازات', en: 'Holiday working hours' },
    description: {
      ar: 'الإجازة والمواعيد تكتبهما العيادة (مثل: إجازة عيد الفطر).',
      en: 'The clinic writes the holiday and the hours (e.g. Eid al-Fitr break).',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      header: 'مواعيد العمل',
      body:
        'مرحباً {{1}}، يود {{2}} إعلامكم بمواعيد العمل خلال {{3}}، وهي كالتالي: {{4}}.\n' +
        'نتمنى لكم إجازة سعيدة، ونسعد بخدمتكم دائماً.',
      examples: [
        A.name,
        A.clinic,
        'إجازة عيد الفطر',
        'من 4 مساءً إلى 10 مساءً',
      ],
      buttons: [],
    },
    en: {
      header: 'Working hours',
      body:
        'Hello {{1}}, {{2}} would like to share our working hours during {{3}}, which are: {{4}}.\n' +
        'We wish you a happy holiday and look forward to serving you.',
      examples: [E.name, E.clinic, 'the Eid al-Fitr holiday', '4 PM to 10 PM'],
      buttons: [],
    },
  },
  {
    family: 'new_doctor_announcement',
    group: 'announcements',
    category: 'MARKETING',
    rationale: 'announcement',
    title: { ar: 'انضمام طبيب جديد', en: 'New doctor joins' },
    description: {
      ar: 'اسم الطبيب والتخصص تكتبهما العيادة.',
      en: 'The clinic writes the doctor’s name and specialty.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، يسر {{2}} الإعلان عن انضمام {{3}} إلى فريقنا الطبي في تخصص {{4}}.\n' +
        'للحجز أو الاستفسار تواصل معنا عبر الزر أدناه.',
      examples: [A.name, A.clinic, 'د. نورة', 'طب الأطفال'],
      buttons: [call('ar')],
    },
    en: {
      body:
        'Hello {{1}}, {{2}} is pleased to announce that {{3}} has joined our medical team in {{4}}.\n' +
        'To book or ask a question, contact us with the button below.',
      examples: [E.name, E.clinic, 'Dr. Noura', 'paediatrics'],
      buttons: [call('en')],
    },
  },

  // ─────────────────────────────── Packages ─────────────────────────────── //
  {
    family: 'package_renewal_offer',
    group: 'packages',
    category: 'MARKETING',
    rationale: 'promotional',
    title: { ar: 'عرض تجديد الباقة', en: 'Package renewal offer' },
    description: {
      ar: 'عرض لتجديد باقة منتهية — الخصم والتاريخ تكتبهما العيادة.',
      en: 'Offer to renew an ended package — the clinic writes the discount and date.',
    },
    mapping: { ...NAME_CLINIC },
    ar: {
      body:
        'مرحباً {{1}}، انتهت باقتك لدى {{2}}، ويسعدنا تقديم عرض خاص لتجديدها بخصم {{3}} حتى {{4}}.\n' +
        'للتفاصيل والحجز اضغط على الزر أدناه.',
      examples: [A.name, A.clinic, '10%', '15 ديسمبر'],
      buttons: [link('تفاصيل العرض')],
    },
    en: {
      body:
        'Hello {{1}}, your package at {{2}} has ended, and we are pleased to offer {{3}} off a renewal until {{4}}.\n' +
        'Tap the button below for details and booking.',
      examples: [E.name, E.clinic, '10%', '15 December'],
      buttons: [link('Offer details')],
    },
  },

  // ─────────────────────────── Health awareness ─────────────────────────── //
  greeting(
    'awareness_diabetes',
    { ar: 'اليوم العالمي للسكري', en: 'World Diabetes Day' },
    { calendar: 'gregorian', month: 11, day: 14 },
    {
      header: 'اليوم العالمي للسكري',
      body:
        'مرحباً {{1}}، بمناسبة اليوم العالمي للسكري يذكّركم فريق {{2}} بأهمية قياس السكر بشكل دوري، واتباع نظام غذائي متوازن، والمشي ثلاثين دقيقة يومياً.\n' +
        'الاكتشاف المبكر يحمي صحتك.',
    },
    {
      header: 'World Diabetes Day',
      body:
        'Hello {{1}}, on World Diabetes Day the team at {{2}} reminds you to check your blood sugar regularly, eat a balanced diet and walk thirty minutes a day.\n' +
        'Early detection protects your health.',
    },
    {
      withCall: true,
      group: 'health_awareness',
      description: {
        ar: 'توعية بالسكري (14 نوفمبر).',
        en: 'Diabetes awareness (14 November).',
      },
    },
  ),
  greeting(
    'awareness_breast_cancer',
    { ar: 'التوعية بسرطان الثدي', en: 'Breast cancer awareness' },
    { calendar: 'seasonal', months: [10] },
    {
      header: 'شهر التوعية بسرطان الثدي',
      body:
        'مرحباً {{1}}، في شهر التوعية بسرطان الثدي يذكّركم فريق {{2}} بأن الفحص الذاتي الشهري والكشف المبكر ينقذان الأرواح.\n' +
        'شاركوا هذه الرسالة مع من تحبون، واستشيروا الطبيب عن الفحص المناسب للعمر.',
    },
    {
      header: 'Breast cancer awareness month',
      body:
        'Hello {{1}}, during breast cancer awareness month the team at {{2}} reminds you that monthly self-checks and early screening save lives.\n' +
        'Share this with your loved ones, and ask your doctor which screening suits your age.',
    },
    {
      withCall: true,
      group: 'health_awareness',
      description: {
        ar: 'حملة أكتوبر للتوعية.',
        en: 'October awareness campaign.',
      },
    },
  ),
  greeting(
    'awareness_heart_health',
    { ar: 'اليوم العالمي للقلب', en: 'World Heart Day' },
    { calendar: 'gregorian', month: 9, day: 29 },
    {
      header: 'اليوم العالمي للقلب',
      body:
        'مرحباً {{1}}، بمناسبة اليوم العالمي للقلب ينصحكم فريق {{2}} بمتابعة ضغط الدم والكوليسترول، والإقلاع عن التدخين، والحركة اليومية.\n' +
        'قلبك يستحق الاهتمام.',
    },
    {
      header: 'World Heart Day',
      body:
        'Hello {{1}}, on World Heart Day the team at {{2}} encourages you to monitor your blood pressure and cholesterol, quit smoking and stay active every day.\n' +
        'Your heart deserves care.',
    },
    {
      withCall: true,
      group: 'health_awareness',
      description: {
        ar: 'توعية بصحة القلب (29 سبتمبر).',
        en: 'Heart health awareness (29 September).',
      },
    },
  ),
  greeting(
    'awareness_flu_vaccine',
    { ar: 'لقاح الإنفلونزا الموسمية', en: 'Seasonal flu vaccine' },
    { calendar: 'seasonal', months: [10, 11] },
    {
      header: 'موسم الإنفلونزا',
      body:
        'مرحباً {{1}}، مع بداية موسم الإنفلونزا يذكّركم فريق {{2}} بأهمية لقاح الإنفلونزا الموسمية، خاصة لكبار السن وأصحاب الأمراض المزمنة.\n' +
        'للاستفسار عن اللقاح تواصلوا معنا.',
    },
    {
      header: 'Flu season',
      body:
        'Hello {{1}}, as flu season starts, the team at {{2}} reminds you of the importance of the seasonal flu vaccine, especially for older adults and people with chronic conditions.\n' +
        'Contact us with any question about the vaccine.',
    },
    {
      withCall: true,
      group: 'health_awareness',
      description: {
        ar: 'تذكير توعوي باللقاح الموسمي.',
        en: 'Awareness reminder about the seasonal vaccine.',
      },
    },
  ),
];
