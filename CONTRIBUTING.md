# Contributing

Thanks for helping improve `@kirora/web`.

## Questions and support

For help with your integration, email **support@kirora.io**. Issues are for bugs and
feature requests only.

## Security issues

Don't open a public issue. See [SECURITY.md](SECURITY.md).

## Reporting bugs

[Open an issue](../../issues/new/choose) using the bug report form. A minimal code
sample that reproduces the problem is the most useful thing you can include.

## Requesting features

Open an issue using the feature request form. Describe the problem you're trying to
solve, not just the solution. We read every request, but can't promise to build them
all.

## Pull requests

Small fixes (bugs, docs, typos) are welcome as pull requests directly. For new features
or changes to the public API, please open an issue first so we can agree on the approach.
Kirora's SDKs share the same API across platforms, so these changes need to be designed
together.

Before submitting:

- Add or update tests for your change.
- Run `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` and
  `pnpm size`.
- Update the README and the guides in `docs/` if you changed public behaviour.
- Add any change users will notice to `CHANGELOG.md`, under an `Unreleased` heading.

## Development

```sh
pnpm install
pnpm build           # writes dist/
pnpm test            # or pnpm test:watch
pnpm lint
pnpm typecheck
pnpm size            # bundle sizes against their budgets in .size-limit.js
pnpm check:package   # publint and Are the Types Wrong against the packed tarball
pnpm check:consumers # installs the packed tarball with npm, Yarn and pnpm, and uses it
```

`pnpm build` writes `dist/index.js` (ES module) with its code-split `dist/chunks/`,
`dist/kirora.min.js` (script tag build), `dist/kirora-in-app.min.js` (the in-app code the
script tag build loads), `dist/kirora-sw.js` and the type declarations, with source maps.

`pnpm size` holds the two page bundles to a fixed 20 kB (brotli) ceiling, the in-app code
each loads to 48 kB, and the service worker to 1.7 kB. The SDK loads on customers' pages, so a change that would cross the
ceiling wins its bytes back elsewhere; raising it is a decision, not a fix.

`test/api.test.ts` runs against a real Kirora API when `KIRORA_API_URL`,
`KIRORA_CLIENT_KEY` and `KIRORA_TOKEN_SECRET` are set, and is skipped otherwise.

### Layout

```
src/
  index.ts         npm entry: the public API, and nothing else
  types.ts         the public types: options, answers, event properties
  errors.ts        KiroraError and its subclasses
  kirora.ts        the Kirora class: a facade wiring the parts below together
  cdn.ts           script-tag entry: the same exports, and replays the loader's calls
  version.ts       SDK_VERSION, injected at build time
  identity/        who is signed in: tokens, refresh, and the rules for changing user
  api/             the /client/v1 transport: headers, timeouts, errors
  events/          the offline queue and batched delivery
  tracking/        events, sessions, page context and lifecycle, consent, installation id
  in-app/          in-app messages and the inbox, loaded as a file of their own
    lazy.ts        in the main bundle: loads the rest once it's needed
    in-app.ts      whoever is here now, a user or a visitor; session.ts is one of them
    delivery.ts    checks what Kirora sends, so the rest can trust it
    display.ts     one message on screen: its steps, answers and actions
    renderer.ts    draws a message in its display mode, with components.ts,
                   question-controls.ts and media.ts for what's inside it
    inbox.ts       the inbox's messages; inbox-view.ts draws them
    dom.ts         elements, colours, fonts and icons, for messages and the inbox
  push/            web push registration and notification taps
    worker/        the service worker, built to dist/kirora-sw.js (own tsconfig)
  storage/         localStorage with its memory fallback, cookies, and every key name
  utils/           logging, UUIDs, base64url, timeouts
test/              Vitest tests, mostly through the public API; fakes in fake-kirora.ts
examples/          Next.js and script-tag apps, see examples/README.md
scripts/           check-package.sh and check-consumers.sh (npm, Yarn and pnpm, in parallel)
llms.txt           the install guide for AI agents, shipped in the package
```

