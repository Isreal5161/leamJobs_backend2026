const escapeHtml = (value) => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const renderMessage = (message) => escapeHtml(message)
  .split(/\r?\n/)
  .map((line) => {
    if (!line.trim()) return '';
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = Math.min(3, Math.max(2, heading[1].length));
      return `<h${level} style="margin:24px 0 12px;color:#17352b;font-size:${level === 2 ? 21 : 18}px;line-height:1.3">${heading[2]}</h${level}>`;
    }
    return `<p style="margin:0 0 16px">${line.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`;
  })
  .join('');

const frontendBaseUrl = () => (process.env.FRONTEND_URL || process.env.FRONTEND_URL_PROD || 'https://leamjobs.com').replace(/\/$/, '');
const logoUrl = () => `${frontendBaseUrl()}/leamjobs-2.png`;

const layout = ({ heading, body, ctaLabel, ctaUrl, unsubscribeUrl, isMarketing, isInterview }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="supported-color-schemes" content="light">
  <title>${escapeHtml(heading)}</title>
  <style>
    @media screen and (max-width:640px) {
      .email-outer { padding:16px 10px !important; }
      .email-pad { padding-left:22px !important; padding-right:22px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#f3f6f5;color:#26332e;font-family:Arial,Helvetica,sans-serif;line-height:1.6">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f6f5" style="width:100%;border-collapse:collapse;background-color:#f3f6f5">
    <tr>
      <td class="email-outer" align="center" style="padding:32px 16px">
        <table role="presentation" width="620" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:620px;border-collapse:separate;border-spacing:0">
          <tr>
            <td class="email-pad" bgcolor="#ffffff" style="background-color:#ffffff!important;color:#26332e;padding:22px 32px;border:1px solid #e1e9e5;border-bottom:0;border-radius:12px 12px 0 0">
              <img src="${escapeHtml(logoUrl())}" alt="LeamJobs" width="146" style="display:block;width:146px;max-width:100%;height:auto;border:0;outline:none;text-decoration:none" />
            </td>
          </tr>
          <tr>
            <td height="4" bgcolor="${isInterview ? '#373278' : '#f0523c'}" style="height:4px;line-height:4px;font-size:0;background-color:${isInterview ? '#373278' : '#f0523c'}">&nbsp;</td>
          </tr>
          <tr>
            <td class="email-pad" bgcolor="#ffffff" style="background-color:#ffffff!important;color:#26332e;padding:34px 40px 38px;border-left:1px solid #e1e9e5;border-right:1px solid #e1e9e5">
              <p style="margin:0 0 10px;color:${isInterview ? '#373278' : '#d84735'};font-size:11px;line-height:1.4;font-weight:700;letter-spacing:1.2px;text-transform:uppercase">${isInterview ? 'INTERVIEW DETAILS' : 'LEAMJOBS UPDATE'}</p>
              <h1 style="margin:0 0 20px;color:${isInterview ? '#322f6a' : '#17352b'};font-size:26px;line-height:1.25;font-weight:700">${escapeHtml(heading)}</h1>
              <div style="color:#3f4d47;font-size:15px;line-height:1.7;overflow-wrap:anywhere">
                ${body}
              </div>
              ${ctaLabel && ctaUrl ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:26px 0 4px;border-collapse:separate">
                <tr>
                  <td align="center" bgcolor="#f0523c" style="background-color:#f0523c;border-radius:6px">
                    <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:13px 20px;color:#ffffff;text-decoration:none;font-size:14px;line-height:1.2;font-weight:700;border-radius:6px">${escapeHtml(ctaLabel)}</a>
                  </td>
                </tr>
              </table>` : ''}
              <p style="margin:28px 0 0;padding-top:18px;border-top:1px solid #edf1ef;color:#687770;font-size:13px;line-height:1.6">${isMarketing ? 'You are receiving this optional LeamJobs job-update email.' : 'You are receiving this important LeamJobs account or service message.'}</p>
            </td>
          </tr>
          <tr>
            <td class="email-pad" bgcolor="#ffffff" style="background-color:#ffffff!important;padding:0 40px 24px;border:1px solid #e1e9e5;border-top:0;border-radius:0 0 12px 12px;color:#687770;font-size:12px;line-height:1.7">
              LeamJobs support: <a href="mailto:support@leamjobs.com" style="color:#52645b;text-decoration:underline">support@leamjobs.com</a>${unsubscribeUrl ? ` <span style="color:#a1aca6">|</span> <a href="${escapeHtml(unsubscribeUrl)}" style="color:#52645b;text-decoration:underline">Unsubscribe from marketing emails</a>` : ''}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

const normalizeTemplateLink = (link) => {
  if (!link) return null;
  const value = String(link).trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('/api/')) return value;
  const baseUrl = process.env.FRONTEND_URL || process.env.FRONTEND_URL_PROD || 'http://localhost:5173';
  return `${baseUrl.replace(/\/$/, '')}${value.startsWith('/') ? value : `/${value}`}`;
};

const generic = ({ title, heading = title, message, link, linkLabel = 'Open LeamJobs', unsubscribeUrl, isMarketing, isInterview }) => {
  const normalizedLink = normalizeTemplateLink(link);
  return {
    subject: title,
    text: `${title}\n\n${message}${normalizedLink ? `\n\n${linkLabel}: ${normalizedLink}` : ''}\n\nLeamJobs support: support@leamjobs.com${unsubscribeUrl ? `\nUnsubscribe from marketing emails: ${unsubscribeUrl}` : ''}`,
    html: layout({
      heading,
      body: renderMessage(message),
      ctaLabel: normalizedLink ? linkLabel : null,
      ctaUrl: normalizedLink,
      unsubscribeUrl,
      isMarketing,
      isInterview,
    }),
  };
};

export const renderEmailTemplate = (emailType, context = {}) => {
  const title = context.title || 'LeamJobs notification';
  const message = context.message || 'There is new activity on your LeamJobs account.';

  if (emailType === 'ADMIN_STAFF_INVITATION') {
    return generic({
      title: context.title || 'You are invited to LeamJobs Admin',
      heading: context.heading || 'Staff administrator invitation',
      message,
      link: context.link,
      linkLabel: context.linkLabel || 'Accept invitation',
      isMarketing: false,
    });
  }

  if (emailType === 'ESSENTIAL_ANNOUNCEMENT') {
    return generic({
      title,
      heading: context.heading,
      message,
      link: context.link,
      linkLabel: context.linkLabel,
      isMarketing: false,
    });
  }

  if (['INTERVIEW_SCHEDULED', 'INTERVIEW_RESCHEDULED', 'INTERVIEW_UPDATED', 'INTERVIEW_CANCELLED'].includes(emailType)) {
    const details = context.metadata && typeof context.metadata === 'object' ? context.metadata : {};
    const date = details.scheduledAt ? new Date(details.scheduledAt) : null;
    const formattedDate = date && !Number.isNaN(date.getTime())
      ? new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'short', timeZone: typeof details.timezone === 'string' ? details.timezone : 'UTC' }).format(date)
      : null;
    const detailLines = [
      details.jobTitle ? `Job: ${details.jobTitle}` : null,
      details.companyName ? `Company: ${details.companyName}` : null,
      formattedDate ? `Date and time: ${formattedDate}` : null,
      details.timezone ? `Timezone: ${details.timezone}` : null,
      details.method ? `Method: ${String(details.method).replaceAll('_', ' ').toLowerCase()}` : null,
      details.durationMinutes ? `Duration: ${details.durationMinutes} minutes` : null,
      details.location ? `Location: ${details.location}` : null,
      details.meetingUrl ? `Meeting link: ${details.meetingUrl}` : null,
      details.phoneNumber ? `Contact number: ${details.phoneNumber}` : null,
      details.message ? `Employer instructions: ${details.message}` : null,
    ].filter((line) => typeof line === 'string');
    const interviewHeading = {
      INTERVIEW_SCHEDULED: 'Interview Invitation',
      INTERVIEW_RESCHEDULED: 'Interview Rescheduled',
      INTERVIEW_UPDATED: 'Interview Details Updated',
      INTERVIEW_CANCELLED: 'Interview Cancelled',
    }[emailType];
    return generic({
      title,
      heading: interviewHeading,
      message: [message, ...detailLines].join('\n\n'),
      link: context.link,
      linkLabel: 'View interview',
      isInterview: true,
      isMarketing: false,
    });
  }

  if (emailType === 'EMPLOYER_VERIFICATION_APPROVED') {
    return generic({
      title: title || 'Company verification approved',
      heading: 'Company verification approved',
      message: message || 'Your company documents have been approved and your employer account is now verified.',
      link: context.link || '/employer/verification',
      linkLabel: 'View verification status',
      ...({ unsubscribeUrl: context.unsubscribeUrl, isMarketing: false }),
    });
  }

  if (emailType === 'EMPLOYER_VERIFICATION_DECLINED') {
    return generic({
      title: title || 'Company verification needs attention',
      heading: 'Company verification needs attention',
      message: message || 'Your verification request requires a few updates before it can be approved.',
      link: context.link || '/employer/verification',
      linkLabel: 'Review feedback',
      ...({ unsubscribeUrl: context.unsubscribeUrl, isMarketing: false }),
    });
  }

  if (emailType === 'EMAIL_VERIFICATION_CODE') {
    const verificationCode = context.code || '123456';
    const textBody = `${message}\n\nVerification code: ${verificationCode}`;
    return {
      subject: title || 'Verify your LeamJobs email',
      text: textBody,
      html: layout({
        heading: context.heading || 'Verify your email address',
        body: renderMessage(message + `\n\nVerification code: ${verificationCode}`),
        ctaLabel: null,
        ctaUrl: null,
        unsubscribeUrl: context.unsubscribeUrl,
        isMarketing: false,
      }),
    };
  }

  return generic({
    title,
    heading: context.heading,
    message,
    link: context.link,
    linkLabel: context.linkLabel,
    unsubscribeUrl: context.unsubscribeUrl,
    isMarketing: context.isMarketing === true,
  });
};

export { escapeHtml };
