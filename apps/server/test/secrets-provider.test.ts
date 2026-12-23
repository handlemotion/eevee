import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wrongProviderKeyMessage } from '../src/secrets.js';

test('wrongProviderKeyMessage names a key pasted into another provider', () => {
  const check = wrongProviderKeyMessage;
  assert.equal(check('OPENAI_API_KEY', 'sk-ant-oat01-abc'), "That's a Claude token, not an OpenAI API key.");
  assert.equal(check('OPENAI_API_KEY', 'sk-ant-api03-abc'), "That's an Anthropic API key, not an OpenAI API key.");
  assert.equal(check('OPENAI_API_KEY', 'AIzaSyAbc'), "That's a Gemini API key, not an OpenAI API key.");
  assert.equal(check('GEMINI_API_KEY', 'sk-proj-abc'), "That's an OpenAI API key, not a Gemini API key.");
});

test('wrongProviderKeyMessage accepts matching, unknown and unrelated secrets', () => {
  assert.equal(wrongProviderKeyMessage('OPENAI_API_KEY', 'sk-proj-abc'), undefined);
  assert.equal(wrongProviderKeyMessage('GEMINI_API_KEY', 'AIzaSyAbc'), undefined);
  assert.equal(wrongProviderKeyMessage('GEMINI_API_KEY', 'AQ.some-new-format'), undefined);
  assert.equal(wrongProviderKeyMessage('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-abc'), undefined);
});
