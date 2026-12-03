import { describe, expect, it } from "vitest";
import { signInMessage } from "./sign-in-error";

describe("signInMessage", () => {
  it("never blames the password when nothing reached the server", () => {
    const m = signInMessage({ message: "Failed to fetch" }, 8);
    expect(m).toContain("تعذّر الوصول إلى الخادم");
    expect(m).not.toContain("غير صحيحة");
  });

  it("treats a 5xx as unreachable, not as bad credentials", () => {
    expect(signInMessage({ status: 503, message: "upstream" }, 8)).toContain("تعذّر الوصول");
  });

  it("names a rate limit as a wait, not a lockout", () => {
    const m = signInMessage({ status: 429, code: "over_request_rate_limit" }, 8);
    expect(m).toContain("انتظر دقيقة");
    expect(m).toContain("لا يوجد قفل");
  });

  it("explains how the login is spelled on bad credentials", () => {
    const m = signInMessage({ status: 400, code: "invalid_credentials" }, 8);
    expect(m).toContain("رقم الهاتف كاملاً");
  });

  it("warns about the zero-padding ONLY for a short password", () => {
    const short = signInMessage({ status: 400, code: "invalid_credentials" }, 3);
    const long = signInMessage({ status: 400, code: "invalid_credentials" }, 9);
    expect(short).toContain("تُكمَّل بأصفار");
    expect(long).not.toContain("تُكمَّل بأصفار");
  });

  it("does not warn about padding when the field was left empty", () => {
    expect(signInMessage({ status: 400, code: "invalid_credentials" }, 0)).not.toContain("تُكمَّل بأصفار");
  });

  it("reports a banned or unconfirmed account as itself", () => {
    expect(signInMessage({ code: "user_banned", status: 400 }, 8)).toContain("موقوف");
    expect(signInMessage({ code: "email_not_confirmed", status: 400 }, 8)).toContain("غير مُفعَّل");
  });

  it("surfaces an unknown cause instead of hiding it", () => {
    expect(signInMessage({ code: "weird_new_thing", status: 418 }, 8)).toContain("weird_new_thing");
    expect(signInMessage(null, 8)).toContain("فشل تسجيل الدخول");
  });

  it("uses western digits, per the project's rule", () => {
    const m = signInMessage({ status: 400, code: "invalid_credentials" }, 3);
    expect(m).toContain("6");
    expect(m).not.toMatch(/[٠-٩]/);
  });
});
