import assert from 'node:assert/strict';
import test from 'node:test';
import { selectPreferredMicDeviceId } from '../src/audio/mic.js';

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
