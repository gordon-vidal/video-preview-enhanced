export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: { configFile: 'config/vitest.config.mts' },
  mutate: ['src/ts/**/*.ts', 'media/{session,playback}/**/*.ts', '!**/*.d.ts'],
  // .claude holds symlinks (tools/link-skills.js) that the sandbox copy cannot recreate on Windows without privileges.
  ignorePatterns: ['.claude', 'out'],
  concurrency: 3,
  timeoutMS: 90000,
  reporters: ['clear-text', 'progress', 'html'],
  htmlReporter: { fileName: 'out/stryker/mutation.html' },
  tempDirName: 'out/stryker/tmp',
};
