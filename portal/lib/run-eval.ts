import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { supabaseServer } from './supabase/server';
import { fetchJobDescription } from './fetch-jd';

// Read mode prompts from a path RELATIVE TO THIS FILE (not process.cwd) so it
// works locally (parent ../modes synced via prebuild) and on Vercel
// (committed lib/_modes/). Source of truth is repo modes/; copies live here.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODES_DIR = path.join(HERE, '_modes');

const SYSTEM_PROMPT = (() => {
  const shared = readSafe(path.join(MODES_DIR, '_shared.md'));
  const oferta = readSafe(path.join(MODES_DIR, 'oferta.md'));
  const profile = readSafe(path.join(MODES_DIR, '_profile.md'));
  return [shared, oferta, profile].filter(Boolean).join('\n\n---\n\n');
})();

function readSafe(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

export interface RunEvalResult {
  ok: boolean;
  evaluation_id?: string;
  confidence?: number | null;
  letter_grade?: string | null;
  report_path?: string;
  error?: string;
  skipped?: boolean;
  reason?: string;
}

// Skip a fresh re-eval if a completed one exists within this many ms.
// Prevents double-burning Sonnet tokens on intake double-submits and on the
// future sweep-evals cron retries. A manual Re-run from the UI passes
// { force: true } and bypasses this window.
const RECENT_COMPLETION_WINDOW_MS = 6 * 60 * 60 * 1000;

export async function runEval(
  jobId: string,
  opts: { force?: boolean } = {},
): Promise<RunEvalResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { ok: false, error: 'ANTHROPIC_API_KEY not set in .env.local' };
  }

  const sb = supabaseServer();

  // Idempotency guard: if an in-flight evaluation exists, never start a
  // second one (race protection). A completed evaluation within the
  // recent window is also skipped UNLESS the caller asked to force.
  const recentCutoff = new Date(Date.now() - RECENT_COMPLETION_WINDOW_MS).toISOString();
  const { data: existing } = await sb
    .from('evaluations')
    .select('id, status, evaluated_at')
    .eq('job_id', jobId)
    .order('evaluated_at', { ascending: false })
    .limit(1);
  const last = existing?.[0];
  if (last) {
    if (last.status === 'pending') {
      return { ok: true, skipped: true, reason: 'evaluation in flight', evaluation_id: last.id };
    }
    if (!opts.force && last.status === 'completed' && last.evaluated_at >= recentCutoff) {
      return { ok: true, skipped: true, reason: 'recent completed evaluation exists', evaluation_id: last.id };
    }
  }

  // Fetch job
  const { data: job, error: jobErr } = await sb.from('jobs').select('*').eq('id', jobId).single();
  if (jobErr || !job) {
    return { ok: false, error: `job ${jobId} not found` };
  }

  // Reserve a pending row immediately. This makes concurrent calls visible
  // in the dashboard as `stage='scoring'` and lets a future sweep cron
  // recover orphans if waitUntil is killed mid-flight.
  const { data: pendingRow, error: pendingErr } = await sb
    .from('evaluations')
    .insert({ job_id: jobId, status: 'pending' })
    .select('id')
    .single();
  if (pendingErr || !pendingRow) {
    return { ok: false, error: `reserve pending evaluation: ${pendingErr?.message}` };
  }
  const evaluationId = pendingRow.id;

  // From here on, ANY return path must update the pending row to a terminal
  // state ('completed' or 'failed'). Use the helper.
  const fail = async (msg: string): Promise<RunEvalResult> => {
    await sb
      .from('evaluations')
      .update({ status: 'failed', error_message: msg })
      .eq('id', evaluationId);
    return { ok: false, error: msg, evaluation_id: evaluationId };
  };

  // Get JD text — prefer raw_jd, else fetch source_url
  let jdText = job.raw_jd as string | null;
  if (!jdText && job.source_url && !job.source_url.startsWith('bijan://')) {
    try {
      jdText = await fetchJobDescription(job.source_url);
    } catch (e) {
      return fail(`failed to fetch ${job.source_url}: ${(e as Error).message}`);
    }
  }
  if (!jdText) return fail('no raw_jd and no fetchable source_url');

  // Get profile
  const { data: profile, error: profileErr } = await sb
    .from('profile')
    .select('cv_md, goals_md')
    .limit(1)
    .maybeSingle();
  if (profileErr || !profile) return fail('no profile row found');

  // Build messages with prompt caching on the (large, stable) system prompt
  const client = new Anthropic({ apiKey });

  const userPrompt = [
    '## Candidate CV',
    profile.cv_md,
    profile.goals_md ? `\n## Goals / preferences\n${profile.goals_md}` : '',
    `\n## Job posting${job.company ? ` — ${job.company}` : ''}${job.title ? ` (${job.title})` : ''}`,
    `Source: ${job.source_url || 'pasted JD'}`,
    '',
    jdText.slice(0, 30_000), // safety cap
    '',
    '---',
    '',
    'Produce the FULL A-G evaluation report in markdown, exactly as oferta.md specifies. Include `**Score:** X/5`, `**Confidence:** NN/100`, and end with the fenced ```bijan-evaluation JSON block.',
  ].join('\n');

  let report: string;
  try {
    const resp = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 8000,
      system: [
        {
          type: 'text',
          text: SYSTEM_PROMPT,
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [{ role: 'user', content: userPrompt }],
    });
    report = resp.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  } catch (e) {
    return fail(`Anthropic API: ${(e as Error).message}`);
  }

  // Parse the bijan-evaluation JSON block
  const match = report.match(/```bijan-evaluation\s*\n([\s\S]*?)\n```/);
  let parsed: Record<string, unknown> = {};
  if (match) {
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      // tolerate malformed JSON; we still store the markdown
    }
  }

  // Upload markdown report to Storage
  const slug = (job.company || 'unknown').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const reportPath = `${jobId}/${Date.now()}-${slug}.md`;
  const { error: upErr } = await sb.storage
    .from('reports')
    .upload(reportPath, report, { contentType: 'text/markdown', upsert: true });
  if (upErr) return fail(`upload report: ${upErr.message}`);

  // Promote pending row to completed with parsed fields
  const confidence = typeof parsed.confidence === 'number' ? Math.round(parsed.confidence) : null;
  const letter = typeof parsed.letter_grade === 'string' ? parsed.letter_grade : null;
  const { error: updErr } = await sb
    .from('evaluations')
    .update({
      status: 'completed',
      error_message: null,
      confidence_score: confidence,
      letter_grade: letter,
      block_a: parsed.block_a ?? null,
      block_b: parsed.block_b ?? null,
      block_c: parsed.block_c ?? null,
      block_d: parsed.block_d ?? null,
      block_e: parsed.block_e ?? null,
      block_f: parsed.block_f ?? null,
      report_md_path: reportPath,
      evaluated_at: new Date().toISOString(),
    })
    .eq('id', evaluationId);
  if (updErr) return fail(`finalize evaluation: ${updErr.message}`);

  // Ensure an applications row exists at status=evaluated (if not already)
  await sb
    .from('applications')
    .upsert({ job_id: jobId, status: 'evaluated' }, { onConflict: 'job_id', ignoreDuplicates: true });

  return {
    ok: true,
    evaluation_id: evaluationId,
    confidence,
    letter_grade: letter,
    report_path: reportPath,
  };
}
