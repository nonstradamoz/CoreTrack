import { db, whatsappNotificationLogs } from '@coretrack/db';
import { getAppUrl } from './email.js';

export function normalizeWhatsAppPhone(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/[\s\-()]/g, '');
  if (!cleaned) return null;
  const digits = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  if (!/^\d{8,15}$/.test(digits)) return null;
  return `+${digits}`;
}

function getWhatsAppConfig() {
  return {
    ENABLED: process.env.WHATSAPP_ENABLED === 'true',
    PHONE_NUMBER_ID: process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() || '',
    ACCESS_TOKEN: process.env.WHATSAPP_ACCESS_TOKEN?.trim() || '',
    API_VERSION: process.env.WHATSAPP_API_VERSION?.trim() || 'v21.0',
    USE_TEMPLATES: process.env.WHATSAPP_USE_TEMPLATES !== 'false',
    TEMPLATES: {
      TASK_ASSIGNED: process.env.WHATSAPP_TEMPLATE_TASK_ASSIGNED?.trim() || 'coretrack_task_assigned',
      PROJECT_ASSIGNED: process.env.WHATSAPP_TEMPLATE_PROJECT_ASSIGNED?.trim() || 'coretrack_project_assigned',
      TASK_OVERDUE: process.env.WHATSAPP_TEMPLATE_TASK_OVERDUE?.trim() || 'coretrack_task_overdue',
      PROJECT_OVERDUE: process.env.WHATSAPP_TEMPLATE_PROJECT_OVERDUE?.trim() || 'coretrack_project_overdue',
      SPRINT_PROMOTED: process.env.WHATSAPP_TEMPLATE_SPRINT_PROMOTED?.trim() || 'coretrack_sprint_promoted',
      BROADCAST: process.env.WHATSAPP_TEMPLATE_BROADCAST?.trim() || 'coretrack_broadcast',
    },
    APP_URL: getAppUrl(),
  };
}

export function getWhatsAppProviderStatus() {
  const cfg = getWhatsAppConfig();
  const credentialsConfigured = Boolean(cfg.PHONE_NUMBER_ID && cfg.ACCESS_TOKEN);
  return {
    enabled: cfg.ENABLED,
    configured: cfg.ENABLED && credentialsConfigured,
    credentialsConfigured,
    provider: 'META_CLOUD_API' as const,
    apiVersion: cfg.API_VERSION,
    mode: cfg.USE_TEMPLATES ? ('TEMPLATE' as const) : ('TEXT_SANDBOX' as const),
    phoneNumberIdMasked: cfg.PHONE_NUMBER_ID
      ? `***${cfg.PHONE_NUMBER_ID.slice(-4)}`
      : null,
  };
}

export interface WhatsAppDispatchOptions {
  recipient: {
    id?: string;
    whatsappPhone?: string | null;
    whatsappNotificationsEnabled?: boolean;
    fullName?: string;
  };
  notificationType: string;
  templateName: string;
  templateParams: string[];
  textBody: string;
  ticketId?: string;
  projectId?: string;
}

async function logWhatsAppAttempt(entry: {
  recipientPhone: string;
  recipientName?: string;
  recipientUserId?: string;
  templateName?: string;
  messagePreview: string;
  notificationType: string;
  ticketId?: string;
  projectId?: string;
  providerMessageId?: string | null;
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  errorMessage?: string | null;
}) {
  try {
    await db.insert(whatsappNotificationLogs).values({
      recipientPhone: entry.recipientPhone,
      recipientName: entry.recipientName || null,
      recipientUserId: entry.recipientUserId || null,
      templateName: entry.templateName || null,
      messagePreview: entry.messagePreview,
      notificationType: entry.notificationType,
      ticketId: entry.ticketId || null,
      projectId: entry.projectId || null,
      provider: 'META_CLOUD_API',
      providerMessageId: entry.providerMessageId || null,
      status: entry.status,
      errorMessage: entry.errorMessage || null,
    });
  } catch (err) {
    console.warn('[WhatsApp] Failed to persist notification log:', err);
  }
}

