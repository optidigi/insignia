# Runtime and concurrency reference

What to know before changing server code that locks, signs, publishes or answers buyers.

## The signing fence

Accepting and renewing a quote first read Shopify, then take the shop's signing fence and sign.

- **Inside the fence only stored facts count.** `runSigningFence` refuses Shopify calls, credentials and release reads there. Check there that what was read before is still fresh.
- **Reads inside use the fence's own connection** (`runInsideFence`, `fenceReader`). A second pool connection can deadlock: everybody waiting for the lock may hold them all.
- **Keep the lock exclusive.** With shared locks, a stream of buyers keeps key rotation and revocation waiting forever.
- When one of several parallel reads fails, wait for the others before you report it.
- Don't relax a freshness or expiry check to hide a race.

## Parallel work

- Work that several callers share must look at the stored result again once it has its turn; another caller may just have written it. Share only the record's identity: each caller checks its own permission and reads the record itself.
- Wait for every started read or write before releasing a claim or handling a failure, for example with artwork files.
- A test that owns a database pool must open its gates and drain late reads before closing the pool. Otherwise the shutdown hangs. Fix the test's teardown, not the production timeout.

## Publishing

Read the [publication flow](../../docs/architecture/publication-flow.md). A publish makes many Shopify calls, so its client's scheduling stays separate from ordinary requests. An unclear answer is never proof that nothing was written; only a stored `NOT_DISPATCHED` receipt allows one more try, once.

## Errors for buyers

Throw `BuyerRejectedError` and map it in the one table `REJECTIONS` in `apps/web/src/server/buyer/http.ts` ([§8.3](../../docs/architecture/implementation-plan.md#83-http-contracts)).

- **Anything a buyer can act on, or that passes, must be 4xx.** Shopify's app proxy replaces a 5xx with a bare 500 and drops the code, message and `Retry-After`.
- Temporary is 409 `BUSY` with `Retry-After`; 503 is for the unexpected.
- Decide whether a Shopify failure is temporary from its error type, not in the web layer.

## Other

- Shopify returns GIDs where stored quotes have numeric IDs. Normalize where you read, then compare exactly. Never replace an accepted order's names with today's.
- The artwork scan runs in the separate inspector package, one file at a time, not in the worker container. Test that package when you change its timing.
- The inspector's service being `active` does not mean its socket is ready. Check the socket; a connection refused at startup proves that nothing was sent and is no reason to restart it.
- A new Shopify app version needs a [release profile](../../deployment/release-verifier/README.md#adding-a-release-profile). Keep the running and the rollback profile of each environment.
