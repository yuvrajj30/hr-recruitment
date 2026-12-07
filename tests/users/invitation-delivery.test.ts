import { createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createSmtpSender, type EmailSender } from "@/lib/email/sender";
import { chooseInvitationDelivery } from "@/lib/users/invitation-delivery";

const sender: EmailSender = { send: async () => undefined };

describe("how invitation links are delivered", () => {
  it("is off unless something is set up, and an email service always wins", () => {
    let made = 0;
    const make = () => (made++, sender);
    expect(chooseInvitationDelivery({ EMAIL_PROVIDER: "none", INVITATION_TEST_LINKS: "off" }, make)).toEqual({ mode: "off" });
    expect(chooseInvitationDelivery({ EMAIL_PROVIDER: "none", INVITATION_TEST_LINKS: "on" }, make)).toEqual({ mode: "test-links" });
    expect(made).toBe(0); // no mail connection is prepared when nothing will be sent
    expect(chooseInvitationDelivery({ EMAIL_PROVIDER: "smtp", INVITATION_TEST_LINKS: "off" }, make)).toEqual({ mode: "email", sender });
    expect(chooseInvitationDelivery({ EMAIL_PROVIDER: "smtp", INVITATION_TEST_LINKS: "on" }, make)).toEqual({ mode: "email", sender });
  });
});

describe("the SMTP sender", () => {
  const sockets: Socket[] = [];
  let close: (() => void) | undefined;
  afterEach(() => {
    for (const s of sockets) s.destroy();
    close?.();
  });

  // A mail server on this computer that offers no encryption. It records every command it is sent.
  async function plainServer() {
    const commands: string[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.write("220 test.local ESMTP\r\n");
      socket.on("data", (chunk) => {
        for (const line of chunk.toString("utf8").split("\r\n").filter(Boolean)) {
          commands.push(line);
          if (/^EHLO/i.test(line)) socket.write("250-test.local\r\n250 SIZE 1000000\r\n");
          else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () => server.close();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    return { port: address.port, commands };
  }

  const message = { to: "neha@example.test", subject: "Hello", text: "the link", html: "<p>the link</p>" };

  it("never sends a message, or the sign-in, over a connection that is not encrypted", async () => {
    const { port, commands } = await plainServer();
    const smtp = createSmtpSender({ host: "127.0.0.1", port, secure: false, user: "mailer", password: "smtp-pass-not-to-leak", from: "CafeOS <no-reply@example.test>" });
    await expect(smtp.send(message)).rejects.toThrow();
    const sent = commands.join("\n");
    expect(sent).not.toMatch(/^(AUTH|MAIL FROM|RCPT TO|DATA)/im);
    expect(sent).not.toContain("the link");
    expect(sent).not.toContain("neha@example.test");
    expect(sent).not.toContain(Buffer.from("smtp-pass-not-to-leak").toString("base64"));
  });

  it("refuses a recipient that is not one plain address, before connecting", async () => {
    const { port, commands } = await plainServer();
    const smtp = createSmtpSender({ host: "127.0.0.1", port, secure: false, from: "no-reply@example.test" });
    for (const to of ["a@example.test, b@example.test", "a@example.test\r\nBcc: b@example.test", "Name <a@example.test>", "a@example.test;b@example.test"]) {
      await expect(smtp.send({ ...message, to })).rejects.toThrow(/email_bad_recipient/);
    }
    expect(commands).toEqual([]);
  });
});
