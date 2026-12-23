const { withPodfile } = require('expo/config-plugins');

const ANCHOR = '  post_install do |installer|\n';

// Xcode keeps compiled C++ and Swift between builds, so a clean build or a `pod install` reuses
// it. CI starts with an empty cache, where filling it would only cost time.
const CACHE = `    unless ENV['CI']
      app_projects = installer.aggregate_targets.map(&:user_project).uniq
      [installer.pods_project, *app_projects].each do |project|
        project.build_configurations.each { |c| c.build_settings['COMPILATION_CACHE_ENABLE_CACHING'] = 'YES' }
        project.save
      end
    end
`;

module.exports = (config) =>
  withPodfile(config, (podfile) => {
    const { contents } = podfile.modResults;
    if (contents.includes('COMPILATION_CACHE_ENABLE_CACHING')) return podfile;
    if (!contents.includes(ANCHOR)) throw new Error('with-compile-cache: no post_install block in the Podfile');
    podfile.modResults.contents = contents.replace(ANCHOR, ANCHOR + CACHE);
    return podfile;
  });
