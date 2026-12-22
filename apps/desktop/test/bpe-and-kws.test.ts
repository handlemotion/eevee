import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectPreferredMicDeviceId } from '../src/audio/mic.js';
import { WakeAudioNormalizer, WakeSpeechGate, shouldReopenWakeMic } from '../src/audio/wakeword.js';
import { formatKeywordLine, loadSentencePieceModel } from '../src/wakeword/bpe.js';
import { HeyGranolaWakeWordEngine, buildKeywordLines, sensitivityToKwsTuning } from '../src/wakeword/kws-engine.js';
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
  assert.deepEqual(balanced, { keywordsScore: 2.31, keywordsThreshold: 0.14 });
});

test('buildKeywordLines emits bilingual English + Spanish Eevee variants and falls back for custom phrases', (t) => {
  if (!isValidKwsModelDir(kwsDir)) {
    t.skip('KWS model not downloaded in this environment');
    return;
  }

  const paths = toModelPaths(kwsDir);
  const eeveeLines = buildKeywordLines('Hey Eevee', paths);
  assert.ok(eeveeLines.includes('▁HE Y ▁E E VE E @Hey_Eevee'));
  assert.ok(eeveeLines.includes('▁HE Y ▁ V @Hey_Eevee'));
  assert.ok(eeveeLines.includes('▁O Y E ▁E E VE E @Oye_Eevee'));
  assert.ok(eeveeLines.includes('▁O Y E ▁BE @Oye_Eevee'));
  assert.ok(eeveeLines.includes('▁O Y E B I @Oye_Eevee'));
  assert.ok(eeveeLines.some((line) => line.endsWith('@Hey_Eevee')));
  assert.ok(eeveeLines.some((line) => line.endsWith('@Oye_Eevee')));

  const spanishPhraseLines = buildKeywordLines('Oye Eevee', paths);
  assert.deepEqual(spanishPhraseLines, eeveeLines);

  const customLines = buildKeywordLines('Hello World', paths);
  assert.deepEqual(customLines, ['▁HE LL O ▁WORLD @Hello_World']);
});

test('WakeAudioNormalizer boosts quiet speech without amplifying silence and clamps peaks', () => {
  const normalizer = new WakeAudioNormalizer({ targetRms: 0.1, noiseFloorRms: 0.005, maxGain: 6.0 });

  const silence = new Float32Array(1280).fill(0.0005);
  const silOut = normalizer.process(silence);
  assert.ok(silOut[0]! < 0.001, 'silence below noise floor should not be amplified');

  const quiet = new Float32Array(1280);
  for (let i = 0; i < quiet.length; i++) quiet[i] = Math.sin(i * 0.2) * 0.02;
  let lastRms = 0;
  for (let k = 0; k < 10; k++) {
    const out = normalizer.process(quiet);
    let sq = 0;
    for (const s of out) sq += s * s;
    lastRms = Math.sqrt(sq / out.length);
  }
  assert.ok(lastRms > 0.06, `expected quiet speech RMS to be boosted above 0.06, got ${lastRms}`);

  const loud = new Float32Array(1280).fill(0.95);
  const loudOut = normalizer.process(loud);
  assert.ok(loudOut.every((s) => s >= -1 && s <= 1));
});

test('WakeSpeechGate stays silent on room noise, flushes pre-roll on onset, and resets after hangover', () => {
  const gate = new WakeSpeechGate({
    sampleRate: 16_000,
    minSpeechRms: 0.003,
    snrThreshold: 2.0,
    preRollMs: 480,
    hangoverMs: 640,
  });

  // 160 ms chunks (2560 samples @ 16 kHz)
  const quiet = (val: number) => new Float32Array(2560).fill(val);
  const speech = new Float32Array(2560);
  for (let i = 0; i < speech.length; i++) speech[i] = Math.sin(i * 0.15) * 0.08;

  // 6 quiet frames -> 0 frames forwarded, gate stays closed.
  for (let i = 0; i < 6; i++) {
    const res = gate.process(quiet(0.0004 + i * 0.00001));
    assert.equal(res.frames.length, 0);
    assert.equal(res.resetNeeded, false);
    assert.equal(gate.isActive, false);
  }

  // Speech onset -> flushes 3 pre-roll frames (480 ms) + current speech frame = 4 frames!
  const onset = gate.process(speech);
  assert.equal(gate.isActive, true);
  assert.equal(onset.frames.length, 4);
  assert.equal(onset.resetNeeded, false);

  // 3 quiet hangover frames (480 ms < 640 ms) -> stays open, forwards frames without reset.
  for (let i = 0; i < 3; i++) {
    const res = gate.process(quiet(0.0004));
    assert.equal(res.frames.length, 1);
    assert.equal(res.resetNeeded, false);
    assert.equal(gate.isActive, true);
  }

  // 4th quiet frame hits 640 ms hangover -> forwards tail frame and signals reset.
  const close = gate.process(quiet(0.0004));
  assert.equal(close.frames.length, 1);
  assert.equal(close.resetNeeded, true);
  assert.equal(gate.isActive, false);

  // Subsequent quiet frame is gated again (0 frames forwarded).
  const afterClose = gate.process(quiet(0.0004));
  assert.equal(afterClose.frames.length, 0);
  assert.equal(afterClose.resetNeeded, false);
});

