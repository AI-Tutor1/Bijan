import { NextResponse, after } from 'next/server';
import { supabaseServer } from '@/lib/supabase/server';
import { runEval } from '@/lib/run-eval';

// runEval pulls in node:fs and the Anthropic SDK — must run on Node.
export const runtime = 'nodejs';
// Eval runs after the response via `after()`; this caps the deferred work.
export const maxDuration = 300;

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });

  const { source_type, source_url, company, title, raw_jd } = body;
  if (!source_type) {
    return NextResponse.json({ error: 'source_type required' }, { status: 400 });
  }
  if (!source_url && !raw_jd) {
    return NextResponse.json({ error: 'need source_url or raw_jd' }, { status: 400 });
  }

  const sb = supabaseServer();
  const { data, error } = await sb
    .from('jobs')
    .upsert(
      {
        source_type,
        source_url: source_url || null,
        company: company || null,
        title: title || null,
        raw_jd: raw_jd || null,
      },
      { onConflict: 'source_url' },
    )
    .select('id')
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Ensure an applications row exists at status=evaluated, no triage yet.
  await sb
    .from('applications')
    .upsert({ job_id: data.id }, { onConflict: 'job_id', ignoreDuplicates: true });

  // Fire evaluation after the response is sent. runEval is best-effort here
  // (Vercel may kill the container) — its pending-row guard + future sweep
  // cron are what make this recoverable.
  after(async () => {
    try {
      await runEval(data.id);
    } catch (e) {
      console.error('[intake] background runEval failed', { jobId: data.id, error: (e as Error).message });
    }
  });

  return NextResponse.json({ ok: true, id: data.id });
}
