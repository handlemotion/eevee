Pod::Spec.new do |s|
  s.name           = 'EeveeBlur'
  s.version        = '1.0.0'
  s.summary        = 'Progressive blur for the top edge of the chat'
  s.author         = 'Eevee'
  s.homepage       = 'https://eevee.work'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,mm,swift}'
end
