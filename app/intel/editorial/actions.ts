'use server';

/**
 * Editorial Calendar — Server Actions
 *
 * Governing document: AGENTS.md (Editorial Calendar + Autonomous Weekly Publishing)
 *
 * Every action goes through auth checks and the publication gate.
 * No action bypasses validation.
 */

import { revalidatePath } from 'next/cache';
import {
  EDITORIAL_SCHEDULE_COLUMNS,
  createScheduleEntry,
  updateScheduleEntry,
  getWeeklyPlan,
  validateAndPublishDueStories,
} from '@/services/editorial/schedule';
import { STORY_DETAIL_COLUMNS } from '@/services/repositories/supabase/story';
import { validateStoryForPublication } from '@/lib/editorial/publication-gate';
import {
  evaluatePublicationContractAsync,
  executePostPublicationEffects,
} from '@/lib/editorial/canonical-publication';
import { RepositoryFactory } from '@/services/factory/repository';
import { getServiceClient } from '@/supabase/client';
import { requireRole } from '@/features/auth/require-role';
import type {
  EditorialScheduleEntry,
  PublicationGateResult,
  ScheduleStatus,
} from '@/types/editorial-calendar';

// ─── Schedule Management ─────────────────────────────────────────────────────

export async function scheduleStoryAction(params: {
  storyId: string;
  slotDate: string;
  slotPosition: number;
  priority?: number;
  category?: string;
  rationale?: string;
  notes?: string;
}): Promise<{ success: boolean; entry?: EditorialScheduleEntry; error?: string }> {
  try {
    await requireRole('editor');
    const entry = await createScheduleEntry({
      storyId: params.storyId,
      slotDate: params.slotDate,
      slotPosition: params.slotPosition,
      priority: params.priority || 5,
      category: params.category || 'explainer',
      rationale: params.rationale,
      notes: params.notes,
      status: 'planned',
    });

    // Also update the story's scheduled_at
    const db = getServiceClient();
    await db
      .from('stories')
      .update({
        scheduled_at: `${params.slotDate}T09:00:00Z`,
        status: 'scheduled',
        updated_at: new Date().toISOString(),
      })
      .eq('id', params.storyId);

    revalidatePath('/intel/editorial/calendar');
    revalidatePath('/intel/editorial');
    return { success: true, entry };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

export async function updateScheduleEntryAction(
  id: string,
  updates: Partial<Pick<EditorialScheduleEntry, 'status' | 'priority' | 'rationale' | 'notes'>>,
): Promise<{ success: boolean; entry?: EditorialScheduleEntry; error?: string }> {
  try {
    await requireRole('editor');
    const entry = await updateScheduleEntry(id, updates);
    revalidatePath('/intel/editorial/calendar');
    return { success: true, entry };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

export async function cancelScheduleAction(
  id: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    await requireRole('editor');
    await updateScheduleEntry(id, { status: 'skipped' });
    revalidatePath('/intel/editorial/calendar');
    return { success: true };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

// ─── Validation ──────────────────────────────────────────────────────────────

export async function validateStoryAction(
  storyId: string,
  scheduleId?: string,
): Promise<{ success: boolean; result?: PublicationGateResult; error?: string }> {
  try {
    await requireRole('editor');
    const db = getServiceClient();
    const { data: storyRow, error: storyError } = await db
      .from('stories')
      .select(STORY_DETAIL_COLUMNS)
      .eq('id', storyId)
      .single();

    if (storyError || !storyRow) {
      return { success: false, error: 'Story not found' };
    }

    // Minimal story shape for validation
    const story = {
      id: storyRow.id,
      title: storyRow.title,
      slug: storyRow.slug,
      headline: storyRow.headline || storyRow.title,
      summary: storyRow.summary || '',
      heroImage: storyRow.hero_image || '',
      author: storyRow.author || '',
      category: storyRow.category || '',
      status: storyRow.status,
      storyType: 'standard',
      evidenceScore: storyRow.evidence_score || 0,
      readingTime: storyRow.reading_time || 0,
      publishedAt: storyRow.published_at || '',
      createdAt: storyRow.created_at,
      updatedAt: storyRow.updated_at,
      tags: storyRow.tags || [],
      blocks: storyRow.blocks || [],
      sources: storyRow.sources || [],
      claims: storyRow.claims || [],
      timeline: storyRow.timeline || [],
      faq: storyRow.faq || [],
      charts: storyRow.charts || [],
      relatedStoryIds: storyRow.related_story_ids || [],
      relatedEntityIds: storyRow.related_entity_ids || [],
      relatedTopicIds: storyRow.related_topic_ids || [],
      goldStandardAudit: (storyRow as any).gold_standard_audit,
      contentFingerprint: (storyRow as any).content_fingerprint,
    };

    const result = validateStoryForPublication(
      { storyId, scheduleId, triggeredBy: 'manual' },
      story as never,
    );

    if (result.passed && scheduleId) {
      await updateScheduleEntry(scheduleId, { status: 'validated' });
    } else if (!result.passed && scheduleId) {
      const failedChecks = result.checks.filter(c => !c.passed);
      await updateScheduleEntry(scheduleId, {
        status: 'blocked',
        blockReason: failedChecks.map(c => c.reason).join('; '),
      });
    }

    revalidatePath('/intel/editorial/calendar');
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

// ─── Publishing ──────────────────────────────────────────────────────────────

export async function publishNowAction(
  storyId: string,
  scheduleId?: string,
): Promise<{ success: boolean; result?: PublicationGateResult; error?: string }> {
  try {
    const principal = await requireRole('editor');
    const repo = RepositoryFactory.getStoryRepository();
    const existingStory = await repo.getStory(storyId);

    if (!existingStory) {
      return { success: false, error: 'Story not found' };
    }

    const decision = await evaluatePublicationContractAsync(
      existingStory,
      existingStory,
      principal,
      { scheduleId, triggeredBy: 'manual' }
    );

    if (!decision.allowed) {
      return {
        success: false,
        error: decision.error,
        result: decision.gateResult,
      };
    }

    if (!decision.publicationToken) {
      return {
        success: false,
        error: 'Publication token was not issued',
        result: decision.gateResult,
      };
    }

    const now = new Date().toISOString();
    await repo.saveStory(
      {
        ...decision.updatedStory!,
        status: 'published',
        publicationStatus: 'published',
        publishedAt: decision.updatedStory!.publishedAt || now,
        updatedAt: now,
      },
      { publicationToken: decision.publicationToken }
    );

    executePostPublicationEffects(decision.updatedStory!, principal, decision.gateResult);

    if (scheduleId) {
      await updateScheduleEntry(scheduleId, {
        status: 'published',
      });
    }

    revalidatePath('/intel/editorial/calendar');
    revalidatePath('/intel/editorial');
    return { success: true, result: decision.gateResult };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

// ─── Query ───────────────────────────────────────────────────────────────────

export async function getWeeklyPlanAction(
  weekStart: string,
): Promise<{ success: boolean; plan?: Awaited<ReturnType<typeof getWeeklyPlan>>; error?: string }> {
  try {
    await requireRole('reporter');
    const plan = await getWeeklyPlan(weekStart);
    return { success: true, plan };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

export async function getAllScheduledEntriesAction(): Promise<{
  success: boolean;
  entries?: EditorialScheduleEntry[];
  error?: string;
}> {
  try {
    await requireRole('reporter');
    const db = getServiceClient();
    const { data, error } = await db
      .from('editorial_schedule')
      .select(EDITORIAL_SCHEDULE_COLUMNS)
      .order('slot_date', { ascending: false })
      .order('slot_position', { ascending: true })
      .limit(50);

    if (error) throw error;
    const entries = (data || []).map((row) => ({
      id: row.id,
      storyId: row.story_id,
      slotDate: row.slot_date,
      slotPosition: row.slot_position,
      priority: row.priority,
      category: row.category,
      rationale: row.rationale || undefined,
      notes: row.notes || undefined,
      status: row.status as ScheduleStatus,
      validatedAt: row.validated_at || undefined,
      publishedAt: row.published_at || undefined,
      blockedAt: row.blocked_at || undefined,
      blockReason: row.block_reason || undefined,
      fallbackScheduleId: row.fallback_schedule_id || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    return { success: true, entries };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}

export async function runPublishDueAction(): Promise<{
  success: boolean;
  results?: PublicationGateResult[];
  error?: string;
}> {
  try {
    await requireRole('editor');
    const results = await validateAndPublishDueStories();
    revalidatePath('/intel/editorial/calendar');
    revalidatePath('/intel/editorial');
    return { success: true, results };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : 'Unknown error' };
  }
}
