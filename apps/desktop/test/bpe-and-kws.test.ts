import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatKeywordLine, loadSentencePieceModel } from '../src/wakeword/bpe.js';
import { HeyGranolaWakeWordEngine, sensitivityToKwsTuning } from '../src/wakeword/kws-engine.js';
import { isValidKwsModelDir, toModelPaths } from '../src/wakeword/model-manager.js';

const here = dirname(fileURLToPath(import.meta.url));
const kwsDir = join(here, '..', 'assets', 'models', 'kws');

test('sensitivityToKwsTuning maps 0.1..0.9 monotonically and clamps out-of-range values', () => {
  const strict = sensitivityToKwsTuning(0.2);
  const balanced = sensitivityToKwsTuning(0.55);
  const sensitive = sensitivityToKwsTuning(0.85);

  assert.ok(strict.keywordsThreshold > balanced.keywordsThreshold);
  assert.ok(balanced.keywordsThreshold > sensitive.keywordsThreshold);
  assert.ok(strict.keywordsScore < balanced.keywordsScore);
  assert.ok(balanced.keywordsScore < sensitive.keywordsScore);

  assert.deepEqual(sensitivityToKwsTuning(-5), sensitivityToKwsTuning(0.1));
  assert.deepEqual(sensitivityToKwsTuning(99), sensitivityToKwsTuning(0.9));
});

test('SentencePiece Viterbi tokenizer matches GigaSpeech BPE tokens and formats Hey Granola', (t) => {
  if (!existsSync(join(kwsDir, 'bpe.model'))) {
    t.skip('KWS model not downloaded in this environment');
    return;
  }

  const scores = loadSentencePieceModel(join(kwsDir, 'bpe.model'));
  assert.ok(scores.size >= 400, 'should parse all GigaSpeech BPE pieces');

  assert.equal(formatKeywordLine('Hey Granola', scores, 'Hey Granola'), '▁HE Y ▁GRA N O LA @Hey_Granola');
  assert.equal(formatKeywordLine('Hello World', scores, 'Hello World'), '▁HE LL O ▁WORLD @Hello_World');
  assert.equal(formatKeywordLine('Hey Siri', scores, 'Hey Siri'), '▁HE Y ▁S I RI @Hey_Siri');
});

test('HeyGranolaWakeWordEngine initializes real sherpa-onnx KWS and produces 0 false triggers on silence', (t) => {
  if (!isValidKwsModelDir(kwsDir)) {
    t.skip('KWS model not downloaded in this environment');
    return;
  }

  const runtimeDir = mkdtempSync(join(tmpdir(), 'granola-kws-test-'));
  const hits: string[] = [];

  try {
    const engine = new HeyGranolaWakeWordEngine({
      modelPaths: toModelPaths(kwsDir),
      runtimeDir,
      phrase: 'Hey Granola',
      sensitivity: 0.55,
      onDetected: (keyword) => hits.push(keyword),
    });

    engine.init();
    assert.equal(engine.isReady, true);
    assert.equal(engine.activePhrase, 'Hey Granola');

    // Feed 2 seconds of 80ms silence chunks (1280 samples @ 16 kHz).
    const silence = new Float32Array(1280);
    for (let i = 0; i < 25; i++) {
      assert.equal(engine.processFrame(silence, 16_000), null);
    }
    assert.equal(hits.length, 0);

    // Pause / resume and reconfigure sensitivity cleanly.
    engine.setPaused(true);
    assert.equal(engine.isPaused, true);
    assert.equal(engine.processFrame(silence, 16_000), null);
    engine.setPaused(false);
    engine.reconfigure({ sensitivity: 0.7 });
    assert.equal(engine.isReady, true);

    engine.dispose();
    assert.equal(engine.isReady, false);
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});