export async function sendWhatsAppNotification(options: WhatsAppDispatchOptions): Promise<{
  success: boolean;
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  messageId?: string;
  error?: string;
}> {
  const cfg = getWhatsAppConfig();
  const { recipient, notificationType, templateName, templateParams, textBody, ticketId, projectId } = options;

  if (!cfg.ENABLED) {
    return { success: false, status: 'SKIPPED', error: 'WhatsApp notifications disabled (WHATSAPP_ENABLED!=true)' };
  }

  if (!cfg.PHONE_NUMBER_ID || !cfg.ACCESS_TOKEN) {
    return { success: false, status: 'SKIPPED', error: 'Meta WhatsApp Cloud API credentials not configured' };
  }

  if (recipient.whatsappNotificationsEnabled === false) {
    return { success: false, status: 'SKIPPED', error: 'User opted out of WhatsApp notifications' };
  }

  const normalizedPhone = normalizeWhatsAppPhone(recipient.whatsappPhone);
  if (!normalizedPhone) {
    return { success: false, status: 'SKIPPED', error: 'User has no valid E.164 WhatsApp phone number' };
  }

  // Meta Graph API expects digits without leading '+'
  const toDigits = normalizedPhone.slice(1);
  const endpoint = `https://graph.facebook.com/${cfg.API_VERSION}/${cfg.PHONE_NUMBER_ID}/messages`;

  const payload = cfg.USE_TEMPLATES
    ? {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toDigits,
        type: 'template',
        template: {
          name: templateName,
          language: { code: 'en_US' },
          components:
            templateParams.length > 0
              ? [
                  {
                    type: 'body',
                    parameters: templateParams.map((text) => ({
                      type: 'text',
                      text: String(text || '—').slice(0, 1024),
                    })),
                  },
                ]
              : [],
        },
      }
    : {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toDigits,
        type: 'text',
        text: {
          preview_url: true,
          body: textBody.slice(0, 4096),
        },
      };

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.ACCESS_TOKEN}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

    const data = (await response.json().catch(() => ({}))) as any;
    if (!response.ok) {
      const errMsg = data?.error?.message || data?.message || `Meta Cloud API HTTP ${response.status}`;
      await logWhatsAppAttempt({
        recipientPhone: normalizedPhone,
        recipientName: recipient.fullName,
        recipientUserId: recipient.id,
        templateName: cfg.USE_TEMPLATES ? templateName : 'text_sandbox',
        messagePreview: textBody,
        notificationType,
        ticketId,
        projectId,
        status: 'FAILED',
        errorMessage: errMsg,
      });
      return { success: false, status: 'FAILED', error: errMsg };
    }

    const messageId = data?.messages?.[0]?.id || undefined;
    await logWhatsAppAttempt({
      recipientPhone: normalizedPhone,
      recipientName: recipient.fullName,
      recipientUserId: recipient.id,
      templateName: cfg.USE_TEMPLATES ? templateName : 'text_sandbox',
      messagePreview: textBody,
      notificationType,
      ticketId,
      projectId,
      providerMessageId: messageId || null,
      status: 'SENT',
    });

    return { success: true, status: 'SENT', messageId };
  } catch (err: any) {
    const errMsg = err?.message || 'WhatsApp network request failed';
    await logWhatsAppAttempt({
      recipientPhone: normalizedPhone,
      recipientName: recipient.fullName,
      recipientUserId: recipient.id,
      templateName: cfg.USE_TEMPLATES ? templateName : 'text_sandbox',
      messagePreview: textBody,
      notificationType,
      ticketId,
      projectId,
      status: 'FAILED',
      errorMessage: errMsg,
    });
    return { success: false, status: 'FAILED', error: errMsg };
  }
}

export interface WhatsAppRecipient {
  id?: string;
  fullName?: string;
  whatsappPhone?: string | null;
  whatsappNotificationsEnabled?: boolean;
}

