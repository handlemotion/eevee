import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyZeroVmLookup,
  FAST_LOOKUP_RESEARCH_MODEL,
  FAST_LOOKUP_SIMPLE_MODEL,
  runZeroVmLookup,
} from '../src/tasks/fast-lookup.js';

test('classifyZeroVmLookup accepts pure read-only lookups and routes simple vs research', () => {
  const simple = classifyZeroVmLookup({
    description: 'What is the latest stable Node.js LTS release date?',
  });
  assert.equal(simple.eligible, true);
  assert.equal(simple.preferredModel, FAST_LOOKUP_SIMPLE_MODEL);

  const research = classifyZeroVmLookup({
    description: 'Compare the specs and pros and cons of M4 Pro vs M4 Max for local LLMs',
  });
  assert.equal(research.eligible, true);
  assert.equal(research.preferredModel, FAST_LOOKUP_RESEARCH_MODEL);
});

test('classifyZeroVmLookup rejects interactive, login, checkout, visual, coding, computer, and sealed input tasks', () => {
  assert.equal(
    classifyZeroVmLookup({ description: 'What is the latest release?', target: 'computer' }).eligible,
    false,
  );
  assert.equal(
    classifyZeroVmLookup({ description: 'What is the latest release?', inputNames: ['github_password'] }).eligible,
    false,
  );
  assert.equal(
    classifyZeroVmLookup({ description: 'Sign in to my account portal and check my invoice' }).eligible,
    false,
  );
  assert.equal(
    classifyZeroVmLookup({ description: 'Buy tickets and pick 2 seats from the seat map' }).eligible,
    false,
  );
  assert.equal(
    classifyZeroVmLookup({ description: 'Take a screenshot of the landing page layout' }).eligible,
    false,
  );
  assert.equal(
    classifyZeroVmLookup({ description: 'Clone the repo and fix the failing unit test' }).eligible,
    false,
  );
  assert.equal(
    classifyZeroVmLookup({ description: 'Find the exact shipped total on Amazon for ESP32S3' }).eligible,
    false,
  );
});

test('runZeroVmLookup returns synthesized answer via Exa + OpenAI without waking a VM', async () => {
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    if (url.includes('api.exa.ai/answer')) {
      return Response.json({
        answer: 'Node.js 22 LTS is the current LTS release.',
        citations: [{ title: 'Node.js Releases', url: 'https://nodejs.org/en/about/previous-releases' }],
      });
    }
    if (url.includes('api.openai.com/v1/responses')) {
      return Response.json({
        output: [{ content: [{ type: 'output_text', text: 'Node.js 22 is the current LTS release.' }] }],
        usage: { input_tokens: 120, output_tokens: 20 },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const res = await runZeroVmLookup({
    description: 'What is the latest Node.js LTS version?',
    exaApiKey: 'exa-test',
    openAiApiKey: 'sk-test',
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.answer, 'Node.js 22 is the current LTS release.');
    assert.equal(res.model, FAST_LOOKUP_SIMPLE_MODEL);
    assert.equal(res.sources.length, 1);
    assert.equal(res.sources[0]?.url, 'https://nodejs.org/en/about/previous-releases');
  }
  assert.equal(calls.length, 2);
});

test('runZeroVmLookup falls back cleanly when model requests a browser or Exa is unconfigured', async () => {
  const noKey = await runZeroVmLookup({
    description: 'What is the latest Node.js LTS version?',
  });
  assert.equal(noKey.ok, false);
  if (!noKey.ok) assert.equal(noKey.fallbackReason, 'exa_not_configured');

  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('api.exa.ai/answer')) {
      return Response.json({
        answer: 'Need live store page.',
        citations: [{ title: 'Store', url: 'https://example.com' }],
      });
    }
    if (url.includes('api.openai.com/v1/responses')) {
      return Response.json({
        output: [{ content: [{ type: 'output_text', text: '[NEEDS_BROWSER]' }] }],
        usage: { input_tokens: 100, output_tokens: 5 },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const escalated = await runZeroVmLookup({
    description: 'What is the latest price range for X?',
    exaApiKey: 'exa-test',
    openAiApiKey: 'sk-test',
    fetchImpl: fakeFetch,
  });
  assert.equal(escalated.ok, false);
  if (!escalated.ok) assert.equal(escalated.fallbackReason, 'model_requested_browser');
});
