// "Forgot password" without a database: the email, the public pages, the security headers and the sign-in notice.
import { describe, expect, it } from "vitest";
import { PASSWORD_RESET_MESSAGE } from "@/lib/auth/login-messages";
import { buildPasswordResetEmail } from "@/lib/auth/password-reset-email";
import { decideGate } from "@/lib/auth/proxy-gate";
import { routeHeaders } from "@/lib/security/headers";

describe("forgot password", () => {
  it("writes an email with the link, the time limit and what to do if it was not you, with names made safe", () => {
    const link = "https://hr.example.test/reset-password/" + "a".repeat(43);
    const m = buildPasswordResetEmail({ to: "priya@example.test", name: "Priya <b>Rao</b>\r\nBcc: x", link, minutes: 30 });
    expect(m.to).toBe("priya@example.test");
    expect(m.subject).toBe("Reset your CafeOS password");
    expect(m.text).toContain(link);
    expect(m.text).toContain("30 minutes");
    expect(m.text).toMatch(/did not ask for this/);
    expect(m.text).not.toMatch(/\r|\nBcc/);
    expect(m.html).toContain("Priya &lt;b&gt;Rao&lt;/b&gt; Bcc: x");
    expect(m.html).not.toContain("<b>");
  });

  it("lets people who cannot sign in open the forgot-password and reset pages, and nothing next to them", () => {
    const open = (pathname: string) => decideGate({ pathname, search: "", hasSessionCookie: false }).kind;
    expect(open("/forgot-password")).toBe("allow");
    expect(open("/reset-password/" + "a".repeat(43))).toBe("allow");
    expect(open("/reset-password")).toBe("redirect");
    expect(open("/forgot-password-admin")).toBe("redirect");
  });

  it("never sends a reset link to another site or a shared cache", () => {
    const rule = routeHeaders({ isProduction: true, nonce: "x" } as never).find((r) => r.source === "/reset-password/:path*");
    expect(rule?.headers).toEqual(expect.arrayContaining([{ key: "Referrer-Policy", value: "same-origin" }, { key: "Cache-Control", value: "no-store" }]));
  });

  it("tells the person on the sign-in page what happened", () => {
    expect(PASSWORD_RESET_MESSAGE).toMatch(/signed out everywhere.*new password/);
  });
});
