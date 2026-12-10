import { EmailKind, EmailMessage } from './email-transport';

/**
 * «هوية البريد»: the identity messages - Arabic first, short, transactional.
 * No marketing, no tracking, no links: a code is typed on the site.
 * A notice never carries a code or anything else the reader could use.
 */
const SITE = 'ViA';

function page(title: string, lines: string[]): { text: string; html: string } {
  const text = [title, '', ...lines, '', `فريق ${SITE}`].join('\n');
  const escape = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<!doctype html><html lang="ar" dir="rtl"><body style="font-family:Tahoma,Arial,sans-serif;line-height:1.7;color:#2d2620">
<h1 style="font-size:20px;margin:0 0 16px">${escape(title)}</h1>
${lines.map((l) => `<p style="margin:0 0 10px">${escape(l)}</p>`).join('\n')}
<p style="margin:20px 0 0;color:#6b5f5a">فريق ${SITE}</p>
</body></html>`;
  return { text, html };
}

function codeMessage(
  kind: EmailKind,
  to: string,
  subject: string,
  lead: string,
  code: string,
  minutes: number,
): EmailMessage {
  return {
    kind,
    to,
    subject,
    ...page(subject, [
      lead,
      `الرمز: ${code}`,
      `صالح لمدة ${minutes} دقائق ولمرة واحدة فقط.`,
      'لا تشاركي هذا الرمز مع أي أحد. إن لم تطلبيه فتجاهلي هذه الرسالة.',
    ]),
  };
}

export const identityEmails = {
  signupCode: (to: string, code: string, minutes: number) =>
    codeMessage(
      'signup_code',
      to,
      `رمز تأكيد بريدك في ${SITE}`,
      'لإكمال إنشاء حسابك، أدخلي هذا الرمز في صفحة التأكيد.',
      code,
      minutes,
    ),
  passwordResetCode: (to: string, code: string, minutes: number) =>
    codeMessage(
      'password_reset_code',
      to,
      `رمز تعيين كلمة المرور في ${SITE}`,
      'طُلب تعيين كلمة مرور جديدة لحسابك. أدخلي هذا الرمز لإكمال ذلك.',
      code,
      minutes,
    ),
  emailSetCode: (to: string, code: string, minutes: number) =>
    codeMessage(
      'email_set_code',
      to,
      `رمز تأكيد البريد الجديد في ${SITE}`,
      'لربط هذا البريد بحسابك، أدخلي هذا الرمز في صفحة البريد الإلكتروني.',
      code,
      minutes,
    ),
  /** to the OLD (verified) address after a change - no code, no new address */
  emailChangedNotice: (to: string): EmailMessage => ({
    kind: 'email_changed_notice',
    to,
    subject: `تنبيه أمان: تغيّر بريد حسابك في ${SITE}`,
    ...page(`تنبيه أمان: تغيّر بريد حسابك في ${SITE}`, [
      'تغيّر البريد الإلكتروني المرتبط بحسابك، ولن يُستعمل هذا البريد للدخول بعد الآن.',
      'إن لم تقومي بهذا التغيير، فتواصلي مع دعم المنصة فورًا.',
    ]),
  }),
  /** someone asked to use an address that already belongs to an account */
  addressInUseNotice: (to: string): EmailMessage => ({
    kind: 'address_in_use_notice',
    to,
    subject: `محاولة استعمال بريدك في ${SITE}`,
    ...page(`محاولة استعمال بريدك في ${SITE}`, [
      'طلب أحدهم إنشاء حساب أو ربط حساب بهذا البريد، لكنه مرتبط بحسابك أصلًا، فلم نغيّر شيئًا.',
      'إن كنتِ أنتِ، فسجّلي الدخول بهذا البريد، أو استعملي «نسيتِ كلمة المرور؟».',
      'إن لم تكوني أنتِ، فلا داعي لأي إجراء.',
    ]),
  }),
};
