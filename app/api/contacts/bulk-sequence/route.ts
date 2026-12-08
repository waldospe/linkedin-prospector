import { NextRequest, NextResponse } from 'next/server';
import { getEffectiveUser } from '@/lib/api-auth';
import { enrollContacts } from '@/lib/enroll';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const { effectiveUserId, userId: authUserId } = getEffectiveUser(req);
    const userId = effectiveUserId || authUserId;
    const { ids, sequence_id } = await req.json();

    if (!Array.isArray(ids) || ids.length === 0 || !sequence_id) {
      return NextResponse.json({ error: 'Contact IDs and sequence_id required' }, { status: 400 });
    }

    const { queued, total } = enrollContacts(userId!, sequence_id, ids);
    return NextResponse.json({ queued, total });
  } catch (error: any) {
    console.error('BULK SEQUENCE ERROR:', error.message);
    const status = /not found|no steps/i.test(error.message) ? 404 : 500;
    return NextResponse.json({ error: error.message }, { status });
  }
}
