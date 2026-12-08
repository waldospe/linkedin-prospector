import {
  users,
  contacts,
  sequences,
  queue,
  messages,
  templates,
  stats,
  labels,
  contactLabels,
  contactEvents,
  contactNotes,
  campaigns,
  sequenceAnalytics,
  warmup,
  accountHealth,
  activityLog,
} from '@/lib/db';
import { enrollContacts } from '@/lib/enroll';
import { FUNNEL_STAGES } from '@/lib/constants';

export interface McpContext {
  userId: number;
  role: string;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  handler: (args: any, ctx: McpContext) => any;
}

const STATUS_KEYS = FUNNEL_STAGES.map((s) => s.key);

function obj(properties: Record<string, any>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const bool = (description: string) => ({ type: 'boolean', description });
const intArray = (description: string) => ({ type: 'array', items: { type: 'number' }, description });

function teamIdFor(userId: number): number | undefined {
  const u = users.getById(userId) as any;
  return u?.team_id ?? undefined;
}

function requireTeam(userId: number): number {
  const teamId = teamIdFor(userId);
  if (!teamId) throw new Error('This account is not attached to a team, which this feature requires.');
  return teamId;
}

export const MCP_TOOLS: McpTool[] = [
  // ---------------------------------------------------------------- identity
  {
    name: 'whoami',
    description:
      'Who this connection acts as, plus the sending settings that govern every outbound action: daily limit, send window, timezone, and whether a LinkedIn account is connected.',
    inputSchema: obj({}),
    handler: (_args, ctx) => {
      const u = users.getById(ctx.userId) as any;
      if (!u) throw new Error('User not found');
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        team_id: u.team_id,
        timezone: u.timezone,
        daily_limit: u.daily_limit,
        effective_daily_limit: warmup.getEffectiveLimit(ctx.userId),
        send_schedule: u.send_schedule,
        linkedin_connected: Boolean(u.unipile_account_id),
      };
    },
  },
  {
    name: 'update_settings',
    description:
      'Change sending settings. Lowering daily_limit takes effect on the next queue cycle; it never cancels anything already scheduled.',
    inputSchema: obj({
      daily_limit: num('Max connection requests per day'),
      timezone: str('IANA timezone, e.g. America/New_York'),
      message_delay_min: num('Minimum minutes between messages'),
      message_delay_max: num('Maximum minutes between messages'),
      send_schedule: { type: 'object', description: 'Per-weekday {enabled,start,end} map' },
    }),
    handler: (args, ctx) => {
      const patch: Record<string, any> = {};
      for (const k of ['daily_limit', 'timezone', 'message_delay_min', 'message_delay_max', 'send_schedule']) {
        if (args[k] !== undefined) patch[k] = args[k];
      }
      if (Object.keys(patch).length === 0) throw new Error('No settings supplied');
      users.update(ctx.userId, patch);
      return { updated: Object.keys(patch) };
    },
  },

  // ---------------------------------------------------------------- contacts
  {
    name: 'list_contacts',
    description:
      'List or search contacts. Use `search` for free text across name, company and title, and `status` to filter by funnel stage.',
    inputSchema: obj({
      search: str('Free-text match on name, company, or title'),
      status: { type: 'string', enum: STATUS_KEYS, description: 'Funnel stage filter' },
      label_ids: intArray('Only contacts carrying all of these label ids'),
      limit: num('Max rows (default 50, max 500)'),
      offset: num('Rows to skip, for paging'),
    }),
    handler: (args, ctx) => {
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 500);
      const offset = Math.max(Number(args.offset) || 0, 0);
      return contacts.getPaginated(ctx.userId, {
        limit,
        offset,
        status: args.status,
        search: args.search,
        labelIds: args.label_ids,
      });
    },
  },
  {
    name: 'get_contact',
    description:
      'Everything known about one contact: their record, labels, notes, and full event timeline. Use this before writing to someone, so the message can reference something real.',
    inputSchema: obj({ contact_id: num('Contact id'), }, ['contact_id']),
    handler: (args, ctx) => {
      const contact = contacts.getById(Number(args.contact_id), ctx.userId) as any;
      if (!contact) throw new Error(`No contact ${args.contact_id} belonging to this user`);
      return {
        contact,
        labels: contactLabels.getByContact(contact.id),
        notes: contactNotes.getForContact(contact.id),
        timeline: contactEvents.getForContact(contact.id, 50),
      };
    },
  },
  {
    name: 'create_contact',
    description: 'Add a contact. A LinkedIn profile URL is what makes them actionable — without one they cannot be messaged.',
    inputSchema: obj({
      name: str('Full name'),
      first_name: str('First name'),
      last_name: str('Last name'),
      linkedin_url: str('LinkedIn profile URL'),
      company: str('Company'),
      title: str('Job title'),
      source: str('Where they came from, e.g. grok, apollo, referral'),
    }),
    handler: (args, ctx) => {
      if (!args.name && !args.first_name) throw new Error('Supply at least name or first_name');
      const res = contacts.create(ctx.userId, {
        name: args.name,
        first_name: args.first_name,
        last_name: args.last_name,
        linkedin_url: args.linkedin_url,
        company: args.company,
        title: args.title,
        source: args.source || 'mcp',
      }) as any;
      const id = res?.lastInsertRowid ?? res?.id;
      return { contact_id: Number(id), contact: id ? contacts.getById(Number(id), ctx.userId) : null };
    },
  },
  {
    name: 'update_contact',
    description: 'Change fields on a contact. Only the fields you pass are touched.',
    inputSchema: obj({
      contact_id: num('Contact id'),
      name: str('Full name'),
      first_name: str('First name'),
      last_name: str('Last name'),
      linkedin_url: str('LinkedIn profile URL'),
      company: str('Company'),
      title: str('Job title'),
    }, ['contact_id']),
    handler: (args, ctx) => {
      const patch: Record<string, any> = {};
      for (const k of ['name', 'first_name', 'last_name', 'linkedin_url', 'company', 'title']) {
        if (args[k] !== undefined) patch[k] = args[k];
      }
      if (Object.keys(patch).length === 0) throw new Error('No fields supplied');
      contacts.update(Number(args.contact_id), ctx.userId, patch);
      return { contact: contacts.getById(Number(args.contact_id), ctx.userId) };
    },
  },
  {
    name: 'set_contact_status',
    description:
      'Move a contact to a funnel stage. Setting replied, engaged or opted_out also stops any remaining queued steps for them on the next cycle.',
    inputSchema: obj({
      contact_id: num('Contact id'),
      status: { type: 'string', enum: STATUS_KEYS, description: 'Funnel stage' },
    }, ['contact_id', 'status']),
    handler: (args, ctx) => {
      if (!STATUS_KEYS.includes(args.status)) {
        throw new Error(`Unknown status "${args.status}". Valid: ${STATUS_KEYS.join(', ')}`);
      }
      contacts.updateStatus(Number(args.contact_id), args.status, ctx.userId);
      return { contact_id: Number(args.contact_id), status: args.status };
    },
  },
  {
    name: 'delete_contact',
    description: 'Permanently delete a contact and their queued steps. This cannot be undone.',
    inputSchema: obj({ contact_id: num('Contact id') }, ['contact_id']),
    handler: (args, ctx) => {
      queue.deleteByContact(Number(args.contact_id), ctx.userId);
      contacts.delete(Number(args.contact_id), ctx.userId);
      return { deleted: Number(args.contact_id) };
    },
  },
  {
    name: 'get_funnel',
    description: 'How many contacts sit at each funnel stage right now.',
    inputSchema: obj({}),
    handler: (_args, ctx) => contacts.getFunnelCounts(ctx.userId),
  },

  // --------------------------------------------------------------- sequences
  {
    name: 'list_sequences',
    description: 'All sequences available to this user, with their steps and active flag.',
    inputSchema: obj({}),
    handler: (_args, ctx) => sequences.getAll(ctx.userId),
  },
  {
    name: 'get_sequence',
    description: 'One sequence, including its full step definitions.',
    inputSchema: obj({ sequence_id: num('Sequence id') }, ['sequence_id']),
    handler: (args, ctx) => {
      const seq = sequences.getById(Number(args.sequence_id), ctx.userId);
      if (!seq) throw new Error(`No sequence ${args.sequence_id}`);
      return seq;
    },
  },
  {
    name: 'create_sequence',
    description:
      'Create a sequence. Steps run in order: each is {action:"connection"|"message", template, delay_hours}. ' +
      'Leave `template` empty when the copy will be supplied per contact at enrollment — enroll_contacts can override it per person, which is how personalised outreach works.',
    inputSchema: obj({
      name: str('Sequence name'),
      steps: {
        type: 'array',
        description: 'Ordered steps',
        items: obj({
          action: { type: 'string', enum: ['connection', 'message'], description: 'What this step does' },
          template: str('Message body; supports {{firstName}} {{lastName}} {{fullName}} {{company}} {{title}}'),
          delay_hours: num('Hours to wait after the previous step'),
        }, ['action']),
      },
      visibility: { type: 'string', enum: ['private', 'team'], description: 'Who can see it (default private)' },
    }, ['name', 'steps']),
    handler: (args, ctx) => {
      if (!Array.isArray(args.steps) || args.steps.length === 0) throw new Error('At least one step is required');
      for (const s of args.steps) {
        if (s.action !== 'connection' && s.action !== 'message') {
          throw new Error(`Step action must be "connection" or "message", got "${s.action}"`);
        }
      }
      const res = sequences.create(ctx.userId, args.name, args.steps, args.visibility || 'private') as any;
      const id = res?.lastInsertRowid ?? res?.id;
      return { sequence_id: Number(id), sequence: id ? sequences.getById(Number(id), ctx.userId) : null };
    },
  },
  {
    name: 'update_sequence',
    description: 'Change a sequence name, steps, visibility, or active flag. Already-queued steps are unaffected.',
    inputSchema: obj({
      sequence_id: num('Sequence id'),
      name: str('New name'),
      steps: { type: 'array', description: 'Replacement steps', items: { type: 'object' } },
      active: bool('Whether it can be enrolled into'),
      visibility: { type: 'string', enum: ['private', 'team'], description: 'Who can see it' },
    }, ['sequence_id']),
    handler: (args, ctx) => {
      const patch: Record<string, any> = {};
      for (const k of ['name', 'steps', 'active', 'visibility']) {
        if (args[k] !== undefined) patch[k] = args[k];
      }
      if (Object.keys(patch).length === 0) throw new Error('No fields supplied');
      sequences.update(Number(args.sequence_id), ctx.userId, patch, ctx.role === 'admin');
      return { sequence: sequences.getById(Number(args.sequence_id), ctx.userId) };
    },
  },
  {
    name: 'duplicate_sequence',
    description: 'Copy a sequence so it can be varied without disturbing the original.',
    inputSchema: obj({
      sequence_id: num('Sequence to copy'),
      new_name: str('Name for the copy'),
    }, ['sequence_id']),
    handler: (args, ctx) => sequences.duplicate(Number(args.sequence_id), ctx.userId, args.new_name),
  },
  {
    name: 'delete_sequence',
    description: 'Delete a sequence. Contacts already enrolled keep their queued steps.',
    inputSchema: obj({ sequence_id: num('Sequence id') }, ['sequence_id']),
    handler: (args, ctx) => {
      sequences.delete(Number(args.sequence_id), ctx.userId, ctx.role === 'admin');
      return { deleted: Number(args.sequence_id) };
    },
  },
  {
    name: 'get_sequence_analytics',
    description: 'How a sequence is actually performing: per-step outcomes, conversion funnel, and A/B variant comparison.',
    inputSchema: obj({ sequence_id: num('Sequence id') }, ['sequence_id']),
    handler: (args, ctx) => ({
      steps: sequenceAnalytics.getStepPerformance(Number(args.sequence_id), ctx.userId),
      funnel: sequenceAnalytics.getConversionFunnel(Number(args.sequence_id), ctx.userId),
      variants: sequenceAnalytics.getVariantPerformance(Number(args.sequence_id), ctx.userId),
    }),
  },

  // ------------------------------------------------------- enrollment & queue
  {
    name: 'enroll_contacts',
    description:
      'Enroll contacts into a sequence. Steps are spread across days to respect the daily limit and send window, and shuffled so the order is not mechanical. ' +
      'Pass `messages` to supply personalised copy per contact — that text is sent verbatim and the sequence template is ignored for those people. ' +
      'This is the main way to start outreach.',
    inputSchema: obj({
      sequence_id: num('Sequence to enroll into'),
      contact_ids: intArray('Contacts to enroll'),
      messages: {
        type: 'object',
        description: 'Optional per-contact first-step copy, keyed by contact id as a string, e.g. {"412":"Hi Dana — saw the Meridian acquisition closed..."}',
        additionalProperties: { type: 'string' },
      },
    }, ['sequence_id', 'contact_ids']),
    handler: (args, ctx) => {
      if (!Array.isArray(args.contact_ids) || args.contact_ids.length === 0) {
        throw new Error('contact_ids must be a non-empty array');
      }
      return enrollContacts(
        ctx.userId,
        Number(args.sequence_id),
        args.contact_ids.map((n: any) => Number(n)),
        { messageOverrides: args.messages }
      );
    },
  },
  {
    name: 'queue_action',
    description:
      'Queue one ad-hoc action for a contact outside any sequence — a connection request or a single message. ' +
      'It goes through the normal send engine, so daily limits, the send window and reply checks all still apply. ' +
      'Prefer this over sending immediately: nothing in this server bypasses rate limiting.',
    inputSchema: obj({
      contact_id: num('Contact id'),
      action_type: { type: 'string', enum: ['connection', 'message'], description: 'What to do' },
      message_text: str('Body for a message, or the note on a connection request'),
      scheduled_at: str('ISO timestamp to send at or after; defaults to the next cycle'),
    }, ['contact_id', 'action_type']),
    handler: (args, ctx) => {
      if (args.action_type !== 'connection' && args.action_type !== 'message') {
        throw new Error('action_type must be "connection" or "message"');
      }
      const contact = contacts.getById(Number(args.contact_id), ctx.userId);
      if (!contact) throw new Error(`No contact ${args.contact_id} belonging to this user`);
      if (args.action_type === 'message' && !args.message_text) {
        throw new Error('message_text is required for a message action');
      }
      const res = queue.create(ctx.userId, {
        contact_id: Number(args.contact_id),
        action_type: args.action_type,
        message_text: args.message_text,
        scheduled_at: args.scheduled_at,
      }) as any;
      return { queue_id: Number(res?.lastInsertRowid ?? 0), scheduled_at: args.scheduled_at || 'next cycle' };
    },
  },
  {
    name: 'list_queue',
    description: 'What is scheduled, in flight, or failed. Filter by status to see only pending work or only failures.',
    inputSchema: obj({
      status: { type: 'string', enum: ['pending', 'completed', 'failed'], description: 'Status filter' },
      limit: num('Max rows (default 100)'),
    }),
    handler: (args, ctx) => {
      const all = queue.getAll(ctx.userId) as any[];
      const filtered = args.status ? all.filter((q) => q.status === args.status) : all;
      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 1000);
      return { total: filtered.length, items: filtered.slice(0, limit) };
    },
  },
  {
    name: 'cancel_contact_queue',
    description: 'Cancel every pending step for one contact — the way to stop outreach to someone immediately.',
    inputSchema: obj({ contact_id: num('Contact id') }, ['contact_id']),
    handler: (args, ctx) => {
      queue.deleteByContact(Number(args.contact_id), ctx.userId);
      return { cancelled_for_contact: Number(args.contact_id) };
    },
  },
  {
    name: 'clear_failed_queue',
    description: 'Clear failed queue rows after reviewing them.',
    inputSchema: obj({}),
    handler: (_args, ctx) => {
      queue.clearFailed(ctx.userId);
      return { cleared: true };
    },
  },

  // ------------------------------------------------------------------ labels
  {
    name: 'list_labels',
    description: 'Labels available for tagging contacts.',
    inputSchema: obj({}),
    handler: (_args, ctx) => labels.getByTeam(requireTeam(ctx.userId)),
  },
  {
    name: 'create_label',
    description: 'Create a label, or return the existing one if the name is already taken.',
    inputSchema: obj({
      name: str('Label name'),
      color: str('Colour token, e.g. blue, emerald, amber'),
    }, ['name']),
    handler: (args, ctx) => {
      const id = labels.findOrCreate(requireTeam(ctx.userId), args.name, args.color);
      return { label_id: id, name: args.name };
    },
  },
  {
    name: 'label_contacts',
    description: 'Apply a label to many contacts at once.',
    inputSchema: obj({
      contact_ids: intArray('Contacts to tag'),
      label_id: num('Label id'),
    }, ['contact_ids', 'label_id']),
    handler: (args) => {
      contactLabels.bulkAdd(args.contact_ids.map((n: any) => Number(n)), Number(args.label_id));
      return { labelled: args.contact_ids.length };
    },
  },
  {
    name: 'unlabel_contact',
    description: 'Remove one label from one contact.',
    inputSchema: obj({
      contact_id: num('Contact id'),
      label_id: num('Label id'),
    }, ['contact_id', 'label_id']),
    handler: (args) => {
      contactLabels.remove(Number(args.contact_id), Number(args.label_id));
      return { removed: true };
    },
  },

  // --------------------------------------------------------- notes & history
  {
    name: 'add_note',
    description: 'Attach a note to a contact — research, context, or why they matter.',
    inputSchema: obj({
      contact_id: num('Contact id'),
      content: str('Note body'),
    }, ['contact_id', 'content']),
    handler: (args, ctx) => {
      const res = contactNotes.create(ctx.userId, Number(args.contact_id), args.content) as any;
      return { note_id: Number(res?.lastInsertRowid ?? 0) };
    },
  },
  {
    name: 'list_notes',
    description: 'Notes on a contact.',
    inputSchema: obj({ contact_id: num('Contact id') }, ['contact_id']),
    handler: (args) => contactNotes.getForContact(Number(args.contact_id)),
  },
  {
    name: 'contact_timeline',
    description: 'Chronological record of what happened with a contact: invites, messages, replies, status changes.',
    inputSchema: obj({
      contact_id: num('Contact id'),
      limit: num('Max events (default 50)'),
    }, ['contact_id']),
    handler: (args) => contactEvents.getForContact(Number(args.contact_id), Math.min(Number(args.limit) || 50, 200)),
  },

  // --------------------------------------------------------------- templates
  {
    name: 'list_templates',
    description: 'Saved message templates.',
    inputSchema: obj({}),
    handler: (_args, ctx) => templates.getAll(ctx.userId, teamIdFor(ctx.userId)),
  },
  {
    name: 'create_template',
    description: 'Save a reusable message template.',
    inputSchema: obj({
      name: str('Template name'),
      body: str('Message body; supports {{firstName}} {{company}} etc.'),
      subject: str('Optional subject'),
      shared_with_team: bool('Whether teammates can use it'),
    }, ['name', 'body']),
    handler: (args, ctx) => {
      const res = templates.create({
        user_id: ctx.userId,
        team_id: teamIdFor(ctx.userId),
        name: args.name,
        body: args.body,
        subject: args.subject,
        shared_with_team: args.shared_with_team,
      }) as any;
      return { template_id: Number(res?.lastInsertRowid ?? 0) };
    },
  },

  // --------------------------------------------------------------- campaigns
  {
    name: 'list_campaigns',
    description: 'Campaigns and their status.',
    inputSchema: obj({}),
    handler: (_args, ctx) => campaigns.getAll(ctx.userId),
  },
  {
    name: 'create_campaign',
    description: 'Create a campaign to group outreach under one effort.',
    inputSchema: obj({
      name: str('Campaign name'),
      description: str('What it is for'),
      sequence_id: num('Sequence to attach'),
    }, ['name']),
    handler: (args, ctx) => {
      const res = campaigns.create(ctx.userId, requireTeam(ctx.userId), {
        name: args.name,
        description: args.description,
        sequence_id: args.sequence_id ? Number(args.sequence_id) : undefined,
      }) as any;
      return { campaign_id: Number(res?.lastInsertRowid ?? 0) };
    },
  },

  // ------------------------------------------------------- inbox & reporting
  {
    name: 'list_messages',
    description: 'Messages sent and replies received.',
    inputSchema: obj({ limit: num('Max rows (default 100)') }),
    handler: (args, ctx) => {
      const all = messages.getAll(ctx.userId) as any[];
      return all.slice(0, Math.min(Number(args.limit) || 100, 500));
    },
  },
  {
    name: 'get_stats',
    description: "Today's activity and the trend behind it: connections sent, messages sent, replies received.",
    inputSchema: obj({ days: num('Days of history (default 30)') }),
    handler: (args, ctx) => {
      const u = users.getById(ctx.userId) as any;
      return {
        today: stats.getToday(ctx.userId, u?.timezone),
        daily: stats.getDaily(Math.min(Number(args.days) || 30, 365), ctx.userId),
      };
    },
  },
  {
    name: 'get_account_health',
    description: 'Account health score — the signal for whether sending volume is safe.',
    inputSchema: obj({}),
    handler: (_args, ctx) => accountHealth.getScore(ctx.userId),
  },
  {
    name: 'get_warmup_status',
    description: 'Warmup state and the daily limit currently being enforced, which may be below the configured limit.',
    inputSchema: obj({}),
    handler: (_args, ctx) => ({
      status: warmup.getStatus(ctx.userId),
      effective_daily_limit: warmup.getEffectiveLimit(ctx.userId),
    }),
  },
  {
    name: 'recent_activity',
    description: 'Recent actions taken in the account.',
    inputSchema: obj({ limit: num('Max rows (default 50)') }),
    handler: (args, ctx) => activityLog.getRecent(Math.min(Number(args.limit) || 50, 200), ctx.userId),
  },
];

export const MCP_TOOL_MAP: Record<string, McpTool> = Object.fromEntries(
  MCP_TOOLS.map((t) => [t.name, t])
);
