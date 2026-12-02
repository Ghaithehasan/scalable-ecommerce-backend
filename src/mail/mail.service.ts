import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import * as nodemailer from 'nodemailer';

export interface SendMailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** How long a resolved SMTP address is reused before looking it up again. */
const ADDRESS_TTL_MS = 5 * 60_000;

/**
 * Sends real e-mail over SMTP.
 *
 * SMTP rather than a provider SDK on purpose: Mailtrap, Gmail, Brevo, Resend
 * and SendGrid all speak it, so switching provider is a change of environment
 * variables and never a change of code. No credential appears in this file.
 */
@Injectable()
export class MailService implements OnModuleInit {
  private readonly logger = new Logger(MailService.name);
  private host = '127.0.0.1';
  private port = 1025;
  private auth?: { user: string; pass: string };
  private transporter?: nodemailer.Transporter;
  private resolvedAt = 0;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    this.host = this.config.get<string>('MAIL_HOST') ?? '127.0.0.1';
    this.port = Number(this.config.get<string>('MAIL_PORT') ?? 1025);

    const user = this.config.get<string>('MAIL_USER');
    const pass = this.config.get<string>('MAIL_PASSWORD');
    // Mailpit accepts anonymous mail locally; a real provider always needs
    // credentials, so they are only attached when present.
    this.auth = user && pass ? { user, pass } : undefined;

    this.logger.log(`Mail transport configured for ${this.host}:${this.port}`);
  }

  async send(input: SendMailInput): Promise<string> {
    const from =
      this.config.get<string>('MAIL_FROM') ??
      'Scalable Store <no-reply@scalable-store.test>';

    try {
      return await this.deliver(from, input);
    } catch (error) {
      // A network-level failure may mean the address we cached has moved.
      // Drop it and give the job one immediate second chance before the
      // consumer's retry/DLQ machinery takes over.
      this.transporter = undefined;
      this.resolvedAt = 0;

      if (!isNetworkError(error)) {
        throw error;
      }

      this.logger.warn(
        `Re-resolving ${this.host} after a network error and retrying once`,
      );
      return this.deliver(from, input);
    }
  }

  private async deliver(from: string, input: SendMailInput): Promise<string> {
    const transporter = await this.transport();

    const info = await transporter.sendMail({
      from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
    });

    // The provider's id, so a delivery can be traced from our logs to theirs.
    return String(info.messageId);
  }

  /**
   * Builds (and reuses) the transport, resolving the SMTP host ourselves.
   *
   * Why resolve here instead of letting nodemailer do it: nodemailer calls
   * dns.resolve(), which queries the servers in Node's own resolver list. On a
   * machine where that list is a local stub that accepts queries and never
   * answers - Docker Desktop and several VPN clients install one - those
   * queries hang. nodemailer's own timeout then fires before its dns.lookup()
   * fallback can run, so every send fails with EDNS even though the rest of
   * the application is healthy, because every other driver uses dns.lookup().
   *
   * Looking the name up through the operating system and handing nodemailer a
   * literal address sidesteps that entirely. `tls.servername` keeps the real
   * hostname for certificate validation and SNI, so TLS is unaffected.
   */
  private async transport(): Promise<nodemailer.Transporter> {
    const fresh = Date.now() - this.resolvedAt < ADDRESS_TTL_MS;

    if (this.transporter && fresh) {
      return this.transporter;
    }

    const address = await this.resolveHost();

    this.transporter = nodemailer.createTransport({
      host: address,
      port: this.port,
      // 465 is implicit TLS; 587 and 2525 start plaintext and upgrade with
      // STARTTLS, which nodemailer does automatically.
      secure: this.port === 465,
      auth: this.auth,
      // Validate the certificate against the name, not the address.
      tls: { servername: this.host },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
    });

    this.resolvedAt = Date.now();
    return this.transporter;
  }

  private async resolveHost(): Promise<string> {
    if (isIP(this.host)) {
      return this.host;
    }

    try {
      const { address } = await lookup(this.host, { family: 4 });
      return address;
    } catch (error) {
      // A broken lookup is worth reporting, but the hostname is still worth a
      // try: wherever DNS is healthy, nodemailer resolves it perfectly well.
      this.logger.warn(
        `Could not resolve ${this.host} through the OS resolver: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return this.host;
    }
  }
}

function isNetworkError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  const { code } = error as { code: unknown };
  return (
    typeof code === 'string' &&
    [
      'EDNS',
      'ECONNRESET',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'ESOCKET',
      'EPIPE',
      'ENOTFOUND',
      'EAI_AGAIN',
    ].includes(code)
  );
}
