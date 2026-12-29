'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { StoryShell } from '@/components/rxs/StoryShell';
import { applyReadingModePolicy } from '@/lib/story/reading-mode-policy';
import type { StoryPresentationModel } from '@/lib/story/presentation-model';
import type { ReadingMode, Fix } from '@/types/canonical';
import type { NextBestUnderstandingPlan } from '@/lib/comprehension/next-best-understanding';

export interface ClientStoryExperienceProps {
  presentationModel: StoryPresentationModel;
  relatedTopicLinks: { slug: string; name: string }[];
  relatedEntityLinks: { slug: string; name: string }[];
  publishedCorrections: any[];
  nextBestPlan?: NextBestUnderstandingPlan;
  relatedFixes: Fix[];
}

function ReadingModeParamSync({ onModeChange }: { onModeChange: (mode: ReadingMode) => void }) {
  const searchParams = useSearchParams();
  const rawMode = searchParams.get('mode');

  useEffect(() => {
    const nextMode: ReadingMode = rawMode === 'quick' || rawMode === 'deep' ? rawMode : 'standard';
    onModeChange(nextMode);
  }, [rawMode, onModeChange]);

  return null;
}

export function ClientStoryExperience({
  presentationModel,
  relatedTopicLinks,
  relatedEntityLinks,
  publishedCorrections,
  nextBestPlan,
  relatedFixes,
}: ClientStoryExperienceProps) {
  // Default to 'standard' synchronously during SSR so the full story shell renders in initial
  // HTML instead of suspending at a null boundary (prevents footer CLS ~0.6-0.9 and delayed LCP).
  const [mode, setMode] = useState<ReadingMode>('standard');

  const visibleExperience = applyReadingModePolicy(presentationModel, mode);

  return (
    <>
      <Suspense fallback={null}>
        <ReadingModeParamSync onModeChange={setMode} />
      </Suspense>
      <StoryShell
        visibleExperience={visibleExperience}
        relatedTopicLinks={relatedTopicLinks}
        relatedEntityLinks={relatedEntityLinks}
        publishedCorrections={publishedCorrections}
        nextBestPlan={nextBestPlan}
        relatedFixes={relatedFixes}
      />
    </>
  );
}
