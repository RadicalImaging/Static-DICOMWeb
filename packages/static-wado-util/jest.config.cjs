const baseConfig = require('../../.config/jest/jest.config.cjs');

module.exports = {
  ...baseConfig,
  // The render tests load @dcmjs-org/commands from the root store: transform it with inline
  // options (as static-wado-lambda), and skip the multi-MB WASM glue of the codecs.
  transformIgnorePatterns: ['/node_modules/@cornerstonejs/(codec-[^/]+|dicom-codec)/'],
  transform: {
    '^.+\\.(js|mjs|ts)$': [
      'babel-jest',
      {
        presets: [
          ['@babel/preset-env', { targets: { node: 'current' } }],
          // createImage of @radicalimaging/cs3d is TypeScript
          '@babel/preset-typescript',
        ],
        plugins: ['babel-plugin-transform-import-meta'],
      },
    ],
  },
};
