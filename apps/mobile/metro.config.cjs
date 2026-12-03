const { getDefaultConfig } = require('expo/metro-config');
// Expo's default root/watchFolders are confined to this standalone app.
const config = getDefaultConfig(__dirname);
// Native Android builds leave build/ and .cxx/ folders (thousands of files, some with very long paths)
// inside node_modules and modules/. Metro never needs them, and on Windows watching them made Metro fail
// with "Failed to start watch mode".
const nativeOutput = /[\\/]android[\\/](?:build|\.cxx|\.gradle|app[\\/]build)[\\/].*/;
const existing = config.resolver.blockList;
config.resolver.blockList = existing
  ? [...(Array.isArray(existing) ? existing : [existing]), nativeOutput]
  : nativeOutput;
module.exports = config;
