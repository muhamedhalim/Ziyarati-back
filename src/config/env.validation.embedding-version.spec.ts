import { validate } from './env.validation';

/**
 * CQ-06: the Redis cache KEY version and the knowledge-content HASH version are
 * two variables with two validated defaults. Before, one variable fed both, and
 * its validated `v1` default silently beat the embedding provider's `v2`
 * fallback (ConfigModule returns the VALIDATED config).
 */
const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(64),
  JWT_REFRESH_SECRET: 'b'.repeat(64),
};

describe('env.validation — embedding versions (CQ-06)', () => {
  it('defaults: cache key v2, content hash v1, independent of each other', () => {
    const v = validate({ ...base });
    expect(v.AI_EMBEDDING_CACHE_VERSION).toBe('v2');
    expect(v.AI_EMBEDDING_VERSION).toBe('v1');
  });

  it('bumping the content-hash version does not move the cache key', () => {
    const v = validate({ ...base, AI_EMBEDDING_VERSION: 'v7' });
    expect(v.AI_EMBEDDING_VERSION).toBe('v7');
    expect(v.AI_EMBEDDING_CACHE_VERSION).toBe('v2');
  });

  it('bumping the cache version does not force re-embedding of knowledge', () => {
    const v = validate({ ...base, AI_EMBEDDING_CACHE_VERSION: 'v3' });
    expect(v.AI_EMBEDDING_CACHE_VERSION).toBe('v3');
    expect(v.AI_EMBEDDING_VERSION).toBe('v1');
  });

  it('an operator who followed .env.example (AI_EMBEDDING_VERSION=v2) keeps cache key v2', () => {
    const v = validate({ ...base, AI_EMBEDDING_VERSION: 'v2' });
    expect(v.AI_EMBEDDING_CACHE_VERSION).toBe('v2');
    expect(v.AI_EMBEDDING_VERSION).toBe('v2');
  });
});
