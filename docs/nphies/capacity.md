# NPHIES worker capacity (spec 020, task T147)

**Every number in this file is a PLANNING VALUE, NOT AN NPHIES LIMIT.** NPHIES has not published its limits to us (OQ-NET-05,
RD-07): poll frequency, `count`, timeouts and resend bounds wait for a written answer (task T148, still blocked). Until then
the values below are the defaults we configure and the capacity of OUR code path. Nothing here was measured against NPHIES.

## What was measured

A local load test (`src/modules/nphies/messaging/nphies-load.real-data.spec.ts`) drives the services the worker processors call
(`NphiesTransmitService.transmit`, `PollService.run`) with a bounded number of concurrent workers, against the in-process
simulator, a disposable PostgreSQL 17 and synthetic data. No AWS, no network, no real credential. The whole burst is queued at
time zero; "lag" is the time until a message is delivered. The test asserts that every message is delivered exactly once, that
nothing is resent or regenerated, and that one poll run is recorded per profile.

Re-run it (disposable database, scratch copy without `.env`; `LOAD_*` set the size):

```
LOAD_TENANTS=20 LOAD_MESSAGES=25 LOAD_WORKERS=4 jest --runInBand --testPathPatterns nphies-load.real-data
```

| Run | Clinics | Messages per clinic | Workers | Messages | Seconds | Messages / second | Queue lag p50 / p95 / max (ms) | Poll runs | Poll runs / second |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 20 | 25 | 4 | 500 | 4.51 | 110.8 | 2318 / 4328 / 4513 | 20 | 76.3 |
| 2 | 40 | 25 | 8 | 1000 | 6.94 | 144.1 | 3509 / 6620 / 6940 | 40 | 108.1 |

(A first, discarded run measured lag from message creation, which included the test's own setup time; the figures above start
the clock when the burst is released.)

What the numbers say, and what they do not:

- Our own path (ledger row, transmit claim, evidence write, outcome mirror) is not the bottleneck at these sizes: a burst of
  1000 messages is delivered in seconds on a laptop-class machine with one database. The simulator answers instantly, so the
  real throughput will be set by NPHIES round trips and its limits, which are unknown.
- They are not a capacity statement for production: one database connection pool, no Redis, no BullMQ, no network latency, no
  TLS, no certificate handling.

## Planning values (configuration defaults, not NPHIES limits)

| Setting | Planning value | Where |
|---|---|---|
| Poll fan-out interval | every 15 minutes (`NPHIES_POLL_INTERVAL_MINUTES`, 1 to 59) | `schedule-registrar.service.ts` |
| Scheduled poll `count` | 10 per run (NPHIES: at most 100, default 1, V2.7 §6.3.4.1) | `poll.service.ts` `DEFAULT_POLL_COUNT` |
| Manual "check now" | at most 5 runs per clinic in 10 minutes, then 429 | `poll.service.ts` `MANUAL_POLL_LIMIT`, `MANUAL_POLL_WINDOW_MINUTES` |
| Poll lock per profile | 120 seconds (a held lock records a skipped run) | `nphies-poll.processor.ts` |
| Poll worker concurrency | 2 | `nphies-poll.processor.ts` |
| Outbound worker concurrency | `min(WORKER_CONCURRENCY, 4)` | `nphies-outbound.processor.ts` |
| HTTP timeout | 30 seconds (`NPHIES_HTTP_TIMEOUT_MS`) | `nphies.module.ts` |
| Exact resends before the next step | 3 (`NPHIES_RESEND_MAX`), backoff 30 s doubling to 15 min | `resend-policy.ts` |
| Attachment size (communication) | 2 MiB each, at most 5 | `communication.service.ts` |

## What NPHIES states, and what it does not (T148, still blocked on OQ-NET-05)

V2.7 prints exactly two poll limits. Table 26 (§6.3.4.1) allows a `count` of 1 to 100 and uses 1 when it is absent. §6.3.6 says providers check queued messages daily and may check manually. `NPHIES_POLL_COUNT` is validated to that range. No timeout, rate limit, recommended frequency or resend bound is printed, so every other value in the table above remains a planning value. The attachment rules V2.7 prints (PDF and JPEG only, title up to 250 characters, a creation date) are built; no size limit is printed, so the 2 MiB and 5 per message stay planning values (T154, MISS-01).

## What is still open (T148, blocked on OQ-NET-05)

The poll interval, `count`, timeouts and resend bounds must be aligned with the limits NPHIES states in writing, and the load
test re-run at the aligned values with the answer cited here. Until then every value above stays a planning value.
