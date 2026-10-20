import { Hono } from 'hono';
import {
  BOUNDED_JSON_BODY_POLICIES,
  boundedJsonBodyFailureResponse,
  readBoundedJsonBody,
} from '../bounded-json-body.js';
import { escapeHtml, sanitizeHeader, sendTransactionalEmail } from '../email.js';

const router = new Hono();

router.post('/', async (c) => {
  try {
    const parsedBody = await readBoundedJsonBody(
      c.req.raw,
      BOUNDED_JSON_BODY_POLICIES.contactRequest
    );
    if (parsedBody.ok === false) return boundedJsonBodyFailureResponse(c, parsedBody);
    const payload = parsedBody.value as Record<string, string | undefined>;
    const { name, email, phone, company, notes, subject, description, honeypot } = payload;

    // Silent discard for bots triggering honeypot
    if (honeypot) {
      console.warn('Spam bot caught via honeypot field in contact request');
      return c.json({ success: true });
    }

    const recipient = (
      process.env.DEMO_NOTIFICATION_EMAIL ||
      process.env.SMTP_USER ||
      'ronslink@gmail.com'
    ).trim();

    const notesValue = notes ?? description ?? 'N/A';
    const mailSubject = subject
      ? sanitizeHeader(subject)
      : `[TypeForge] New Contact Request: ${sanitizeHeader(name)}`;

    const textBody = `
New Contact Request for TypeForge:
-------------------------------
Name: ${name ?? ''}
Email: ${email ?? ''}
Phone: ${phone ?? ''}
Company: ${company ?? ''}
Notes/Description: ${notesValue}
`;

    const htmlBody = `
    <html>
      <body style="font-family: Arial, sans-serif; color: #333; line-height: 1.6;">
        <h2 style="color: #2563eb; border-bottom: 2px solid #2563eb; padding-bottom: 8px;">
          New TypeForge Contact Request
        </h2>
        <table style="border-collapse: collapse; width: 100%; max-width: 600px;">
          <tr>
            <td style="padding: 8px; font-weight: bold; width: 160px; border-bottom: 1px solid #eee;">Name:</td>
            <td style="padding: 8px; border-bottom: 1px solid #eee;">${escapeHtml(name)}</td>
          </tr>
          <tr>
            <td style="padding: 8px; font-weight: bold; border-bottom: 1px solid #eee;">Email:</td>
            <td style="padding: 8px; border-bottom: 1px solid #eee;"><a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></td>
          </tr>
          <tr>
            <td style="padding: 8px; font-weight: bold; border-bottom: 1px solid #eee;">Phone:</td>
            <td style="padding: 8px; border-bottom: 1px solid #eee;"><a href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a></td>
          </tr>
          <tr>
            <td style="padding: 8px; font-weight: bold; border-bottom: 1px solid #eee;">Company:</td>
            <td style="padding: 8px; border-bottom: 1px solid #eee;">${escapeHtml(company)}</td>
          </tr>
          <tr>
            <td style="padding: 8px; font-weight: bold; border-bottom: 1px solid #eee; vertical-align: top;">Notes/Description:</td>
            <td style="padding: 8px; border-bottom: 1px solid #eee; white-space: pre-wrap;">${escapeHtml(notesValue)}</td>
          </tr>
        </table>
      </body>
    </html>
    `;

    const result = await sendTransactionalEmail({
      to: recipient,
      subject: mailSubject,
      text: textBody,
      html: htmlBody,
      replyTo: email ? sanitizeHeader(email) : undefined,
    });

    if (!result.sent) {
      console.warn('Email provider configuration missing:', result.skipped);
      return c.json(
        { error: 'Email configuration is missing. Could not send email.' },
        502
      );
    }

    console.log(`Contact request email dispatched successfully via ${result.provider}`);
    return c.json({ success: true });
  } catch (error) {
    console.error('Error dispatching contact request email:', error);
    return c.json(
      { error: 'Failed to dispatch email. Please try again later.' },
      502
    );
  }
});

export default router;
