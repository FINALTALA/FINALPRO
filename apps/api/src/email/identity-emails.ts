import { emailPage } from './email-page';
import { EmailKind, EmailMessage } from './email-transport';

/**
 * «هوية البريد»: the identity messages - Arabic first, short, transactional.
 * No marketing, no tracking, no links: a code is typed on the site.
 * A notice never carries a code or anything else the reader could use.
 * Layout: email-page.ts (a code is shown large, with its lifetime).
 */
const SITE = 'VIA';

function codeMessage(
  kind: EmailKind,
  to: string,
  subject: string,
  eyebrow: string,
  title: string,
  lead: string,
  code: string,
  minutes: number,
): EmailMessage {
  return {
    kind,
    to,
    subject,
    ...emailPage({
      variant: 'code',
      eyebrow,
      title,
      lines: [lead],
      code: {
        value: code,
        label: 'الرمز',
        caption: `صالح لمدة ${minutes} دقائق، ولمرة واحدة فقط.`,
      },
      notes: [
        'لا تشاركي هذا الرمز مع أي أحد، فلن يطلبه منك فريق VIA أبدًا.',
        'إن لم تطلبيه فتجاهلي هذه الرسالة، ولن يتغيّر شيء في حسابك.',
      ],
    }),
  };
}

export const identityEmails = {
  signupCode: (to: string, code: string, minutes: number) =>
    codeMessage(
      'signup_code',
      to,
      `رمز تأكيد بريدك في ${SITE}`,
      'تأكيد البريد',
      'أكّدي بريدك لإكمال إنشاء حسابك',
      'أدخلي هذا الرمز في صفحة التأكيد لإكمال إنشاء حسابك.',
      code,
      minutes,
    ),
  passwordResetCode: (to: string, code: string, minutes: number) =>
    codeMessage(
      'password_reset_code',
      to,
      `رمز تعيين كلمة المرور في ${SITE}`,
      'استعادة كلمة المرور',
      'رمز تعيين كلمة مرور جديدة',
      'طُلب تعيين كلمة مرور جديدة لحسابك. أدخلي هذا الرمز لإكمال ذلك.',
      code,
      minutes,
    ),
  emailSetCode: (to: string, code: string, minutes: number) =>
    codeMessage(
      'email_set_code',
      to,
      `رمز تأكيد البريد الجديد في ${SITE}`,
      'البريد الجديد',
      'أكّدي بريدك الجديد',
      'لربط هذا البريد بحسابك، أدخلي هذا الرمز في صفحة البريد الإلكتروني.',
      code,
      minutes,
    ),
  /** to the OLD (verified) address after a change - no code, no new address */
  emailChangedNotice: (to: string): EmailMessage => ({
    kind: 'email_changed_notice',
    to,
    subject: `تنبيه أمان: تغيّر بريد حسابك في ${SITE}`,
    ...emailPage({
      variant: 'notice',
      eyebrow: 'تنبيه أمان',
      title: 'تغيّر بريد حسابك',
      lines: [
        'تغيّر البريد الإلكتروني المرتبط بحسابك، ولن يُستعمل هذا البريد للدخول بعد الآن.',
        'إن لم تقومي بهذا التغيير، فتواصلي مع دعم المنصة فورًا.',
      ],
    }),
  }),
  /** someone asked to use an address that already belongs to an account */
  addressInUseNotice: (to: string): EmailMessage => ({
    kind: 'address_in_use_notice',
    to,
    subject: `محاولة استعمال بريدك في ${SITE}`,
    ...emailPage({
      variant: 'notice',
      eyebrow: 'تنبيه',
      title: 'محاولة استعمال بريدك',
      lines: [
        'طلب أحدهم إنشاء حساب أو ربط حساب بهذا البريد، لكنه مرتبط بحسابك أصلًا، فلم نغيّر شيئًا.',
        'إن كنتِ أنتِ، فسجّلي الدخول بهذا البريد، أو استعملي «نسيتِ كلمة المرور؟».',
        'إن لم تكوني أنتِ، فلا داعي لأي إجراء.',
      ],
    }),
  }),
};
