import "server-only";

// Sending email. One small interface, so the rest of the app never knows which service is behind it and tests use a
// recorder. The only real service today is SMTP, which every mail provider offers.
//
// Nothing here logs a message, a recipient or a link: the caller logs only the error's name.

export type EmailMessage = { to: string; subject: string; text: string; html: string };

export type EmailSender = { send(message: EmailMessage): Promise<void> };

export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean; // true = TLS from the first byte (port 465); false = STARTTLS, which is then required
  user?: string;
  password?: string;
  from: string;
};

const TIMEOUT_MS = 10_000;

// A header value must be one line. Addresses and subjects are checked before they get here; this is the last guard.
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

export function createSmtpSender(config: SmtpConfig): EmailSender {
  type Transport = { sendMail(options: Record<string, unknown>): Promise<unknown> };
  let transport: Transport | undefined;
  return {
    async send(message) {
      if (/[\r\n,;<>\s]/.test(message.to)) throw new Error("email_bad_recipient");
      if (!transport) {
        const { createTransport } = await import("nodemailer");
        transport = createTransport({
          host: config.host,
          port: config.port,
          secure: config.secure,
          // Without TLS from the start, the connection must upgrade before anything is sent: never plain text.
          requireTLS: !config.secure,
          auth: config.user ? { user: config.user, pass: config.password ?? "" } : undefined,
          connectionTimeout: TIMEOUT_MS,
          greetingTimeout: TIMEOUT_MS,
          socketTimeout: TIMEOUT_MS,
          disableFileAccess: true,
          disableUrlAccess: true,
        }) as Transport;
      }
      await transport.sendMail({ from: config.from, to: message.to, subject: oneLine(message.subject), text: message.text, html: message.html });
    },
  };
}
