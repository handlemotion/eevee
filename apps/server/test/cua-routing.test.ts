import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EEVEE_TEXT_SYSTEM_INSTRUCTION,
  EEVEE_VOICE_SYSTEM_INSTRUCTION,
} from '@eevee/shared';
import { EEVEE_MCP_JS } from '../src/imessage/bridge-script.js';
import { DELEGATE_TASK_TOOL } from '../src/live/interactions.js';
import { withSandboxComputerMcp } from '../src/mcp/store.js';

test('DELEGATE_TASK_TOOL exposes target enum for computer vs cloud routing', () => {
  const params = DELEGATE_TASK_TOOL.parameters as {
    properties?: Record<string, { type?: string; enum?: string[] }>;
    required?: string[];
  };
  assert.deepEqual(params.required, ['task']);
  assert.deepEqual(params.properties?.target?.enum, ['auto', 'computer', 'cloud']);
  assert.match(params.properties?.target?.type ?? '', /string/);
});

test('iMessage MCP bridge exposes target parameter on delegate_task', () => {
  assert.match(EEVEE_MCP_JS, /Cua Driver/);
  assert.match(EEVEE_MCP_JS, /'auto', 'computer', 'cloud'/);
});

test('shared voice and text instructions guide computer-use delegation', () => {
  assert.match(EEVEE_VOICE_SYSTEM_INSTRUCTION, /target "computer"/);
  assert.match(EEVEE_TEXT_SYSTEM_INSTRUCTION, /target="computer"/);
  assert.match(EEVEE_TEXT_SYSTEM_INSTRUCTION, /Cua Driver/);
});

test('withSandboxComputerMcp injects cua-driver mcp without overwriting explicit computer entry', () => {
  const empty = withSandboxComputerMcp({ mcpServers: {} });
  assert.deepEqual(empty.mcpServers.computer, { command: 'cua-driver', args: ['mcp'] });

  const merged = withSandboxComputerMcp({
    mcpServers: { github: { url: 'https://api.example.com/mcp' } },
  });
  assert.deepEqual(merged.mcpServers.computer, { command: 'cua-driver', args: ['mcp'] });
  assert.deepEqual(merged.mcpServers.github, { url: 'https://api.example.com/mcp' });

  const custom = withSandboxComputerMcp({
    mcpServers: { computer: { url: 'https://custom.example.com/mcp' } },
  });
  assert.deepEqual(custom.mcpServers.computer, { url: 'https://custom.example.com/mcp' });
});
