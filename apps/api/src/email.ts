import nodemailer from 'nodemailer';

/** Escape user-supplied values before interpolating them into HTML email bodies. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Strip CR/LF so user input cannot inject extra headers into the subject line. */
export function sanitizeHeader(value: unknown): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function getAppUrl(): string {
  const raw = (process.env.APP_URL || 'https://www.typingscholar.com').trim();
  return raw.replace(/\/+$/, '');
}

export interface TransactionalEmailInput {
  from?: string;
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

export interface EmailSendResult {
  sent: boolean;
  provider?: 'resend' | 'smtp';
  skipped?: string;
}

/**
 * Send a transactional email via Resend (primary) or SMTP (fallback).
 */
export async function sendTransactionalEmail({
  from,
  to,
  subject,
  html,
  text,
  replyTo,
}: TransactionalEmailInput): Promise<EmailSendResult> {
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const defaultFrom =
    (process.env.EMAIL_FROM || '').trim() ||
    'TypingScholar <notifications@typingscholar.com>';
  const sender = from?.trim() || defaultFrom;

  if (resendApiKey) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: sender,
        to: Array.isArray(to) ? to : [to],
        subject: sanitizeHeader(subject),
        html,
        ...(text ? { text } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
      }),
    });

    if (!response.ok) {
      throw new Error(`RESEND_SEND_FAILED_${response.status}`);
    }

    return { sent: true, provider: 'resend' };
  }

  // Fallback to SMTP if RESEND_API_KEY is not configured
  const smtpHost = process.env.SMTP_HOST || 'smtp.gmail.com';
  const smtpPort = parseInt(process.env.SMTP_PORT || '587', 10);
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPassword = (process.env.SMTP_PASSWORD || '').replace(/ /g, '').trim();
  const smtpFrom = process.env.SMTP_FROM_EMAIL || smtpUser || sender;

  if (!smtpUser || !smtpPassword) {
    return { sent: false, skipped: 'EMAIL_PROVIDER_NOT_CONFIGURED' };
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: {
      user: smtpUser,
      pass: smtpPassword,
    },
  });

  await transporter.sendMail({
    from: smtpFrom.includes('<') ? smtpFrom : `"TypingScholar" <${smtpFrom}>`,
    to: Array.isArray(to) ? to.join(', ') : to,
    subject: sanitizeHeader(subject),
    text,
    html,
    ...(replyTo ? { replyTo } : {}),
  });

  return { sent: true, provider: 'smtp' };
}

export async function sendOrganisationInviteEmail({
  to,
  orgName,
  role,
  className,
  token,
}: {
  to: string;
  orgName: string;
  role: string;
  className?: string | null;
  token: string;
}): Promise<EmailSendResult> {
  const inviteUrl = `${getAppUrl()}/invite/${encodeURIComponent(token)}`;
  const roleLabel = role === 'teacher' ? 'Teacher' : role === 'admin' ? 'Administrator' : 'Student';
  const safeOrg = escapeHtml(orgName);
  const safeClass = className ? escapeHtml(className) : null;

  const subject = `You've been invited to join ${sanitizeHeader(orgName)} on TypingScholar`;
  const text = [
    `You have been invited to join ${orgName} as a ${roleLabel} on TypingScholar.`,
    className ? `Class: ${className}` : null,
    '',
    `Accept your invitation: ${inviteUrl}`,
    '',
    'This invitation link expires in 7 days.',
  ]
    .filter((line) => line !== null)
    .join('\n');

  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 600px; margin: 0 auto; color: #111827; line-height: 1.6;">
      <h2 style="color: #111827; margin-bottom: 8px;">Join ${safeOrg} on TypingScholar</h2>
      <p style="color: #4b5563;">You have been invited to join <strong>${safeOrg}</strong> as a <strong>${escapeHtml(roleLabel)}</strong>.</p>
      ${
        safeClass
          ? `<div style="background: #f8fafc; padding: 14px 18px; border-radius: 8px; border: 1px solid #e2e8f0; margin: 18px 0;">
               <span style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; display: block;">Assigned Class</span>
               <strong style="color: #0f172a;">${safeClass}</strong>
             </div>`
          : ''
      }
      <div style="margin: 28px 0;">
        <a href="${inviteUrl}" style="display: inline-block; background-color: #f0a500; color: #1f1300; text-decoration: none; padding: 14px 28px; border-radius: 6px; font-weight: 700;">
          Accept Invitation
        </a>
      </div>
      <p style="font-size: 13px; color: #6b7280;">Or copy and paste this link into your browser:<br /><a href="${inviteUrl}" style="color: #b45309;">${inviteUrl}</a></p>
      <p style="font-size: 12px; color: #9ca3af; margin-top: 28px;">This invitation expires in 7 days.</p>
    </div>
  `;

  try {
    return await sendTransactionalEmail({
      to,
      subject,
      text,
      html,
    });
  } catch (err) {
    console.error('[Email] Failed to send organisation invitation email:', err);
    return { sent: false, skipped: 'SEND_FAILED' };
  }
}
