// Emails through Brevo's transactional API (EU company, servers in the EU). Switched off until
// the secret BREVO_API_KEY and the var MAIL_FROM exist: mailConfig() then returns null and pages
// fall back to showing the link to the admin, as before.
// Emails never contain prospect data beyond names and counts that the recipient can already see.

export interface MailConfig {
  apiKey: string;
  from: string; // e.g. "no-reply@runia.be" (domain authenticated in Brevo)
  fromName: string;
}

export interface Mail {
  subject: string;
  html: string;
  text: string;
}

export interface Recipient {
  email: string;
  name: string;
}

export class MailError extends Error {}

/** null when email is not configured for this environment. */
export function mailConfig(env: { BREVO_API_KEY?: string; MAIL_FROM?: string; MAIL_FROM_NAME?: string }): MailConfig | null {
  if (!env.BREVO_API_KEY || !env.MAIL_FROM) return null;
  return { apiKey: env.BREVO_API_KEY, from: env.MAIL_FROM, fromName: env.MAIL_FROM_NAME || "Runia" };
}

/**
 * Sends one email to each recipient (one API call: Brevo "messageVersions", so recipients never see
 * each other). Throws MailError with a French message on failure; never includes the key.
 */
export async function sendMail(cfg: MailConfig, to: Recipient[], mail: Mail, fetchFn: typeof fetch = fetch): Promise<void> {
  if (!to.length) return;
  const res = await fetchFn("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": cfg.apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { email: cfg.from, name: cfg.fromName },
      subject: mail.subject,
      htmlContent: mail.html,
      textContent: mail.text,
      messageVersions: to.map((r) => ({ to: [{ email: r.email, name: r.name }] })),
    }),
  });
  if (!res.ok) {
    const status = res.status;
    await res.body?.cancel();
    throw new MailError(status === 401 ? "Clé Brevo refusée." : `Brevo a refusé l'envoi (erreur ${status}).`);
  }
  await res.body?.cancel();
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const BRAND = "#12254A"; // RUNIA navy (runia.be)
const CORAL = "#F9611F";

/** Wraps body HTML in a simple, email-client-safe layout (tables, inline styles). */
export function layout(title: string, bodyHtml: string): string {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;background:#F8F9FB;font-family:Arial,Helvetica,sans-serif;color:#12254A">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F8F9FB"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border-radius:14px;border:1px solid #E3E6EE">
<tr><td style="background:${BRAND};color:#ffffff;padding:18px 24px;border-radius:14px 14px 0 0;font-size:18px;font-weight:bold;letter-spacing:1px">RUNIA <span style="color:${CORAL};font-size:13px">OS</span></td></tr>
<tr><td style="padding:24px;font-size:15px;line-height:1.55">${bodyHtml}</td></tr>
</table>
<p style="color:#5F6A80;font-size:12px;margin:14px 0 0">Runia · Liège</p>
</td></tr></table></body></html>`;
}

export const button = (url: string, label: string) =>
  `<p style="margin:22px 0"><a href="${esc(url)}" style="background:${BRAND};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;display:inline-block">${esc(label)}</a></p>`;

const ROLE_SPACE = { admin: "l'espace administrateur", setter: "ton espace commercial", client: "ton espace client" } as const;

export function invitationMail(name: string, role: keyof typeof ROLE_SPACE, url: string): Mail {
  const subject = "Ton accès à Runia OS";
  const html = layout(
    subject,
    `<p>Bonjour ${esc(name)},</p>
<p>Runia t'a ouvert un accès à Runia OS, ${ROLE_SPACE[role]}. Clique sur le bouton pour choisir ton mot de passe.</p>
${button(url, "Choisir mon mot de passe")}
<p style="color:#5F6A80;font-size:13px">Ce lien fonctionne une seule fois et expire dans 7 jours. Si tu n'attendais pas cet e-mail, ignore-le.</p>`,
  );
  const text = `Bonjour ${name},\n\nRunia t'a ouvert un accès à Runia OS, ${ROLE_SPACE[role]}. Choisis ton mot de passe ici :\n${url}\n\nCe lien fonctionne une seule fois et expire dans 7 jours.`;
  return { subject, html, text };
}

export function resetMail(name: string, url: string): Mail {
  const subject = "Nouveau mot de passe Runia OS";
  const html = layout(
    subject,
    `<p>Bonjour ${esc(name)},</p>
<p>Une demande de nouveau mot de passe a été faite pour ton compte Runia OS.</p>
${button(url, "Choisir un nouveau mot de passe")}
<p style="color:#5F6A80;font-size:13px">Ce lien fonctionne une seule fois et expire dans 2 heures. Si tu n'as rien demandé, ignore cet e-mail : ton mot de passe actuel reste valable.</p>`,
  );
  const text = `Bonjour ${name},\n\nChoisis un nouveau mot de passe Runia OS ici :\n${url}\n\nCe lien fonctionne une seule fois et expire dans 2 heures. Si tu n'as rien demandé, ignore cet e-mail.`;
  return { subject, html, text };
}

/** The email for a link created by the admin or by "mot de passe oublié". */
export const accessMail = (user: { name: string; role: keyof typeof ROLE_SPACE }, url: string, purpose: "invite" | "reset") =>
  purpose === "invite" ? invitationMail(user.name, user.role, url) : resetMail(user.name, url);

/** An access link created on an admin page, and whether it also went out by email. */
export interface DeliveredLink {
  url: string;
  who: string;
  purpose: "invite" | "reset";
  emailed: boolean;
  mailError?: string;
}

/** Emails the link when email is configured; the admin always sees the link too, as a fallback. */
export async function deliverAccessLink(
  cfg: MailConfig | null,
  user: { email: string; name: string; role: keyof typeof ROLE_SPACE },
  url: string,
  purpose: "invite" | "reset",
): Promise<DeliveredLink> {
  const link: DeliveredLink = { url, who: user.email, purpose, emailed: false };
  if (!cfg) return link;
  try {
    await sendMail(cfg, [{ email: user.email, name: user.name }], accessMail(user, url, purpose));
    link.emailed = true;
  } catch (e) {
    if (!(e instanceof MailError)) throw e;
    link.mailError = e.message;
  }
  return link;
}
