import { sequences, users, getDb } from '@/lib/db';
import { substituteVariables } from '@/lib/constants';

export interface EnrollResult {
  queued: number;
  total: number;
  skipped: number[];
}

export interface EnrollOptions {
  /**
   * Per-contact message overrides, keyed by contact id (as a string).
   * When present for a contact, this text is written to queue.message_text
   * verbatim and the sequence template is not consulted at all.
   *
   * This is the hook for externally generated, personalised copy — the
   * send engine prefers queue.message_text over the step template.
   */
  messageOverrides?: Record<string, string>;
}

/**
 * Enroll contacts into a sequence: queue step 1 for each, spread across days
 * according to the user's daily limit and send window, and mark them queued.
 *
 * Shared by the dashboard's bulk-sequence endpoint and the MCP server so both
 * schedule identically.
 */
export function enrollContacts(
  userId: number,
  sequenceId: number,
  contactIds: number[],
  opts: EnrollOptions = {}
): EnrollResult {
  const seq = sequences.getById(sequenceId, userId) as any;
  if (!seq) throw new Error('Sequence not found');

  const steps = typeof seq.steps === 'string' ? JSON.parse(seq.steps) : seq.steps;
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('Sequence has no steps');

  const user = users.getById(userId) as any;
  const dailyLimit = user?.daily_limit || 20;
  const schedule = user?.send_schedule || {};
  const startHour = parseInt((schedule.mon?.start || '08:00').split(':')[0]);
  const endHour = parseInt((schedule.mon?.end || '17:00').split(':')[0]);
  const windowMinutes = (endHour - startHour) * 60;

  // Fisher-Yates shuffle so enrollment order doesn't mirror import order
  const shuffledIds = [...contactIds];
  for (let i = shuffledIds.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledIds[i], shuffledIds[j]] = [shuffledIds[j], shuffledIds[i]];
  }

  const db = getDb();
  const insertQueue = db.prepare(`
    INSERT INTO queue (user_id, contact_id, sequence_id, step_number, action_type, message_text, scheduled_at, template_variant)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateContactStatus = db.prepare(`UPDATE contacts SET status = ? WHERE id = ? AND user_id = ?`);
  const getContact = db.prepare(`SELECT * FROM contacts WHERE id = ? AND user_id = ?`);

  const skipped: number[] = [];

  const queueAll = db.transaction((idList: number[]) => {
    let queued = 0;
    for (let i = 0; i < idList.length; i++) {
      const contactId = idList[i];
      const c = getContact.get(contactId, userId) as any;
      if (!c) {
        skipped.push(contactId);
        continue;
      }

      const step = steps[0];
      let messageText = '';
      let variantLabel: string | undefined;

      const override = opts.messageOverrides ? opts.messageOverrides[String(contactId)] : undefined;
      if (override && override.trim()) {
        messageText = override;
        variantLabel = 'custom';
      } else if (step.variants && Array.isArray(step.variants) && step.variants.length > 0) {
        const variant = step.variants[Math.floor(Math.random() * step.variants.length)];
        messageText = variant.template ? substituteVariables(variant.template, c) : '';
        variantLabel = variant.label || `V${step.variants.indexOf(variant) + 1}`;
      } else {
        messageText = step.template ? substituteVariables(step.template, c) : '';
      }

      // Spread across days with random jitter so sends don't look mechanical
      const dayOffset = Math.floor(i / dailyLimit);
      const positionInDay = i % dailyLimit;
      const minuteOffset = Math.floor((positionInDay / dailyLimit) * windowMinutes) + Math.floor(Math.random() * 15);
      const scheduledAt = new Date();
      scheduledAt.setDate(scheduledAt.getDate() + dayOffset);
      scheduledAt.setHours(startHour, minuteOffset, Math.floor(Math.random() * 60), 0);

      insertQueue.run(
        userId,
        contactId,
        sequenceId,
        1,
        step.action,
        messageText || null,
        scheduledAt.toISOString(),
        variantLabel || null
      );
      updateContactStatus.run('queued', contactId, userId);
      queued++;
    }
    return queued;
  });

  const queued = queueAll(shuffledIds) as number;
  return { queued, total: contactIds.length, skipped };
}
