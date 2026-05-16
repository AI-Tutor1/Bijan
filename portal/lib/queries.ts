import { supabaseServer } from './supabase/server';
import type { JobRow, Triage, Status, Stage, EvaluationStatus } from './supabase/types';

// Derive the UI-level pipeline stage from raw DB state. The truth of
// "has this job been scored?" lives in the evaluations row, NOT in
// applications.status (which defaults to 'evaluated' for every new row).
export function deriveStage(args: {
  triage: Triage;
  status: Status | null;
  evalStatus: EvaluationStatus | null;
}): Stage {
  const { triage, status, evalStatus } = args;
  if (triage === 'reject' || status === 'discarded' || status === 'rejected' || status === 'skip') {
    return 'closed';
  }
  if (status === 'applied' || status === 'responded' || status === 'interview' || status === 'offer') {
    return 'applied';
  }
  if (triage === 'approve' || triage === 'manual') return 'reviewed';
  if (evalStatus === 'completed') return 'scored';
  if (evalStatus === 'pending') return 'scoring';
  // 'failed' or no evaluation row: still in queue from the user's POV.
  return 'queued';
}

export async function listJobs(filter?: {
  triage?: Triage | 'pending';
  status?: Status;
  stage?: Stage;
}): Promise<JobRow[]> {
  const sb = supabaseServer();

  // Pull jobs + latest evaluation + application in one round-trip-ish.
  // Order evaluations newest-first so [0] is the most recent attempt.
  const { data: jobs, error: jobsErr } = await sb
    .from('jobs')
    .select(
      `
      id,
      company,
      title,
      source_url,
      scanned_at,
      evaluations ( confidence_score, letter_grade, status, evaluated_at ),
      applications ( triage, status )
    `,
    )
    .order('scanned_at', { ascending: false });

  if (jobsErr) throw jobsErr;

  const rows: JobRow[] = (jobs ?? []).map((j: any) => {
    const pickOne = (x: unknown) => (Array.isArray(x) ? (x[0] ?? null) : (x ?? null));
    const app = pickOne(j.applications);

    // Pick the most recent evaluation (regardless of status) so the UI
    // reflects in-flight 'pending' rows correctly.
    const evals: any[] = Array.isArray(j.evaluations)
      ? j.evaluations
      : j.evaluations
        ? [j.evaluations]
        : [];
    const latestEval = evals
      .slice()
      .sort((a, b) => (b.evaluated_at ?? '').localeCompare(a.evaluated_at ?? ''))[0] ?? null;

    // Score should only show for completed evaluations. A pending row has
    // confidence_score=null anyway, but be explicit.
    const isCompleted = latestEval?.status === 'completed';
    const triage = (app?.triage ?? null) as Triage;
    const status = (app?.status ?? 'evaluated') as Status;
    const stage = deriveStage({
      triage,
      status,
      evalStatus: (latestEval?.status ?? null) as EvaluationStatus | null,
    });

    return {
      id: j.id,
      company: j.company,
      title: j.title,
      source_url: j.source_url,
      scanned_at: j.scanned_at,
      confidence_score: isCompleted ? (latestEval?.confidence_score ?? null) : null,
      letter_grade: isCompleted ? (latestEval?.letter_grade ?? null) : null,
      triage,
      status,
      stage,
    };
  });

  let filtered = rows;
  if (filter?.triage === 'pending') {
    filtered = filtered.filter((r) => r.triage == null);
  } else if (filter?.triage) {
    filtered = filtered.filter((r) => r.triage === filter.triage);
  }
  if (filter?.status) {
    filtered = filtered.filter((r) => r.status === filter.status);
  }
  if (filter?.stage) {
    filtered = filtered.filter((r) => r.stage === filter.stage);
  }
  return filtered.sort((a, b) => (b.confidence_score ?? -1) - (a.confidence_score ?? -1));
}

export async function getJob(id: string) {
  const sb = supabaseServer();
  const { data, error } = await sb
    .from('jobs')
    .select(
      `*,
       evaluations(*),
       applications(*),
       form_answers(*),
       cv_versions(*)`,
    )
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function getReportMarkdown(reportPath: string | null): Promise<string | null> {
  if (!reportPath) return null;
  const sb = supabaseServer();
  const { data, error } = await sb.storage.from('reports').download(reportPath);
  if (error) return null;
  return await data.text();
}

export async function listInterviewQuestions(opts?: { search?: string; tag?: string }) {
  const sb = supabaseServer();
  let q = sb.from('interview_questions').select('*').order('created_at', { ascending: false });
  if (opts?.tag) q = q.contains('tags', [opts.tag]);
  if (opts?.search) q = q.or(`question.ilike.%${opts.search}%,answer.ilike.%${opts.search}%`);
  const { data, error } = await q;
  if (error) throw error;
  return data ?? [];
}

export async function getProfile() {
  const sb = supabaseServer();
  const { data, error } = await sb.from('profile').select('*').limit(1).maybeSingle();
  if (error) throw error;
  return data;
}
