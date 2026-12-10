import { EmailMessage, EmailTransport } from './email-transport';

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const TIMEOUT_MS = 10_000;

/** "Name <address>" or "address" -> Brevo's sender object. */
export function parseSender(from: string): { email: string; name?: string } {
  const match = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(from);
  if (match) {
    return match[1] ? { name: match[1], email: match[2] } : { email: match[2] };
  }
  return { email: from.trim() };
}

/**
 * Brevo's transactional email API (POST /v3/smtp/email). The key comes
 * only from the environment (BREVO_API_KEY) and is sent only in Brevo's
 * own `api-key` header. A failure is reported by its HTTP status alone -
 * never Brevo's response body, never the message.
 */
export class BrevoEmailTransport implements EmailTransport {
  readonly name = 'brevo';

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: EmailMessage): Promise<void> {
    const response = await this.fetchImpl(BREVO_SEND_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'api-key': this.apiKey,
      },
      body: JSON.stringify({
        sender: parseSender(this.from),
        to: [{ email: message.to }],
        subject: message.subject,
        textContent: message.text,
        htmlContent: message.html,
        // transactional identity mail: no tracking pixels, no marketing tags
        tags: ['identity'],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Brevo refused the message (HTTP ${response.status})`);
    }
  }
}
