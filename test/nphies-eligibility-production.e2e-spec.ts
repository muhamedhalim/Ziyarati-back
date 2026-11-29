// Select the PRODUCTION process BEFORE AppModule is imported (configuration is validated at import). NODE_ENV stays
// `test`; the URL is the reserved `.invalid` TLD: nothing can resolve it and no connection is opened.
process.env.NPHIES_ENVIRONMENT = 'production';
process.env.NPHIES_PRODUCTION_BASE_URL =
  'https://production.nphies-closeout.invalid';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { describeNonSimulated } = require('./utils/nphies-non-simulated-suite');

jest.setTimeout(120_000);
describeNonSimulated('production');
