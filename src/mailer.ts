/**
 * Delivery. Cloudflare Email Service in the original spec; here it's a small
 * sender module with three transports: log (default), file, and smtp. No
 * provider-adapter framework — just a function, per the spec's intent.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config";
import { log, maskEmail } from "./logger";

export interface OutgoingEmail {
  to: string;
  from: string;
  replyTo?: string | null;
  subject: string;
  html?: string | null;
  text?: string | null;
  idempotencyKey: string;
  metadata: Record<string, string>;
}

export interface SendResult {
  providerMessageId?: string;
}

export interface Mailer {
  send(email: OutgoingEmail): Promise<SendResult>;
}

class LogMailer implements Mailer {
  async send(email: OutgoingEmail): Promise<SendResult> {
    log.info("email_delivered_log", {
      to: maskEmail(email.to),
      subject: email.subject,
      idempotencyKey: email.idempotencyKey,
    });
    const bar = "─".repeat(60);
    process.stdout.write(
      `${bar}\nTo: ${email.to}\nFrom: ${email.from}\nSubject: ${email.subject}\n${bar}\n` +
        `${email.text ?? email.html ?? "(no body)"}\n${bar}\n`,
    );
    return { providerMessageId: `log-${email.idempotencyKey}` };
  }
}

class FileMailer implements Mailer {
  constructor(private dir: string) {}
  async send(email: OutgoingEmail): Promise<SendResult> {
    mkdirSync(this.dir, { recursive: true });
    const safe = email.idempotencyKey.replace(/[^a-z0-9._-]/gi, "_");
    if (email.html) writeFileSync(join(this.dir, `${safe}.html`), email.html);
    if (email.text) writeFileSync(join(this.dir, `${safe}.txt`), email.text);
    writeFileSync(
      join(this.dir, `${safe}.json`),
      JSON.stringify({ ...email, html: undefined, text: undefined }, null, 2),
    );
    log.info("email_delivered_file", { to: maskEmail(email.to), dir: this.dir, key: safe });
    return { providerMessageId: `file-${safe}` };
  }
}

class SmtpMailer implements Mailer {
  constructor(private cfg: Config["smtp"]) {}
  async send(email: OutgoingEmail): Promise<SendResult> {
    if (!this.cfg.host) throw new Error("SMTP_HOST is not configured");
    // Lazy import so log/file delivery needs no email deps installed.
    const { createTransport } = await import("nodemailer");
    const transport = createTransport({
      host: this.cfg.host,
      port: this.cfg.port,
      secure: this.cfg.port === 465,
      auth: this.cfg.user ? { user: this.cfg.user, pass: this.cfg.pass ?? "" } : undefined,
    });
    const info = await transport.sendMail({
      to: email.to,
      from: email.from,
      replyTo: email.replyTo ?? undefined,
      subject: email.subject,
      html: email.html ?? undefined,
      text: email.text ?? undefined,
      headers: { "X-Idempotency-Key": email.idempotencyKey },
    });
    log.info("email_delivered_smtp", { to: maskEmail(email.to), messageId: info.messageId });
    return { providerMessageId: info.messageId };
  }
}

export function makeMailer(config: Config): Mailer {
  switch (config.delivery) {
    case "file":
      return new FileMailer(config.outboxDir);
    case "smtp":
      return new SmtpMailer(config.smtp);
    case "log":
    default:
      return new LogMailer();
  }
}
