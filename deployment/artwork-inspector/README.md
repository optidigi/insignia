# Artwork inspector

The inspector opens every uploaded file in a sandbox, before anyone else may use it, and deletes expired files from the bucket. It is the one part of Insignia that runs outside Docker: a user service of `serveradmin`.

**Why.** Each hostile file is decoded in its own cgroup (`systemd-run --user`) and namespace (`/usr/bin/bwrap`): no network, no other files, no other processes. A container could only do that with the host's D-Bus or Docker socket, or with extra rights. Nothing here changes a global host policy or another app. The owner approved this one exception.

[Optidigi/infra](https://github.com/Optidigi/infra/blob/main/bin/insignia-inspector) owns the live installation. `bin/insignia-inspector` pulls the package from the private registry, checks its archive and manifest, and manages the user unit `insignia-<env>-inspector.service`.

| | Path |
| --- | --- |
| Releases | `/srv/data/insignia/<env>/artwork-inspector/releases/` |
| Settings | `/srv/secrets/insignia/<env>/files/inspection.env`, from infra's `secrets/insignia/<env>.files/inspection.env.sops` |

Staging follows `:main` and production `:stable`, as the other images. The running version is in [delivery state](../../docs/delivery/state.md#deployed-identities). The paths in `artwork-inspection.service.in` are placeholders of the package; the installer rewrites them.

## Rules

- **Access.** It has its own database login and storage credential, both for inspection only. No Shopify, signing or queue credential may reach it: the unit clears those variables, and the ones that could load other code or a proxy. The storage profile is a regular 0600 file outside the package.
- **Limits of the service:** 768 MiB without swap, one CPU, 64 tasks.
- **Limits of each file:** 1,024 MiB without swap, 16 tasks, 15 seconds of CPU time and 20 seconds in total ([why](../../docs/architecture/implementation-plan.md#122-verification-policy)). These jobs run beside the service, not inside its limits. At most two run at once, so count on about 2 GiB more per environment. There is no way to run a job without the sandbox.
- **Fonts.** SVG text uses only the fonts in the package ([sources](../../apps/worker/fonts/SOURCES)), never the host's.
- **Stopping** has no time limit: it waits for the work that is running. Before you replace a version, check that the old process and its socket are gone.
- **A crash** restarts it after 10 seconds, at most 10 times in 10 minutes. The unit first removes the old readiness socket. A normal stop doesn't restart.

## Merchant preview cleanup flag

`INSIGNIA_M8_MERCHANT_PREVIEW_CLEANUP_ENABLED=1` in `inspection.env` makes the inspector also delete the files of merchant product photos that are retired, unused or abandoned, 20 at a time ([artwork-main.ts](../../apps/worker/src/artwork-main.ts)). The web app has its own switch for these photos, `INSIGNIA_M8_MERCHANT_PREVIEWS_ENABLED`.

**The flag must match the database role**: `1` with the grants of [merchant-preview-runtime-grants.sql](../m8-journey/merchant-preview-runtime-grants.sql), as in production, and absent without them. Otherwise the inspector logs `Artwork host initialization unavailable` and stops at every start, and new artwork uploads get a 503 until the flag is right.

## Package and check

```sh
node scripts/ci/package-artwork-inspector.mts EXISTING_PORTABLE_WORKER NEW_DESTINATION
bin/node start.mts --manifest-sha256 EXPECTED --verify-only
```

The first makes the package from the built worker; CI does this and publishes a tar, which keeps file modes and links. The second, run inside a package, checks every file without reading settings or touching the database, storage or artwork. Take the expected checksum from the CI receipt, never from a setting on the host. The unit contains it too.

CI proves that the package can move, refuses changed files and secrets, and loads its real decoders. It doesn't prove the sandbox on the host. After a changed package, unit or host library, check the unit, the readiness socket from the web container, and a real artwork upload. Go back with infra's rollback.
