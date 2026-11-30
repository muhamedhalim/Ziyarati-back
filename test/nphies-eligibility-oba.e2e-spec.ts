import { randomBytes } from 'node:crypto';

// Select the OBA process BEFORE AppModule is imported (configuration is validated at import). The URL is the reserved
// `.invalid` TLD: nothing can resolve it and no connection is opened.
process.env.NPHIES_ENVIRONMENT = 'oba';
process.env.NPHIES_OBA_BASE_URL = 'https://oba.nphies-closeout.invalid';
process.env.NPHIES_EVIDENCE_LOCAL_KEK = randomBytes(32).toString('base64'); // throwaway: a non-simulated process refuses to boot without an evidence key

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { describeNonSimulated } = require('./utils/nphies-non-simulated-suite');

jest.setTimeout(120_000);
describeNonSimulated('oba');
