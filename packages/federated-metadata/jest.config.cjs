const baseConfig = require('../../.config/jest/jest.config.cjs');

module.exports = {
  ...baseConfig,
  moduleFileExtensions: ['js', 'mjs'],
  transformIgnorePatterns: ['/node_modules/(?!(\\.bun/)?(@cornerstonejs|@dcmjs-org))'],
  testEnvironment: 'node',
  transform: {
    '^.+\\.(js|mjs)$': [
      'babel-jest',
      {
        presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
        plugins: ['babel-plugin-transform-import-meta', '@babel/plugin-transform-modules-commonjs'],
      },
    ],
  },
};
