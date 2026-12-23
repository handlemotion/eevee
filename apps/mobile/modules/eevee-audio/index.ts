import { requireNativeModule } from 'expo';

interface EeveeAudioModule {
  prepareForCall(): Promise<void>;
  endCall(): Promise<void>;
}

export default requireNativeModule<EeveeAudioModule>('EeveeAudio');
