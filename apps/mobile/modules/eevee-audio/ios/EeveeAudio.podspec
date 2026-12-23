Pod::Spec.new do |s|
  s.name           = 'EeveeAudio'
  s.version        = '1.0.0'
  s.summary        = 'Routes WebRTC voice calls to the speaker'
  s.author         = 'Eevee'
  s.homepage       = 'https://eevee.work'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'JitsiWebRTC'
  s.source_files = '**/*.{h,m,mm,swift}'
end
