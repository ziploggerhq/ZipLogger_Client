# Publishing the SDKs

What `.github/workflows/publish.yml` does per registry, and the one-time human setup each
registry needs before its job can succeed. Most of this is already done — npm, Go and PHP's
*tests* are green on every tagged release. What's listed here as "still to do" is exactly that:
verified against the live registries, not assumed.

## Tags

| Tag | Publishes |
|---|---|
| `v1.2.3` | Every registry but RubyGems: npm, PyPI, Maven Central (Java and the Android chat). It is also a release of the iOS chat, see iOS below |
| `npm-v1.2.3` | npm only — `ziplogger` (sdk_node) and `@ziplogger/browser` (sdk_browser) |
| `pypi-v1.2.3` | PyPI only — `ziplogger` |
| `maven-v1.2.3` | Maven Central only — `dev.ziplogger:ziplogger` |
| `android-v1.2.3` | Maven Central only — `dev.ziplogger:ziplogger-chat-android` |
| `gem-v1.2.3` | RubyGems only — `ziplogger`. **Not on `v*` yet** — see RubyGems below |
| `packagist-v1.2.3` | Nothing to upload; proves the tag installs. Packagist reads `ziploggerhq/ziplogger-php`, not this repository |
| `sdk_go/v1.2.3` | Nothing to upload; the Go module proxy reads git tags directly |
| `1.2.3` (no `v`) | Releases the chat for iOS apps, `ZipLoggerChat`. Starts no job; see iOS below |

Each package's version comes from its own manifest (`package.json`, `pyproject.toml`, `pom.xml`,
`*.gemspec`, `sdk_android/chat/build.gradle.kts`), not from the tag — the tag only decides which jobs run. The one exception is iOS, where the tag is the version. A job whose manifest version
is already on the registry skips itself rather than failing (npm and PyPI do this via their own
tooling; Maven does it by checking the public `repo1.maven.org` mirror first, since the plugin has
no such flag and a Central release is immutable). So a shared `v1.2.3` tag uploads only what is new, but
it always reaches iOS apps: when only one SDK changed, use the tag of its registry.

## What's actually live today

Verified against the registries directly, not from the workflow's last green run:

| Registry | Package | Status |
|---|---|---|
| npm | `ziplogger`, `@ziplogger/browser` | **live** |
| Go proxy | `github.com/ziploggerhq/ZipLogger_Client/sdk_go` | **live** (nothing to set up; tags are the release) |
| PyPI | `ziplogger` | **live** |
| Maven Central | `dev.ziplogger:ziplogger` | **live** |
| Maven Central | `dev.ziplogger:ziplogger-chat-android` | from the first `android-v*` tag |
| Swift Package Manager | `ZipLoggerChat`, from this repository | from the tag `0.7.0` |
| Packagist | `ziplogger/ziplogger` | **live**, from `github.com/ziploggerhq/ziplogger-php` |
| RubyGems | `ziplogger` | **live** |

## npm: Trusted Publishing

The `npm` job publishes without a token. Each package trusts this repo and workflow on npmjs.com,
and npm swaps the job's OIDC token for a one-time publish credential. Set on both
[`ziplogger`](https://www.npmjs.com/package/ziplogger/access) and
[`@ziplogger/browser`](https://www.npmjs.com/package/@ziplogger/browser/access), under
**Settings → Trusted Publisher → GitHub Actions**:

- **Organization or user:** `ziploggerhq`
- **Repository:** `ZipLogger_Client`
- **Workflow filename:** `publish.yml`
- **Environment name:** empty (the `npm` job has no `environment:`)

The job needs `id-token: write` and npm 11.5.1 or later (it installs npm 11; Node 22 ships npm 10).
A publish that fails with `E404` on the `PUT`, or `ENEEDAUTH`, means the trust above does not match
this repo, file name or package. The old `NPM_TOKEN` secret is no longer read. Once a trusted publish
has worked, set each package's **Publishing access** to *Require two-factor authentication and
disallow tokens*, and delete the secret and the npm token behind it.

## iOS: the tag is the release

Swift Package Manager has no registry to upload to. Xcode clones this repository and reads its version tags, `1.2.3` and `v1.2.3`
alike, so **every such tag is also a release of the iOS package**, `v*` ones included. Before tagging:

- the *iOS SDK* workflow is green on that commit;
- the number is higher than every earlier `1.2.3` and `v1.2.3` tag, and exists in only one of the two forms.

The first version is `0.7.0`, because `v0.6.0` was already taken by the other SDKs. A tag that apps use must never be moved: Xcode
remembers the commit and refuses another one.

## Android

`android-v*` builds, tests, signs and uploads `sdk_android/chat` with the same four `MAVEN_*` secrets as the Java SDK. To see what would
be sent: `./gradlew :chat:centralBundle` in `sdk_android`. The tests on an emulator (`sdk_android/README.md`) do not run in the workflow:
run them before tagging.

## RubyGems: one-time setup

Done: 0.5.0 was published this way on 2026-12-15. Kept for reference.

The `rubygems` job failed on a `v0.6.0` release with:

```
No trusted publisher configured for this workflow found on https://rubygems.org for audience rubygems.org
```

RubyGems uses OIDC Trusted Publishing the same way PyPI does (no `RUBYGEMS_API_KEY` secret exists
in this repo on purpose), but the trust has to be registered on rubygems.org's side first, by a
human with a rubygems.org account. RubyGems supports doing this **before the gem exists**
("pending trusted publisher"), which is the case here.

1. Sign in at [rubygems.org](https://rubygems.org) (create an account if none owns `ziplogger` yet).
2. **Profile → Trusted Publishers → Add a pending trusted publisher** (or, once the gem exists,
   the same panel from the gem's own page).
3. Fill in exactly:
   - **Gem name:** `ziplogger`
   - **Repository owner:** `ziploggerhq`
   - **Repository name:** `ZipLogger_Client`
   - **Workflow filename:** `publish.yml`
   - **Environment:** `rubygems` — must match the `environment: rubygems` in the `rubygems` job
     in `.github/workflows/publish.yml` exactly, or the OIDC audience won't match.
4. Push a `gem-v1.2.3` tag (the `rubygems` job is deliberately not on the shared `v*` tag until
   this is done — see the comment above the job). Re-add `startsWith(github.ref_name, 'v')` to its
   `if:` once this step is complete, if you want it back on the shared tag.

## Packagist: one-time setup

Done, with one difference from the steps below: the repository submitted is `ziploggerhq/ziplogger-php`, so a release of the PHP
SDK is a tag there.

Packagist has no CI step that uploads anything — `sdk_php/composer.json` is read straight from
this repo, kept in sync by a webhook. The package still has to be **submitted once**:

1. Sign in at [packagist.org](https://packagist.org) with a GitHub account that can manage this
   repo (or one added as a maintainer afterwards).
2. **Submit** → the repository URL, `https://github.com/ziploggerhq/ZipLogger_Client`. Packagist
   detects `sdk_php/composer.json` needs pointing at explicitly if it does not find a
   root-level `composer.json` — check its "Update" step reads `sdk_php/` (the [Update Packages
   from a Directory](https://packagist.org/about) note in its own docs covers monorepo layouts).
3. Enable the **GitHub Service Hook** it offers (or add `https://packagist.org/api/github?username=…`
   as a repository webhook manually) so every push updates the listing without another manual step.
4. From then on, `packagist-v1.2.3` (or the shared `v*` tag, which already includes `php`) is
   enough — the job's only job is proving the tagged commit installs and passes its tests.
