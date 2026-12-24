# Code Review Guidelines

Copy this file to `REVIEW.md` (or `.zai-review.md`) at the root of your repository
and adjust the rules to match your stack and invariants.

## Scope & Signal

- Review **only the changes in the diff** and their direct effects; do not critique unrelated pre-existing code.
- Skip style, formatting, naming preferences, and nitpicks already handled by linters/formatters.
- Report at most 5–7 high-signal findings. For every finding, state the concrete failure scenario ("if X happens, Y breaks").

## Correctness & Async (Node.js)

- Flag unhandled promise rejections, missing `await`, and fire-and-forget async calls without error handling.
- Flag unbounded `Promise.all` over dynamic/large collections (missing batching or concurrency limit).
- Flag missing timeouts on outbound HTTP/RPC requests and potential event-loop blocking (heavy sync CPU/JSON/regex work on hot paths).
- Ensure acquired resources (DB clients, file handles, locks, timers) are released in `finally`.

## PostgreSQL

- **Zero-downtime migrations:** flag `CREATE INDEX` without `CONCURRENTLY`, `ALTER COLUMN TYPE`, `ADD CONSTRAINT` without `NOT VALID`, or anything that takes an `ACCESS EXCLUSIVE` lock on existing tables.
- **Queries & N+1:** flag DB queries executed inside loops (`for`, `map`, `reduce`).
- **Transactions:** flag outbound HTTP or Redis calls performed inside an open DB transaction (holds connections and row locks).
- **Concurrency:** flag check-then-act patterns on shared state lacking `SELECT ... FOR UPDATE` or a unique constraint.
- **SQL safety:** flag string interpolation in raw SQL instead of parameterized queries (`$1, $2`).

## Redis

- Flag writes that omit a TTL on non-permanent keys (risk of unbounded memory growth).
- Flag `KEYS *` or full reads (`SMEMBERS`, `HGETALL`, `LRANGE 0 -1`) on potentially unbounded structures instead of `SCAN`/bounded queries.
- Flag non-atomic read-modify-write sequences (`GET` → compute → `SET`) where `INCR`, `SET NX EX`, or a Lua script is needed.
- Verify cache invalidation on write paths and graceful degradation/timeouts when Redis is used as a non-critical cache.

## Security

- Flag missing authentication/authorization checks on new or modified endpoints (especially object-level ownership checks / IDOR).
- Flag unvalidated external input, leaked secrets/tokens in logs, or sensitive data returned in error responses.
