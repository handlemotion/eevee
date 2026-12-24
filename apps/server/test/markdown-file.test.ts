import assert from 'node:assert/strict';
import test from 'node:test';
import { artifactText, isMarkdownFile, markdownPreview } from '@eevee/shared';
import { renderChatMarkdown } from '../src/client/lib/chat-markdown.js';

test('a markdown card takes its title from the opening heading and does not repeat it', () => {
  assert.deepEqual(markdownPreview('---\na: b\n---\n# **Trip** plan\n\nHello', 'trip.md'), { title: 'Trip plan', body: 'Hello' });
  assert.deepEqual(markdownPreview('Hello', 'Trip plan.md'), { title: 'Trip plan', body: 'Hello' });
  assert.deepEqual(markdownPreview('', 'Trip plan.md'), { title: 'Trip plan', body: '' });
});

test('a list right under a line of text still renders as a list', () => {
  const html = renderChatMarkdown(markdownPreview('**Hotel:** Main St\n- Room 214\n- Late checkout', 'a.md').body);
  assert.equal(html, '<p><strong>Hotel:</strong> Main St</p><ul><li>Room 214</li><li>Late checkout</li></ul>');
});

test('a code block cut by the preview is closed, and its lines are left alone', () => {
  const { body } = markdownPreview(`\`\`\`sh\n${'- x\n# y\n'.repeat(30)}\`\`\``, 'a.md');
  assert.ok(body.startsWith('```sh\n- x\n# y\n- x'));
  assert.ok(body.endsWith('\n```'));
});

test('markdown stored as an uploaded file is decoded as UTF-8', () => {
  const url = `data:text/markdown;base64,${Buffer.from('Gran Vía').toString('base64')}`;
  assert.equal(artifactText(url), 'Gran Vía');
  assert.equal(artifactText('# plain'), '# plain');
  assert.ok(isMarkdownFile({ mimeType: 'application/octet-stream', title: 'notes.md' }));
  assert.ok(!isMarkdownFile({ mimeType: 'application/pdf', title: 'notes.pdf' }));
});
