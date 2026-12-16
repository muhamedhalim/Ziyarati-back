/**
 * Moved to `common/time/timezone.util.ts`: the platform time kernel is shared
 * by about 30 modules and by `common/` itself, so it cannot live inside a
 * feature module. This re-export keeps the old import path working.
 *
 * @deprecated Import from `common/time/timezone.util` in new code.
 */
export * from '../../common/time/timezone.util';