export async function sendTaskAssignedWhatsApp(params: {
  recipient: WhatsAppRecipient;
  ticket: { id: string; ticketKey: string; title: string; priority: string; dueDate?: Date | string | null };
  project: { id: string; key: string; name: string };
  assignedByName?: string;
}) {
  const cfg = getWhatsAppConfig();
  const { recipient, ticket, project, assignedByName } = params;
  const deadlineStr = ticket.dueDate ? new Date(ticket.dueDate).toLocaleDateString() : 'No deadline';
  const taskUrl = `${cfg.APP_URL}/?projectKey=${project.key}&ticket=${ticket.ticketKey}`;

  const textBody =
    `*New Task Assigned: [${ticket.ticketKey}]*\n` +
    `Hello ${recipient.fullName || 'Team Member'},\n` +
    `Task: ${ticket.title}\n` +
    `Project: ${project.name} (${project.key})\n` +
    `Priority: ${ticket.priority} | Deadline: ${deadlineStr}\n` +
    (assignedByName ? `Assigned by: ${assignedByName}\n` : '') +
    `Open: ${taskUrl}`;

  return sendWhatsAppNotification({
    recipient,
    notificationType: 'TASK_ASSIGNED',
    templateName: cfg.TEMPLATES.TASK_ASSIGNED,
    templateParams: [
      recipient.fullName || 'Team Member',
      `[${ticket.ticketKey}] ${ticket.title}`,
      `${project.name} (${project.key})`,
      ticket.priority,
      deadlineStr,
      taskUrl,
    ],
    textBody,
    ticketId: ticket.id,
    projectId: project.id,
  });
}

export async function sendProjectAssignedWhatsApp(params: {
  recipient: WhatsAppRecipient;
  project: { id: string; key: string; name: string; deadline?: Date | string | null };
  roleName: string;
  assignedByName?: string;
}) {
  const cfg = getWhatsAppConfig();
  const { recipient, project, roleName, assignedByName } = params;
  const deadlineStr = project.deadline ? new Date(project.deadline).toLocaleDateString() : 'Continuous';
  const projectUrl = `${cfg.APP_URL}/projects/${project.key}`;

  const textBody =
    `*Project Allocation: ${project.name} (${project.key})*\n` +
    `Hello ${recipient.fullName || 'Team Member'},\n` +
    `Role: ${roleName} | Deadline: ${deadlineStr}\n` +
    (assignedByName ? `Allocated by: ${assignedByName}\n` : '') +
    `View: ${projectUrl}`;

  return sendWhatsAppNotification({
    recipient,
    notificationType: 'PROJECT_ASSIGNED',
    templateName: cfg.TEMPLATES.PROJECT_ASSIGNED,
    templateParams: [
      recipient.fullName || 'Team Member',
      `${project.name} (${project.key})`,
      roleName,
      deadlineStr,
      projectUrl,
    ],
    textBody,
    projectId: project.id,
  });
}

export async function sendTaskOverdueEscalationWhatsApp(params: {
  recipient: WhatsAppRecipient;
  ticket: { id: string; ticketKey: string; title: string; status: string; priority: string; dueDate: Date | string };
  project: { id: string; key: string; name: string };
  assigneeName?: string;
}) {
  const cfg = getWhatsAppConfig();
  const { recipient, ticket, project, assigneeName } = params;
  const deadlineStr = new Date(ticket.dueDate).toLocaleString();
  const taskUrl = `${cfg.APP_URL}/?projectKey=${project.key}&ticket=${ticket.ticketKey}`;

  const textBody =
    `*OVERDUE ESCALATION: [${ticket.ticketKey}]*\n` +
    `Task: ${ticket.title}\n` +
    `Project: ${project.name} (${project.key})\n` +
    `Status: ${ticket.status} | Assignee: ${assigneeName || 'Unassigned'}\n` +
    `Deadline: ${deadlineStr}\n` +
    `Review: ${taskUrl}`;

  return sendWhatsAppNotification({
    recipient,
    notificationType: 'TASK_OVERDUE',
    templateName: cfg.TEMPLATES.TASK_OVERDUE,
    templateParams: [
      recipient.fullName || 'Authority',
      `[${ticket.ticketKey}] ${ticket.title}`,
      `${project.name} (${project.key})`,
      assigneeName || 'Unassigned',
      deadlineStr,
      taskUrl,
    ],
    textBody,
    ticketId: ticket.id,
    projectId: project.id,
  });
}