test('shouldReopenWakeMic detects ended tracks, default input device switches, and silent CoreAudio stalls', () => {
  // Healthy active stream on same default device -> no reopen
  assert.equal(
    shouldReopenWakeMic({
      isAlive: true,
      lastPcmAt: 9_800,
      startedAt: 1_000,
      now: 10_000,
      openedLabel: 'Default - AirPods (Bluetooth)',
      defaultDeviceLabel: 'Default - AirPods (Bluetooth)',
      openedGroupId: 'grp-airpods',
      defaultDeviceGroupId: 'grp-airpods',
    }),
    null,
  );

  // Track ended -> reopen
  assert.equal(
    shouldReopenWakeMic({
      isAlive: false,
      lastPcmAt: 9_800,
      startedAt: 1_000,
      now: 10_000,
    }),
    'ended',
  );

  // AirPods taken out of ear -> macOS switches default input to MacBook Pro Microphone
  assert.equal(
    shouldReopenWakeMic({
      isAlive: true,
      lastPcmAt: 9_900,
      startedAt: 1_000,
      now: 10_000,
      openedLabel: 'Default - AirPods (Bluetooth)',
      defaultDeviceLabel: 'Default - MacBook Pro Microphone (Built-in)',
      openedGroupId: 'grp-airpods',
      defaultDeviceGroupId: 'grp-builtin',
    }),
    'device_changed',
  );

  // CoreAudio stops delivering frames without firing ended -> stall detected after 5s
  assert.equal(
    shouldReopenWakeMic({
      isAlive: true,
      lastPcmAt: 4_000,
      startedAt: 1_000,
      now: 10_000,
      openedLabel: 'Default - AirPods (Bluetooth)',
      defaultDeviceLabel: 'Default - AirPods (Bluetooth)',
    }),
    'stalled',
  );
});

test('selectPreferredMicDeviceId pins to physical non-BT/non-Continuity mics and avoids AirPods and iPhone', () => {
  const withAirPodsDefault = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - AirPods (Bluetooth)' },
    { kind: 'audioinput', deviceId: 'iphone-id', label: 'iPhone de Rodrigo Microphone' },
    { kind: 'audioinput', deviceId: 'mbp-mic-id', label: 'MacBook Pro Microphone (Built-in)' },
    { kind: 'audioinput', deviceId: 'airpods-id', label: 'AirPods (Bluetooth)' },
    { kind: 'audioinput', deviceId: 'teams-id', label: 'Microsoft Teams Audio Device (Virtual)' },
  ];
  assert.equal(selectPreferredMicDeviceId(withAirPodsDefault), 'mbp-mic-id');

  // When OS default is an iPhone Continuity Microphone, also prefer the built-in Mac mic.
  const withContinuityDefault = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - iPhone de Rodrigo Microphone' },
    { kind: 'audioinput', deviceId: 'iphone-id', label: 'iPhone de Rodrigo Microphone' },
    { kind: 'audioinput', deviceId: 'mbp-mic-id', label: 'MacBook Pro Microphone (Built-in)' },
  ];
  assert.equal(selectPreferredMicDeviceId(withContinuityDefault), 'mbp-mic-id');

  // When OS default is a clean USB mic, pin to its exact physical deviceId (never virtual 'default')
  // so AirPods connecting later cannot hijack the open stream.
  const withUsbDefault = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - Shure MV7 (USB)', groupId: 'grp-shure' },
    { kind: 'audioinput', deviceId: 'shure-id', label: 'Shure MV7 (USB)', groupId: 'grp-shure' },
    { kind: 'audioinput', deviceId: 'mbp-mic-id', label: 'MacBook Pro Microphone (Built-in)', groupId: 'grp-mbp' },
  ];
  assert.equal(selectPreferredMicDeviceId(withUsbDefault), 'shure-id');

  // When OS default is AirPods and there is no built-in Mac mic (e.g. Mac Studio), fall back to USB mic.
  const macStudioWithUsb = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default - AirPods Pro (Bluetooth)' },
    { kind: 'audioinput', deviceId: 'airpods-id', label: 'AirPods Pro (Bluetooth)' },
    { kind: 'audioinput', deviceId: 'shure-id', label: 'Shure MV7 (USB)' },
  ];
  assert.equal(selectPreferredMicDeviceId(macStudioWithUsb), 'shure-id');
});

test('SentencePiece Viterbi tokenizer matches GigaSpeech BPE tokens and formats Hey Eevee', (t) => {
  if (!existsSync(join(kwsDir, 'bpe.model'))) {
    t.skip('KWS model not downloaded in this environment');
    return;
  }

  const scores = loadSentencePieceModel(join(kwsDir, 'bpe.model'));
  assert.ok(scores.size >= 400, 'should parse all GigaSpeech BPE pieces');

  assert.equal(formatKeywordLine('Hey Eevee', scores, 'Hey Eevee'), '▁HE Y ▁E E VE E @Hey_Eevee');
  assert.equal(formatKeywordLine('Oye Eevee', scores, 'Oye Eevee'), '▁O Y E ▁E E VE E @Oye_Eevee');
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
      phrase: 'Hey Eevee',
      sensitivity: 0.55,
      onDetected: (keyword) => hits.push(keyword),
    });

    engine.init();
    assert.equal(engine.isReady, true);
    assert.equal(engine.activePhrase, 'Hey Eevee');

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
