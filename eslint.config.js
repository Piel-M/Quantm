const globals = require('globals');

module.exports = [
  { ignores: ['dist/**', 'node_modules/**', 'src/vendor/**', '.claude/**', 'promo/**'] },
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest' },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      'no-unreachable': 'warn',
      'no-constant-condition': ['warn', { checkLoops: false }],
      'no-dupe-args': 'error',
      'no-dupe-keys': 'error',
      'valid-typeof': 'error'
    }
  },
  {
    files: ['src/**/*.js'],
    ignores: ['src/js/essentia-worker.js', 'src/js/dsp-worker.js'],
    languageOptions: { sourceType: 'module', globals: { ...globals.browser, Hls: 'readonly' } }
  },
  {
    files: ['src/js/essentia-worker.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.worker, EssentiaWASM: 'readonly', Essentia: 'readonly' } }
  },
  {
    files: ['src/js/dsp-worker.js'],
    languageOptions: { sourceType: 'module', globals: globals.worker }
  },
  {
    files: ['main.js', 'preload.js', 'human-check.js', 'tag-page.js', 'updater.js', 'offline.js', 'crashlog.js', 'auth-store.js', 'import-sources.js', 'window-snap.js', 'discord.js', 'dj-essentia.js', 'version-compare.js', 'eslint.config.js', '.github/scripts/**/*.js', 'scripts/**/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node }
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { sourceType: 'module', globals: globals.node }
  },
  {
    files: ['check-preload.js'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node, ...globals.browser } }
  },
  {
    files: ['test/**/*.js', 'test/**/*.mjs'],
    languageOptions: { sourceType: 'module', globals: { ...globals.node, ...globals.browser } }
  }
];
