/**
 * What to tell someone whose sign-in failed.
 *
 * The screen used to answer every failure with one sentence — «فشل تسجيل الدخول
 * — تحقّق من البريد وكلمة المرور» — for a wrong password, an unknown username, a
 * dead connection and a rate limit alike. That one sentence cost two days of
 * guessing on a till that was never broken, because it never said which of
 * those four things had happened.
 *
 * Supabase deliberately returns the same `invalid_credentials` for an unknown
 * account and a wrong password, so nobody can use the form to discover who has
 * an account. That one cannot be split, and this does not try to. Everything
 * else can, and does.
 *
 * The zero-padding note matters more than it looks. The form sends a password
 * shorter than 6 characters padded with zeros (the cashier's «123» is stored as
 * «123000»), so a short password typed into the Supabase dashboard can never
 * match what the form sends. Anyone who sets a PIN there and then cannot log in
 * is hitting exactly that, and the screen now says so instead of letting them
 * conclude the system is broken.
 */

export type SignInFailure = {
  message?: string;
  code?: string;
  status?: number;
  name?: string;
} | null;

/** The length the form pads a short password up to. Mirrors SignInForm. */
export const MIN_PASSWORD_LEN = 6;

const NETWORK = /failed to fetch|networkerror|load failed|network request failed|err_|fetch failed/i;

export function signInMessage(err: SignInFailure, typedPasswordLength: number): string {
  const code = (err?.code ?? "").toLowerCase();
  const msg = err?.message ?? "";
  const status = err?.status ?? 0;

  // Nothing reached the server. Saying "check your password" here is the single
  // most misleading thing the screen can do, because the password is irrelevant.
  //
  // This needs POSITIVE evidence — a network-shaped message or a 5xx. A missing
  // status is absence of evidence, not evidence of an outage, and guessing
  // "the internet is down" is how a forgotten password sends someone to the
  // router for two days. An unknown cause falls through and says so.
  if (NETWORK.test(msg) || status >= 500) {
    return "تعذّر الوصول إلى الخادم — لم تُرسَل كلمة المرور إلى أي مكان. افحص الإنترنت ثم أعد المحاولة.";
  }

  if (status === 429 || code.includes("rate_limit") || /rate limit|too many/i.test(msg)) {
    return "محاولات كثيرة متتابعة — انتظر دقيقة ثم أعد المحاولة. لا يوجد قفل على الحساب.";
  }

  if (code === "user_banned") return "هذا الحساب موقوف — راجع المدير.";
  if (code === "email_not_confirmed") return "هذا الحساب غير مُفعَّل بعد — راجع المدير.";

  if (code === "invalid_credentials" || status === 400) {
    let out = "اسم الدخول أو كلمة المرور غير صحيحة. اسم الدخول هو رقم الهاتف كاملاً بلا مسافات وبلا +964، أو اسم المستخدم.";
    if (typedPasswordLength > 0 && typedPasswordLength < MIN_PASSWORD_LEN) {
      out +=
        ` وكلمة المرور الأقصر من ${MIN_PASSWORD_LEN} خانات تُكمَّل بأصفار إلى ${MIN_PASSWORD_LEN}` +
        ` قبل إرسالها — فإن ضبطتَها من لوحة Supabase فاضبطها بالصيغة المُكمَّلة.`;
    }
    return out;
  }

  // Never swallow an unknown cause: the code is what makes it diagnosable.
  const tail = code || (status ? String(status) : msg) || "سبب غير معروف";
  return `فشل تسجيل الدخول — ${tail}`;
}
