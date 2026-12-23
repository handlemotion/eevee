import AVFoundation
import ExpoModulesCore
import WebRTC

/// WebRTC sends call audio to the earpiece by default. Eevee is a speakerphone conversation, so
/// calls use the loudspeaker unless headphones or a car are connected.
public class EeveeAudioModule: Module {
  public func definition() -> ModuleDefinition {
    Name("EeveeAudio")

    // Call before opening the microphone: WebRTC reads this configuration when its audio unit starts.
    AsyncFunction("prepareForCall") {
      let config = RTCAudioSessionConfiguration.webRTC()
      config.category = AVAudioSession.Category.playAndRecord.rawValue
      config.mode = AVAudioSession.Mode.voiceChat.rawValue
      config.categoryOptions = [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP]
      RTCAudioSessionConfiguration.setWebRTC(config)

      let session = RTCAudioSession.sharedInstance()
      session.lockForConfiguration()
      defer { session.unlockForConfiguration() }
      try session.setConfiguration(config)
    }

    // Lets music or a podcast the call interrupted resume.
    AsyncFunction("endCall") {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }
}