export async function sendProjectOverdueEscalationWhatsApp(params: {
  recipient: WhatsAppRecipient;
  project: { id: string; key: string; name: string; deadline: Date | string };
  pmName?: string;
  unfinishedTicketsCount: number;
}) {
  const cfg = getWhatsAppConfig();
  const { recipient, project, pmName, unfinishedTicketsCount } = params;
  const deadlineStr = new Date(project.deadline).toLocaleDateString();
  const projectUrl = `${cfg.APP_URL}/projects/${project.key}`;

  const textBody =
    `*CRITICAL: Project Overdue - ${project.name} (${project.key})*\n` +
    `PM: ${pmName || 'Unassigned'}\n` +
    `Deadline: ${deadlineStr} | Unfinished Tasks: ${unfinishedTicketsCount}\n` +
    `Open: ${projectUrl}`;

  return sendWhatsAppNotification({
    recipient,
    notificationType: 'PROJECT_OVERDUE',
    templateName: cfg.TEMPLATES.PROJECT_OVERDUE,
    templateParams: [
      recipient.fullName || 'Authority',
      `${project.name} (${project.key})`,
      deadlineStr,
      String(unfinishedTicketsCount),
      projectUrl,
    ],
    textBody,
    projectId: project.id,
  });
}

export async function sendSprintPromotedWhatsApp(params: {
  recipient: WhatsAppRecipient;
  ticket: { id: string; ticketKey: string; title: string; dueDate: Date | string };
  project: { id: string; key: string; name: string };
  sprintName: string;
  daysRemaining: number;
}) {
  const cfg = getWhatsAppConfig();
  const { recipient, ticket, project, sprintName, daysRemaining } = params;
  const deadlineStr = new Date(ticket.dueDate).toLocaleDateString();
  const taskUrl = `${cfg.APP_URL}/?projectKey=${project.key}&ticket=${ticket.ticketKey}`;

  const textBody =
    `*Auto-Sprint Promotion: [${ticket.ticketKey}]*\n` +
    `Task: ${ticket.title}\n` +
    `Moved to Sprint: ${sprintName} (Due in ${daysRemaining}d — ${deadlineStr})\n` +
    `Open: ${taskUrl}`;

  return sendWhatsAppNotification({
    recipient,
    notificationType: 'SPRINT_PROMOTED',
    templateName: cfg.TEMPLATES.SPRINT_PROMOTED,
    templateParams: [
      recipient.fullName || 'Team Member',
      `[${ticket.ticketKey}] ${ticket.title}`,
      sprintName,
      `${deadlineStr} (${daysRemaining}d)`,
      taskUrl,
    ],
    textBody,
    ticketId: ticket.id,
    projectId: project.id,
  });
}

export async function sendDirectOrBroadcastWhatsApp(params: {
  recipient: WhatsAppRecipient;
  subject: string;
  content: string;
  sender: { fullName: string; roleName?: string };
  projectId?: string;
  ticketId?: string;
  notificationType?: string;
}) {
  const cfg = getWhatsAppConfig();
  const {
    recipient,
    subject,
    content,
    sender,
    projectId,
    ticketId,
    notificationType = 'DIRECT_WHATSAPP',
  } = params;

  const textBody =
    `*${subject}*\n\n` +
    `${content}\n\n` +
    `— ${sender.fullName}${sender.roleName ? ` (${sender.roleName})` : ''}\n` +
    `${cfg.APP_URL}`;

  return sendWhatsAppNotification({
    recipient,
    notificationType,
    templateName: cfg.TEMPLATES.BROADCAST,
    templateParams: [
      recipient.fullName || 'Team Member',
      subject,
      content.slice(0, 900),
      sender.fullName,
    ],
    textBody,
    projectId,
    ticketId,
  });
}
