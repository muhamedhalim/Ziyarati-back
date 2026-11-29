// Select the OBA process BEFORE AppModule is imported (configuration is validated at import). The URL is the reserved
// `.invalid` TLD: nothing can resolve it and no connection is opened.
process.env.NPHIES_ENVIRONMENT = 'oba';
process.env.NPHIES_OBA_BASE_URL = 'https://oba.nphies-closeout.invalid';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { describeNonSimulated } = require('./utils/nphies-non-simulated-suite');

jest.setTimeout(120_000);
describeNonSimulated('oba');
