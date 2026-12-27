/**
 * THE BREAKDOWN — Story Page Tests
 *
 * Tests buildStoryPage() output structure, sections, SEO, breadcrumbs, and filtering.
 */

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import fs from 'node:fs';
import path from 'node:path';
import { buildStoryPage } from '../features/story/view-model';
import { bootstrapServices } from '../lib/bootstrap';
import { MobileStoryContext } from '../components/story/MobileStoryContext';
import { StoryProgressBar } from '../components/rxs/StoryProgress';
import type { Services } from '../services/registry';
import type { Story, Topic, Entity, StoryBlock } from '../types/canonical';

async function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, name: string) {
    if (condition) {
      console.log(`  PASS: ${name}`);
      passed++;
    } else {
      console.error(`  FAIL: ${name}`);
      failed++;
    }
  }

  // Initialize real services for the view model
  const services = bootstrapServices();
  const allStories = await services.stories.getStories({ pageSize: 1 });
  const testStory = allStories.data[0];

  if (!testStory) {
    console.error('  FAIL: No stories found in data layer to test');
    process.exit(1);
  }

  // Test 1: buildStoryPage returns a valid ViewModel
  try {
    const vm = await buildStoryPage(services, testStory.slug);
    assert(vm !== null, 'buildStoryPage returns a view model');
    assert(vm!.story.slug === testStory.slug, 'Slug matches input');
    assert(vm!.breadcrumbs.length === 2, 'Breadcrumbs generated');
  } catch (e) {
    console.error('  FAIL: buildStoryPage basic structure threw exception', e);
    failed++;
  }

  // Test 2: Blocks are generated with regions
  try {
    const vm = await buildStoryPage(services, testStory.slug);
    const blocks = vm!.story.blocks;
    const heroBlock = blocks.find((b: StoryBlock) => b.region === 'hero');
    const footerBlocks = blocks.filter((b: StoryBlock) => b.region === 'footer');
    assert(!!heroBlock, 'Hero block is assigned to hero region');
    assert(footerBlocks.length > 0, 'Footer blocks generated');
  } catch (e) {
    console.error('  FAIL: Blocks check threw exception', e);
    failed++;
  }

  // Test 3: SEO data is generated correctly
  try {
    const vm = await buildStoryPage(services, testStory.slug);
    assert(vm!.seo.title === testStory.title, 'SEO title includes headline');
    // We expect the SEO description to fall back correctly or match
    assert(typeof vm!.seo.description === 'string', 'SEO description is a string');
  } catch (e) {
    console.error('  FAIL: SEO check threw exception', e);
    failed++;
  }

  // Test 4: MobileStoryContext WSI-009 empty state & in-flow trigger checks
  const emptyContextHtml = renderToStaticMarkup(
    React.createElement(MobileStoryContext, {
      timeline: { title: 'Timeline', events: [] },
      keyNumbers: [],
    })
  );
  assert(emptyContextHtml === '', 'MobileStoryContext returns null/empty when timeline and keyNumbers are empty');

  const populatedContextHtml = renderToStaticMarkup(
    React.createElement(MobileStoryContext, {
      timeline: {
        title: 'Timeline',
        events: [{ date: '2026-07-01', title: 'Statutory transition', description: 'Act takes effect.' }],
      },
      keyNumbers: [
        { label: 'Guarantee', value: '125 days' },
        { label: 'Coverage', value: 'Rural HHs' },
      ],
    })
  );
  assert(
    populatedContextHtml.includes('Context &amp; Timeline') &&
      populatedContextHtml.includes('2 key numbers · 1 event') &&
      populatedContextHtml.includes('type="button"') &&
      populatedContextHtml.includes('aria-expanded="false"') &&
      populatedContextHtml.includes('aria-controls="mobile-context-panel"') &&
      !populatedContextHtml.includes('fixed bottom-'),
    'MobileStoryContext renders in-flow accessible trigger without fixed bottom- overlay'
  );

  const storyShellSrc = fs.readFileSync(path.resolve(process.cwd(), 'components/rxs/StoryShell.tsx'), 'utf8');
  const mountCount = (storyShellSrc.match(/<MobileStoryContext\b/g) || []).length;
  assert(mountCount === 1, 'StoryShell mounts MobileStoryContext exactly once');

  // Test 5: WSI-010 Option A removes redundant StoryProgress while preserving StoryProgressBar, Control B, and Control C
  const progressBarCount = (storyShellSrc.match(/<StoryProgressBar\b/g) || []).length;
  const redundantProgressCount = (storyShellSrc.match(/<StoryProgress\s*\/>/g) || []).length;
  assert(progressBarCount === 2, 'StoryShell preserves StoryProgressBar on both story and chapter views');
  assert(redundantProgressCount === 0, 'StoryShell omits redundant StoryProgress reading-mode bar');
  assert(
    storyShellSrc.includes('aria-label="Reading mode"') &&
      storyShellSrc.includes('?mode=${modeValue}') &&
      storyShellSrc.includes('aria-label="Reading depth"'),
    'StoryShell preserves Control B (?mode=) and Control C (Reading depth)'
  );
  (globalThis as { React?: typeof React }).React = React;
  const progressBarHtml = renderToStaticMarkup(React.createElement(StoryProgressBar, { progress: 42 }));
  assert(
    progressBarHtml.includes('role="progressbar"') && progressBarHtml.includes('aria-valuenow="42"'),
    'StoryProgressBar renders accessible progressbar markup'
  );

  console.log(`\nStory Page Tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
