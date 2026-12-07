import { describe, expect, it } from "vitest";
import { buildInvitationEmail } from "@/lib/users/invitation-email";

const LINK = "https://hr.example.test/invite/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const base = { to: "neha@example.test", inviteeName: "Neha Joshi", organizationName: "TheTrustCoffee", roleLabel: "Employee", link: LINK, days: 7 };

describe("the invitation email", () => {
  it("goes to the invited address with the link, the role, the organisation and the expiry", () => {
    const m = buildInvitationEmail(base);
    expect(m.to).toBe("neha@example.test");
    expect(m.subject).toBe("Your invitation to join TheTrustCoffee on CafeOS");
    expect(m.text).toContain("Hello Neha Joshi,");
    expect(m.text).toContain("join TheTrustCoffee on CafeOS as an Employee.");
    expect(m.text).toContain("works once and stops working after 7 days");
    expect(m.text.split("\n")).toContain(LINK);
    expect(m.html).toContain(`<a href="${LINK}">`);
    expect(m.text).toMatch(/ignore this email/);
  });

  it("uses the right article for each role", () => {
    expect(buildInvitationEmail({ ...base, roleLabel: "HR Manager" }).text).toContain("as an HR Manager.");
    expect(buildInvitationEmail({ ...base, roleLabel: "Super Admin" }).text).toContain("as a Super Admin.");
  });

  it("keeps typed names to one line and out of the HTML's structure", () => {
    const m = buildInvitationEmail({ ...base, inviteeName: 'Eve\r\nBcc: x@evil.test <script>alert("1")</script>', organizationName: "Cafe\r\nSubject: hacked & <b>Co</b>" });
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.subject).toBe("Your invitation to join Cafe Subject: hacked & <b>Co</b> on CafeOS");
    expect(m.text.split("\n")[0]).toBe('Hello Eve Bcc: x@evil.test <script>alert("1")</script>,');
    expect(m.html).not.toContain("<script>");
    expect(m.html).not.toContain("<b>");
    expect(m.html).toContain("&lt;script&gt;");
    expect(m.html).toContain("hacked &amp; &lt;b&gt;Co&lt;/b&gt;");
  });

  it("still reads sensibly without a name or an organisation name", () => {
    const m = buildInvitationEmail({ ...base, inviteeName: "  ", organizationName: "" });
    expect(m.text.split("\n")[0]).toBe("Hello,");
    expect(m.subject).toBe("Your invitation to join your organisation on CafeOS");
  });
});