Dependencies point one way: `kirora.ts` uses everything; `tracking/`, `events/`, `push/`
and `in-app/` use `api/`, `identity/`, `storage/` and `utils/`, and `tracking/` feeds
`events/`; `api/` uses `identity/`; those use nothing but `errors.ts`, `types.ts` and
`utils/`. Add a public type to `types.ts` and export it from `index.ts`; anything not
exported there is internal.

The main bundle may import only `lazy.ts`, `cleanup.ts` and `wanted.ts` from `in-app/`, and
types: anything else would bring the in-app code to every visitor. In the script-tag build,
the in-app file has its own copy of the error classes, so tell errors apart with
`isApiError()` and the others in `errors.ts`, not `instanceof`.

### Conventions

- **Files** are kebab-case and named for what they hold (`event-queue.ts`). **Classes and
  types** are PascalCase nouns; **functions and methods** camelCase, starting with a verb
  (`fitBatch`, `classifyFailure`). **Constants** are SCREAMING_SNAKE with their unit
  (`FLUSH_INTERVAL_MS`, `MAX_BATCH_BYTES`).
- **Booleans** read as states or questions (`signedIn`, `allowed`, `isPageHidden()`).
  **Callbacks** start with `on` (`onEventQueued`). No boolean parameters that switch
  behaviour: write two methods (`flush()` and `flushWhenDue()`).
- **One job per module and class.** `Kirora` only wires the parts together and owns
  the public methods; each part takes the collaborators it needs (only the members it
  uses, as `Tracker` does with `Pick<…>`), so it can be tested alone.
- **Names match the shared interface and the wire:** `installation id`, `push app`,
  `user token`, `tracking consent` and `push consent` each mean one thing.
- **Comments say why**, not what. Public API gets TSDoc, since it shows in editors.
- Errors thrown by the SDK are `KiroraError`s; the console is only reached through the
  logger.

The behaviour every Kirora client SDK shares (options, methods, delivery, sessions,
consent, the `/client/v1` wire contract) is defined in Kirora's client SDK interface.
Change it there first.

### How tabs share the queue

Every tab of a site shares one queue in `localStorage`, and changes it one at a time under
a Web Lock. Browsers older than Firefox 96 and Safari 15.4 have no Web Locks, so there an
IndexedDB transaction in the `kirora-locks` database is the lock instead
(`src/storage/cross-tab-lock.ts`).

A lock alone isn't enough: a tab's copy of `localStorage` can lag behind another tab's
write for a moment (Chromium delivers it after the lock is released), and changing a
stale copy would lose that tab's events. So each write is counted, in IndexedDB, which
every tab reads alike, and beside the queue; a tab holding the lock waits until its copy
shows the latest count (`src/events/event-queue.ts`). With two busy tabs this took loss
from 25–33% to none in 600 events.

Where IndexedDB is refused (some private windows), nothing tells a tab when another tab's
write has arrived. While another tab is writing, the SDK waits a moment before reading,
which in Chromium cut the loss from about 20% to about 0.3%; two tabs signing in at the
same instant there can also both adopt the same event from before sign-in.

The same kind of lock, held shared by each tab for its signed-in user
(`src/identity/signed-in-elsewhere.ts`), lets `logout()` with nobody signed in leave
alone a push registration whose user is signed in in another tab.

### Releases

To release, bump `version` in `package.json`, turn `Unreleased` in `CHANGELOG.md` into
that version, and merge to `main`. The
[Release workflow](.github/workflows/release.yml) publishes that version if npm doesn't
have it yet: it checks the package, packs it once and publishes that tarball, with
provenance. A prerelease (`0.2.0-beta.1`) goes to the `next` dist-tag. It uses npm trusted
publishing, so no npm token is stored: npm trusts this repository's `release.yml` in the
`npm` environment. `scripts/release-plan.mjs` decides whether and where to publish.

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
