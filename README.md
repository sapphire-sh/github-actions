# github-actions

Reusable GitHub Actions workflows.

## Runners

All workflows take a `runner` input. It defaults to `self-hosted`, except on the shared config update, npm audit fix, userscript publish, Cloudflare Workers publish and Dependabot review request workflows, where it defaults to `ubuntu-latest` because those workflows need nothing from a specific host. Pass the input explicitly to run a workflow somewhere other than its default.

The Docker CI workflow builds each target platform on a runner native to it: `linux/amd64` on `runner_amd64` (default `ubuntu-latest`) and `linux/arm64` on `runner_arm64` (default `self-hosted`). Each build pushes its image by digest and a merge job combines the digests into a manifest list, so neither platform goes through emulation. Override the `platforms` input to build a subset (e.g. `linux/arm64` only), which drops the build job for the omitted platform.

Mapping a platform to a runner of another architecture (e.g. `runner_amd64: self-hosted` on an Apple Silicon host) builds it through QEMU emulation instead, and the emulated build is much slower. A self-hosted host must be prepared once:

- A Docker runtime (e.g. colima or OrbStack) with the private registry configured as an insecure registry — this replaces the per-run daemon reconfiguration used on ephemeral runners.
- binfmt/QEMU enabled for cross-platform builds.

On a self-hosted host the Docker CI workflow reuses a persistent Buildx builder (`keep-state`), so its BuildKit layer cache survives between runs and unchanged layers are served locally instead of rebuilt. The builder is named after the image (`docker-publish-<image_name>`), so a host shared by several repositories, or by one repository building several images, holds one builder per image. The builder is also kept when a job ends, so a finishing job does not tear down one that a concurrent job of the same repository (the other platform's build, or a run of a different ref) is still using; the job that last uses it in a run stops it instead, the merge job when the run pushes and the build job otherwise, which keeps its state for the next run to start it again, and it stays on the host until `docker buildx rm docker-publish-<image_name>` removes it. Each builder keeps its own cache, which each self-hosted build job prunes down to 16GiB and which can also be pruned per builder with `docker buildx prune --builder docker-publish-<image_name>`; `docker buildx ls` lists the ones present on the host. On github-hosted runners the builder is ephemeral, so the GitHub Actions cache backend is used instead to carry the cache across runs.

## Workflows

### Shared Docker CI ([`.github/workflows/docker-publish-template.yml`](.github/workflows/docker-publish-template.yml))

A reusable workflow for building and pushing Docker images to a private registry via Tailscale.

**Usage:**

```yaml
jobs:
  ci:
    uses: sapphire-sh/github-actions/.github/workflows/docker-publish-template.yml@main
    with:
      image_name: my-app
      run_tests: true # optional, default: false
    secrets: inherit
```

To build several images from one repository, call the workflow from one job per image in the same caller workflow, each with its own `image_name` and, where the image is not built from the root `Dockerfile`, its `dockerfile`. The digest artifacts and the concurrency group are both keyed by `image_name`, so the calls stay separate within one run.

```yaml
jobs:
  app:
    uses: sapphire-sh/github-actions/.github/workflows/docker-publish-template.yml@main
    with:
      image_name: my-app
    secrets: inherit
  worker:
    uses: sapphire-sh/github-actions/.github/workflows/docker-publish-template.yml@main
    with:
      image_name: my-app-worker
      dockerfile: worker/Dockerfile
    secrets: inherit
```

**Inputs:**

| Name                    | Required | Default                   | Description                                                                                                                                                   |
| ----------------------- | -------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image_name`            | Yes      | —                         | Docker image name (appended to registry host)                                                                                                                 |
| `context`               | No       | `.`                       | Build context directory, relative to the repository root                                                                                                      |
| `dockerfile`            | No       | `Dockerfile`              | Path to the Dockerfile to build, relative to the repository root whatever `context` is, passed as is to the build step's `file` input                         |
| `run_tests`             | No       | `false`                   | Run `npm ci --ignore-scripts && npm test` before building, with `npm rebuild` on the `rebuild_packages` packages between the two when that input is not empty |
| `build_image`           | No       | `true`                    | Build the Docker image                                                                                                                                        |
| `push_image`            | No       | `true`                    | Push the image and trigger Portainer redeploy (requires Tailscale + registry secrets); ignored on `pull_request` events, which never push or redeploy         |
| `runner`                | No       | `self-hosted`             | Runner that the test, prepare, merge and notify jobs run on                                                                                                   |
| `runner_amd64`          | No       | `ubuntu-latest`           | Runner that the `linux/amd64` build job runs on                                                                                                               |
| `runner_arm64`          | No       | `self-hosted`             | Runner that the `linux/arm64` build job runs on                                                                                                               |
| `platforms`             | No       | `linux/amd64,linux/arm64` | Comma-separated target platforms, each built as its own job on the runner mapped to it                                                                        |
| `rebuild_packages`      | No       | `''`                      | Space-separated package names passed to `npm rebuild` after the install, so their install scripts run (e.g. a native addon's binding file)                    |
| `portainer_endpoint_id` | No       | `''`                      | Portainer environment id the stack runs on, read by the deployed revision check                                                                               |
| `portainer_stack`       | No       | `''`                      | Portainer stack name, matched against the containers' `com.docker.compose.project` label                                                                      |

**Secrets:**

| Name                            | Required | Description                                                                                                                                     |
| ------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `REGISTRY_HOST`                 | Yes      | Private registry hostname                                                                                                                       |
| `TAILSCALE_OAUTH_CLIENT_ID`     | Yes      | Tailscale OAuth client ID                                                                                                                       |
| `TAILSCALE_OAUTH_CLIENT_SECRET` | Yes      | Tailscale OAuth client secret                                                                                                                   |
| `PORTAINER_WEBHOOK_URL`         | No       | Portainer webhook to trigger redeploy; the redeploy step is skipped when it is not set                                                          |
| `VAULT_ADDR`                    | No       | Vault address the deployed revision check reads the Portainer URL and API key from through GitHub OIDC; the check is skipped when it is not set |
| `SLACK_WEBHOOK_URL`             | Yes      | Slack incoming webhook for build notifications                                                                                                  |
| `MATTERMOST_TOKEN`              | No       | Mattermost access token the notification is posted with                                                                                         |
| `MATTERMOST_CHANNEL_ID`         | No       | Mattermost channel the notification is posted to                                                                                                |
| `MATTERMOST_URL`                | No       | Mattermost server base URL, to which `/api/v4/posts` is appended                                                                                |

**Jobs:**

1. **test**: Runs `npm ci --ignore-scripts` and `npm test` on Node.js 26 (skipped if `run_tests` is `false`). When `rebuild_packages` is not empty, `npm rebuild` runs on those packages between the install and `npm test`
2. **prepare**: Expands the `platforms` input into the build matrix, pairing each platform with the runner mapped to it, and decides whether the build pushes: never on `pull_request` events, otherwise as `push_image` says
3. **build-and-push**: One job per platform: builds the Docker image with Buildx and pushes it by digest. On github-hosted runners it also configures the insecure registry and connects to Tailscale first. On self-hosted runners it ends by pruning the builder's cache down to 16GiB, then stops the builder when the run does not push
4. **merge**: Combines the digests into a manifest list and pushes it, stops the builder on self-hosted runners, then triggers the Portainer redeploy when `PORTAINER_WEBHOOK_URL` is set, requesting it again every 16 seconds, up to 8 more times, while the webhook answers 409, and failing when it answers any other HTTP status of 400 or above or a 409 to the ninth request. When `VAULT_ADDR`, `portainer_endpoint_id` and `portainer_stack` are set as well, it reads the Portainer URL and API key from Vault through GitHub OIDC, then reads the stack's running containers through the Portainer API every 8 seconds and fails unless all of them carry the pushed commit as `org.opencontainers.image.revision` within 128 seconds. Requests an OIDC token, so the calling job has to pass id-token: write: list it when the job sets permissions. Tags: short SHA + `latest` on the default branch
5. **notify**: Sends Slack/Mattermost notifications (each skipped if the secrets it needs are not set). Reads the run's start time through the REST API, so the calling job has to pass actions: read: list it when the job sets permissions, and set permissions when the repository's default workflow permissions are restricted

---

### Shared npm Publish ([`.github/workflows/node-publish-template.yml`](.github/workflows/node-publish-template.yml))

A reusable workflow for bumping, building, and publishing an npm package to the npm registry.

**Usage:**

```yaml
jobs:
  publish:
    uses: sapphire-sh/github-actions/.github/workflows/node-publish-template.yml@main
    with:
      version_bump: minor # optional, default: minor
      run_tests: true # optional, default: false
    secrets: inherit
```

**Inputs:**

| Name           | Required | Default       | Description                                                                                                                                                                                                        |
| -------------- | -------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version_bump` | No       | `minor`       | Version bump type passed to `npm version` (`major`, `minor`, `patch`); a bumped number that npm already holds is raised by patch level until an unused one is found                                                |
| `release_tag`  | No       | `''`          | Existing tag to check out and publish without bumping or pushing (`2.1.0` is read as `v2.1.0`)                                                                                                                     |
| `run_tests`    | No       | `false`       | Run whichever of the `build`, `lint`, `prettier` and `test` scripts the package defines before publishing; `pull_request` events run them regardless of this value                                                 |
| `sonar_scan`   | No       | `false`       | Run the SonarQube Cloud scan at the end of the test job, with npm run coverage in place of npm test when the package defines a coverage script; the project needs automatic analysis turned off in SonarQube Cloud |
| `runner`       | No       | `self-hosted` | Runner that all jobs run on                                                                                                                                                                                        |

**Secrets:**

| Name                            | Required | Description                                                                         |
| ------------------------------- | -------- | ----------------------------------------------------------------------------------- |
| `NPM_TOKEN`                     | No       | Unused; the npm registry publish authenticates through trusted publishing (OIDC)    |
| `SLACK_WEBHOOK_URL`             | Yes      | Slack incoming webhook for publish notifications                                    |
| `MATTERMOST_TOKEN`              | No       | Mattermost access token the notification is posted with                             |
| `MATTERMOST_CHANNEL_ID`         | No       | Mattermost channel the notification is posted to                                    |
| `MATTERMOST_URL`                | No       | Mattermost server base URL, to which `/api/v4/posts` is appended                    |
| `TAILSCALE_OAUTH_CLIENT_ID`     | No       | Tailscale OAuth client ID                                                           |
| `TAILSCALE_OAUTH_CLIENT_SECRET` | No       | Tailscale OAuth client secret                                                       |
| `SONAR_TOKEN`                   | No       | SonarQube Cloud token the scan authenticates with; required when sonar_scan is true |

**Trusted publishing:** The npm registry publish authenticates through trusted publishing (OIDC), so every package needs a trusted publisher configured on npmjs.com before its first publish. npm validates the calling workflow rather than this reusable workflow, so register the caller repository and the caller workflow filename.

**Jobs:**

1. **test**: Runs `npm ci --ignore-scripts`, then whichever of the `build`, `lint`, `prettier` and `test` scripts the package defines, in that order, on Node.js 26 (skipped if both run_tests and sonar_scan are false, except on pull_request events). When sonar_scan is true, the checkout fetches the whole history, npm run coverage replaces npm test where the package defines a coverage script, and the SonarQube Cloud scan runs last, skipped in runs Dependabot triggers since those runs receive Dependabot secrets alone
2. **publish**: Bumps the version, raising it by patch level past any number npm already holds, pushes the commit and tag, publishes to npm (with OIDC provenance, under the `latest` dist-tag, publishing once more when the first attempt fails with `TLOG_CREATE_ENTRY_ERROR`), then creates a GitHub release with auto-generated notes. When `release_tag` is set, it checks out that tag instead, skips the bump and push, and creates the release for that tag. Skipped on `pull_request` events
3. **notify**: Sends Slack/Mattermost notifications (each skipped if the secrets it needs are not set), naming the job `test` on `pull_request` events and `publish` otherwise. Reads the run's start time through the REST API, so the calling job has to pass actions: read: list it when the job sets permissions, and set permissions when the repository's default workflow permissions are restricted

---

### Shared Node Verify ([`.github/workflows/node-verify-template.yml`](.github/workflows/node-verify-template.yml))

A reusable workflow that runs the build, lint, prettier and test scripts of an npm project.

**Usage:**

```yaml
jobs:
  verify:
    uses: sapphire-sh/github-actions/.github/workflows/node-verify-template.yml@main
    with:
      runner: ubuntu-latest # optional, default: self-hosted
```

To verify several npm projects in one repository, call the workflow from one job per directory in the same caller workflow, each with its own `working_directory`. The concurrency group is keyed by `working_directory`, so the calls stay separate within one run.

```yaml
jobs:
  app:
    uses: sapphire-sh/github-actions/.github/workflows/node-verify-template.yml@main
    with:
      working_directory: app
  extension:
    uses: sapphire-sh/github-actions/.github/workflows/node-verify-template.yml@main
    with:
      working_directory: extension
```

**Inputs:**

| Name                | Required | Default       | Description                                                                                                                                                     |
| ------------------- | -------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner`            | No       | `self-hosted` | Runner that the verify job runs on                                                                                                                              |
| `rebuild_packages`  | No       | `''`          | Space-separated package names passed to `npm rebuild` after the install, so their install scripts run (e.g. a native addon's binding file)                      |
| `working_directory` | No       | `.`           | Directory, relative to the repository root, where the scripts run, and where the install runs when `install_directory` is empty                                 |
| `install_directory` | No       | `''`          | Directory, relative to the repository root, where the install and `npm rebuild` run; `working_directory` is used when empty (e.g. the root of an npm workspace) |

**Secrets:** none.

**Jobs:**

1. **verify**: Runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), then whichever of the `build`, `lint`, `prettier` and `test` scripts the package in `working_directory` defines, in that order, on Node.js 26

Notifications are left to the caller.

---

### Shared npm Audit Fix ([`.github/workflows/node-audit-fix-template.yml`](.github/workflows/node-audit-fix-template.yml))

A reusable workflow that applies `npm audit fix` and opens a pull request with the result.

**Usage:**

```yaml
on:
  schedule:
    - cron: '0 0 * * *'
  workflow_dispatch:

jobs:
  node-audit-fix:
    uses: sapphire-sh/github-actions/.github/workflows/node-audit-fix-template.yml@main
    secrets:
      PULL_REQUEST_TOKEN: ${{ secrets.PULL_REQUEST_TOKEN }}
```

**Inputs:**

| Name       | Required | Default         | Description                                                                                                                               |
| ---------- | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `runner`   | No       | `ubuntu-latest` | Runner that the fix job runs on                                                                                                           |
| `assignee` | No       | `''`            | Space-separated user names assigned to the pull request; the repository owner is assigned when empty, unless the owner is an organization |

**Secrets:**

| Name                 | Required | Description                                                                          |
| -------------------- | -------- | ------------------------------------------------------------------------------------ |
| `PULL_REQUEST_TOKEN` | Yes      | Personal access token that pushes the branch and creates or updates the pull request |

**Jobs:**

1. **fix**: Runs `npm ci --ignore-scripts` and `npm audit fix --ignore-scripts --audit-level=none` on Node.js 26 and, when the fix changed anything, force-pushes the result to the `chore/npm-audit-fix` branch with a table of the changed package versions and dependency ranges (`Package`, `From`, `To`, `Required by`), a range row naming the manifest that declares it under `Required by`, as the pull request body: it opens a pull request when none is open for that branch, and replaces the open one's body otherwise, assigning the `assignee` users, or the repository owner when that input is empty and the owner is a user, to the pull request in both cases. After the fix, it runs whichever of the `lint:fix` and `prettier:fix` scripts the root package.json defines, in that order. It runs npm audit before and after the fix and, when the fix raised the vulnerability total, opens no pull request and leaves a warning annotation naming both totals instead.

**Notes:**

- `--force` is not passed, so only fixes inside the declared dependency ranges are applied; vulnerabilities that need a range change remain and do not fail the run
- Every run rebuilds the `chore/npm-audit-fix` branch from the commit it checked out, so commits pushed to it by hand are overwritten, and a pull request closed without merging is opened again by the next run whose fix changes anything
- Requires _Allow GitHub Actions to create and approve pull requests_ in the repository's Actions settings; without it the pull request step prints where to enable it and fails
- The calling job's `permissions` must include `issues: write` together with `contents: write` and `pull-requests: write`, since a called workflow only receives the permissions its caller grants
- Pull requests opened or updated with `PULL_REQUEST_TOKEN` start their `pull_request` workflow runs without waiting for approval
- The project's `build`, `lint`, `prettier` and `test` scripts run on the pull request through its `pull_request` workflows, such as the Shared Node Verify workflow, so a failing check shows on the pull request's status checks rather than stopping it from opening
- The project's `lint:fix` and `prettier:fix` scripts, whichever the root package.json defines, run before the pull request step and their changes go into the same commit; a fix script that exits non-zero keeps what it fixed and the pull request still opens
- A run whose fix raised the vulnerability total opens no pull request and ends with a warning annotation naming the totals before and after the fix

---

### Shared UserScript Publish ([`.github/workflows/userscript-publish-template.yml`](.github/workflows/userscript-publish-template.yml))

A reusable workflow that builds userscripts and publishes them as assets of the fixed `userscript-latest` GitHub release, replacing the previous release and its tag on every run except on `pull_request` events.

**Usage:**

```yaml
jobs:
  publish:
    uses: sapphire-sh/github-actions/.github/workflows/userscript-publish-template.yml@main
    with:
      assets: dist/*.user.js
      working_directory: . # optional, default: .
    secrets: inherit
```

**Inputs:**

| Name                | Required | Default         | Description                                                                                                                                                                                                             |
| ------------------- | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets`            | Yes      | —               | Space-separated asset paths attached to the release, relative to the repository root; globs are expanded                                                                                                                |
| `working_directory` | No       | `.`             | Directory, relative to the repository root, where the verify scripts and the build run, and where the install runs when `install_directory` is empty                                                                    |
| `install_directory` | No       | `''`            | Directory, relative to the repository root, where the install and `npm rebuild` run and whose `package-lock.json` keys the setup-node cache; `working_directory` is used when empty (e.g. the root of an npm workspace) |
| `runner`            | No       | `ubuntu-latest` | Runner that all jobs run on                                                                                                                                                                                             |
| `rebuild_packages`  | No       | `''`            | Space-separated package names passed to `npm rebuild` after the install, so their install scripts run (e.g. a native addon's binding file)                                                                              |

**Secrets:**

| Name                            | Required | Description                                                      |
| ------------------------------- | -------- | ---------------------------------------------------------------- |
| `SLACK_WEBHOOK_URL`             | Yes      | Slack incoming webhook for publish notifications                 |
| `MATTERMOST_TOKEN`              | No       | Mattermost access token the notification is posted with          |
| `MATTERMOST_CHANNEL_ID`         | No       | Mattermost channel the notification is posted to                 |
| `MATTERMOST_URL`                | No       | Mattermost server base URL, to which `/api/v4/posts` is appended |
| `TAILSCALE_OAUTH_CLIENT_ID`     | No       | Tailscale OAuth client ID                                        |
| `TAILSCALE_OAUTH_CLIENT_SECRET` | No       | Tailscale OAuth client secret                                    |

**Jobs:**

1. **verify**: Calls the Shared Node Verify workflow on `runner` with `rebuild_packages`, `working_directory` and `install_directory`, which runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), then whichever of the `build`, `lint`, `prettier` and `test` scripts the package in `working_directory` defines
2. **publish**: Runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty, on Node.js 26 (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), records the current Unix time in milliseconds as `USERSCRIPT_VERSION` for the build to read as the userscript `@version`, runs `npm run build` in `working_directory`, then deletes the `userscript-latest` release and tag and recreates them at the current commit with `assets` attached. Skipped on `pull_request` events
3. **notify**: Sends Slack/Mattermost notifications (each skipped if the secrets it needs are not set), naming the job `verify` on `pull_request` events and `publish` otherwise. Reads the run's start time through the REST API, so the calling job has to pass actions: read: list it when the job sets permissions, and set permissions when the repository's default workflow permissions are restricted

---

### Shared Desktop Publish ([`.github/workflows/desktop-publish-template.yml`](.github/workflows/desktop-publish-template.yml))

A reusable workflow that builds a Tauri desktop app and publishes it as assets of the fixed `desktop-latest` GitHub release, replacing the previous release and its tag on every run except on `pull_request` events.

**Usage:**

```yaml
jobs:
  publish:
    uses: sapphire-sh/github-actions/.github/workflows/desktop-publish-template.yml@main
    permissions:
      actions: read
      contents: write
    with:
      assets: src-tauri/target/release/bundle/dmg/*.dmg
    secrets: inherit
```

**Inputs:**

| Name                | Required | Default       | Description                                                                                                                                                      |
| ------------------- | -------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets`            | Yes      | —             | Space-separated asset paths attached to the release, relative to the repository root; globs are expanded                                                         |
| `working_directory` | No       | `.`           | Directory, relative to the repository root, where the verify scripts and `npm run tauri build` run, and where the install runs when `install_directory` is empty |
| `install_directory` | No       | `''`          | Directory, relative to the repository root, where the install and `npm rebuild` run; `working_directory` is used when empty (e.g. the root of an npm workspace)  |
| `runner`            | No       | `self-hosted` | Runner that all jobs run on                                                                                                                                      |
| `rebuild_packages`  | No       | `''`          | Space-separated package names passed to `npm rebuild` after the install, so their install scripts run (e.g. a native addon's binding file)                       |

**Secrets:**

| Name                                 | Required | Description                                                                                                                                                                                                                      |
| ------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SLACK_WEBHOOK_URL`                  | Yes      | Slack incoming webhook for publish notifications                                                                                                                                                                                 |
| `MATTERMOST_TOKEN`                   | No       | Mattermost access token the notification is posted with                                                                                                                                                                          |
| `MATTERMOST_CHANNEL_ID`              | No       | Mattermost channel the notification is posted to                                                                                                                                                                                 |
| `MATTERMOST_URL`                     | No       | Mattermost server base URL, to which `/api/v4/posts` is appended                                                                                                                                                                 |
| `TAILSCALE_OAUTH_CLIENT_ID`          | No       | Tailscale OAuth client ID                                                                                                                                                                                                        |
| `TAILSCALE_OAUTH_CLIENT_SECRET`      | No       | Tailscale OAuth client secret                                                                                                                                                                                                    |
| `TAURI_SIGNING_PRIVATE_KEY`          | No       | Private key the Tauri build signs the updater bundle with, passed to `npm run tauri build` under the same name                                                                                                                   |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | No       | Password of `TAURI_SIGNING_PRIVATE_KEY`, passed to `npm run tauri build` under the same name                                                                                                                                     |
| `RELEASE_READ_TOKEN`                 | No       | Token the app reads the release with, passed to `npm run tauri build` under the same name                                                                                                                                        |
| `APPLE_CERTIFICATE`                  | No       | Base64-encoded `.p12` of the `Apple Development` certificate the app is signed with, imported into a keychain the publish job creates and deletes; the build keeps the `signingIdentity` of `tauri.conf.json` when it is not set |
| `APPLE_CERTIFICATE_PASSWORD`         | No       | Password of `APPLE_CERTIFICATE`                                                                                                                                                                                                  |
| `KEYCHAIN_PASSWORD`                  | No       | Password of the keychain the publish job imports `APPLE_CERTIFICATE` into                                                                                                                                                        |

**Jobs:**

1. **verify**: Calls the Shared Node Verify workflow on `runner` with `rebuild_packages`, `working_directory` and `install_directory`, which runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), then whichever of the `build`, `lint`, `prettier` and `test` scripts the package in `working_directory` defines
2. **publish**: Runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty, on Node.js 26 (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), installs rustup into the runner account's home when it is missing, saving the `https://sh.rustup.rs` install script to a file and running it only when its SHA-256 matches the value pinned in the step, and installs the stable toolchain with the minimal profile, then checks out sapphire-sh/github-actions into `.github-actions` and builds the app version from the major and minor of `version` in `src-tauri/tauri.conf.json` under `working_directory` with the run number as its patch, failing when that value is not major.minor.patch, then, when `APPLE_CERTIFICATE` is set, imports it into a keychain under the runner's temporary directory and reads the `Apple Development` identity from it, then runs `npm run tauri build` in `working_directory` with that version passed through `--config` and `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, `RELEASE_READ_TOKEN` and that identity as `APPLE_SIGNING_IDENTITY` in its environment, then deletes the `desktop-latest` release and tag and recreates them at the current commit with `assets` attached. When the build left a `.app.tar.gz` in `src-tauri/target/release/bundle/macos` under `working_directory`, it then uploads that archive to the release, reads the asset's API `url` from the release, and uploads a `latest.json` updater manifest whose `darwin-aarch64` entry carries that `url` and the content of the archive's `.sig` file. It deletes that keychain at the end of the job, whether or not the earlier steps failed. Skipped on `pull_request` events
3. **notify**: Sends Slack/Mattermost notifications (each skipped if the secrets it needs are not set), naming the job `verify` on `pull_request` events and `publish` otherwise. Reads the run's start time through the REST API, so the calling job has to pass actions: read: list it when the job sets permissions, and set permissions when the repository's default workflow permissions are restricted

---

### Shared Cloudflare Workers Publish ([`.github/workflows/cloudflare-workers-publish-template.yml`](.github/workflows/cloudflare-workers-publish-template.yml))

A reusable workflow that builds a static web app and deploys it to Cloudflare Workers with `wrangler deploy` on every run except on `pull_request` events. The Worker name, the asset directory and the compatibility date come from the caller repository's `wrangler.jsonc`.

**Usage:**

```yaml
jobs:
  publish:
    uses: sapphire-sh/github-actions/.github/workflows/cloudflare-workers-publish-template.yml@main
    permissions:
      actions: read
      contents: read
    secrets: inherit
```

**Inputs:**

| Name                | Required | Default         | Description                                                                                                                                                                   |
| ------------------- | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `working_directory` | No       | `.`             | Directory, relative to the repository root, where the verify scripts, `npm run build` and `wrangler deploy` run, and where the install runs when `install_directory` is empty |
| `install_directory` | No       | `''`            | Directory, relative to the repository root, where the install and `npm rebuild` run; `working_directory` is used when empty (e.g. the root of an npm workspace)               |
| `runner`            | No       | `ubuntu-latest` | Runner that all jobs run on                                                                                                                                                   |
| `rebuild_packages`  | No       | `''`            | Space-separated package names passed to `npm rebuild` after the install, so their install scripts run (e.g. a native addon's binding file)                                    |

**Secrets:**

| Name                            | Required | Description                                                                                            |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `CLOUDFLARE_API_TOKEN`          | Yes      | Cloudflare API token `wrangler deploy` authenticates with, passed to the wrangler action as `apiToken` |
| `CLOUDFLARE_ACCOUNT_ID`         | Yes      | Cloudflare account ID the Worker is deployed to, passed to the wrangler action as `accountId`          |
| `SLACK_WEBHOOK_URL`             | Yes      | Slack incoming webhook for publish notifications                                                       |
| `MATTERMOST_TOKEN`              | No       | Mattermost access token the notification is posted with                                                |
| `MATTERMOST_CHANNEL_ID`         | No       | Mattermost channel the notification is posted to                                                       |
| `MATTERMOST_URL`                | No       | Mattermost server base URL, to which `/api/v4/posts` is appended                                       |
| `TAILSCALE_OAUTH_CLIENT_ID`     | No       | Tailscale OAuth client ID                                                                              |
| `TAILSCALE_OAUTH_CLIENT_SECRET` | No       | Tailscale OAuth client secret                                                                          |

**Jobs:**

1. **verify**: Calls the Shared Node Verify workflow on `runner` with `rebuild_packages`, `working_directory` and `install_directory`, which runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), then whichever of the `build`, `lint`, `prettier` and `test` scripts the package in `working_directory` defines
2. **publish**: Runs `npm ci --ignore-scripts` in `install_directory`, or in `working_directory` when `install_directory` is empty, on Node.js 26 (with `npm rebuild` on the `rebuild_packages` packages afterwards when that input is not empty), runs `npm run build` in `working_directory`, then runs `wrangler deploy` with Wrangler 4.169.1 in `working_directory` through `cloudflare/wrangler-action`. Skipped on `pull_request` events
3. **notify**: Sends Slack/Mattermost notifications (each skipped if the secrets it needs are not set), naming the job `verify` on `pull_request` events and `publish` otherwise. Reads the run's start time through the REST API, so the calling job has to pass actions: read: list it when the job sets permissions, and set permissions when the repository's default workflow permissions are restricted

---

### Shared Pull Request Rebase ([`.github/workflows/pull-request-rebase-template.yml`](.github/workflows/pull-request-rebase-template.yml))

A reusable workflow that reruns the update workflow behind a dependency update pull request when someone with write access comments `/rebase` on it, or when a push to the default branch leaves it with a conflict.

**Usage:**

```yaml
on:
  issue_comment:
    types:
      - created
  push:
    branches:
      - main

jobs:
  rebase:
    uses: sapphire-sh/github-actions/.github/workflows/pull-request-rebase-template.yml@main
    permissions:
      actions: write
      pull-requests: write
```

**Inputs:**

| Name     | Required | Default         | Description                 |
| -------- | -------- | --------------- | --------------------------- |
| `runner` | No       | `ubuntu-latest` | Runner that all jobs run on |

**Jobs:**

1. **rebase**: Runs only for pull request comments. When the comment body is `/rebase` and its author is the repository owner, a member or a collaborator, it reads the pull request's head branch and dispatches the caller workflow paired with that branch on the default branch: `node-utils-update.yml` for `chore/sapphire-utils`, `node-ui-update.yml` for `chore/sapphire-ui`, `node-shared-config-update.yml` for `chore/shared-config-update` and `node-audit-fix.yml` for `chore/npm-audit-fix`. It then adds a `+1` reaction to the comment.
2. **conflict**: Runs only for push events. Among the open pull requests whose head branch is one of the four above, it dispatches the paired caller workflow for each one that GitHub reports as not mergeable.

**Notes:**

- The dispatched workflow rebuilds the pull request branch from the default branch and force-pushes it, so the pull request picks up the default branch's latest commit.

---

### Shared Sapphire Package Update ([`.github/workflows/node-sapphire-package-update-template.yml`](.github/workflows/node-sapphire-package-update-template.yml))

A reusable workflow that updates the `package_name` package (`@sapphire-sh/utils` by default) in tracked root and nested manifests and opens or updates a pull request.

**Usage:**

```yaml
on:
  schedule:
    - cron: '0 0 * * *'
  workflow_dispatch:

jobs:
  update:
    uses: sapphire-sh/github-actions/.github/workflows/node-sapphire-package-update-template.yml@main
    permissions:
      contents: write
      issues: write
      pull-requests: write
    secrets:
      PULL_REQUEST_TOKEN: ${{ secrets.PULL_REQUEST_TOKEN }}
```

**Inputs:**

| Name           | Required | Default                | Description                                                                                                                               |
| -------------- | -------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `runner`       | No       | `ubuntu-latest`        | Runner that the update job runs on                                                                                                        |
| `assignee`     | No       | `''`                   | Space-separated user names assigned to the pull request; the repository owner is assigned when empty, unless the owner is an organization |
| `package_name` | No       | `@sapphire-sh/utils`   | Package whose version values are updated; the root bootstrap runs only when it is `@sapphire-sh/utils`                                    |
| `branch_name`  | No       | `chore/sapphire-utils` | Branch the update is force-pushed to and the pull request is opened from                                                                  |

**Secrets:**

| Name                 | Required | Description                                                                |
| -------------------- | -------- | -------------------------------------------------------------------------- |
| `PULL_REQUEST_TOKEN` | Yes      | Token used to push the update branch and create or update the pull request |

**Jobs:**

1. **update**: Runs on Node.js 26, finds tracked manifests that declare the `package_name` package, and compares their version values with the npm registry's latest version. It updates the dependency values while preserving their prefixes and the surrounding manifest text and runs `npm install --ignore-scripts` once per affected installation directory. When `package_name` is `@sapphire-sh/utils`, the repository root is one of the installation directories and its package.json defines a bootstrap script, npm run bootstrap runs there, so the pull request also carries the shared configuration of the new version. Workspace consumers share their root lockfile's installation. The resulting pull request uses the `branch_name` branch, names the package and its installed versions in its title, includes the existing change summary and diff, and assigns the `assignee` users, or the repository owner when that input is empty and the owner is a user. After the update, it runs whichever of the `lint:fix` and `prettier:fix` scripts the root package.json defines, in that order.

**Notes:**

- Every update rebuilds the `branch_name` branch from the checked-out commit, replacing changes previously pushed to that branch.
- The calling job passes `contents: write`, `issues: write`, `pull-requests: write` and `PULL_REQUEST_TOKEN` as shown above.
- `PULL_REQUEST_TOKEN` must be able to push workflow files, since the pull request includes the changes bootstrap makes under `.github/workflows`.
- The schedule belongs to the caller. The example checks daily; other dependencies can use a weekly Dependabot schedule.
- The project's `build`, `lint`, `prettier` and `test` scripts run on the pull request through its `pull_request` workflows, such as the Shared Node Verify workflow, so a failing check shows on the pull request's status checks rather than stopping it from opening.
- The project's `lint:fix` and `prettier:fix` scripts, whichever the root package.json defines, run before the pull request step and their changes go into the same commit; a fix script that exits non-zero keeps what it fixed and the pull request still opens.
- The `.github/workflows/node-utils-update-template.yml` workflow takes the same inputs and secret and calls this workflow for callers that still use that path.

---

### Shared Config Update ([`.github/workflows/node-shared-config-update-template.yml`](.github/workflows/node-shared-config-update-template.yml))

A reusable workflow that applies the shared configuration of the installed `@sapphire-sh/utils` with `npm run bootstrap` and opens a pull request with the result.

**Usage:**

```yaml
on:
  push:
    branches:
      - main
    paths:
      - package-lock.json
  workflow_dispatch:

jobs:
  update:
    uses: sapphire-sh/github-actions/.github/workflows/node-shared-config-update-template.yml@main
    permissions:
      contents: write
      issues: write
      pull-requests: write
    secrets:
      PULL_REQUEST_TOKEN: ${{ secrets.PULL_REQUEST_TOKEN }}
```

**Inputs:**

| Name       | Required | Default         | Description                                                                                                                               |
| ---------- | -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `runner`   | No       | `ubuntu-latest` | Runner that the update job runs on                                                                                                        |
| `assignee` | No       | `''`            | Space-separated user names assigned to the pull request; the repository owner is assigned when empty, unless the owner is an organization |

**Secrets:**

| Name                 | Required | Description                                                                          |
| -------------------- | -------- | ------------------------------------------------------------------------------------ |
| `PULL_REQUEST_TOKEN` | Yes      | Personal access token that pushes the branch and creates or updates the pull request |

**Jobs:**

1. **update**: Runs `npm ci --ignore-scripts` and `npm run bootstrap` on Node.js 26 and, when bootstrap changed anything, a run that only added new files included, force-pushes the result to the `chore/shared-config-update` branch with the installed `@sapphire-sh/utils` version in the commit and pull request title and a table of the changed files (`File`, `Change`) followed by the whole diff in a collapsed block as the pull request body, leaving the diff out when the body would exceed 65,536 bytes: it opens a pull request when none is open for that branch, and replaces the open one's body otherwise, assigning the `assignee` users, or the repository owner when that input is empty and the owner is a user, to the pull request in both cases. After bootstrap, it runs whichever of the `lint:fix` and `prettier:fix` scripts the root package.json defines, in that order.

**Notes:**

- Every run rebuilds the `chore/shared-config-update` branch from the commit it checked out, so commits pushed to it by hand are overwritten
- Requires _Allow GitHub Actions to create and approve pull requests_ in the repository's Actions settings; without it the pull request step prints where to enable it and fails
- The calling job's `permissions` must include `issues: write` together with `contents: write` and `pull-requests: write`, since a called workflow only receives the permissions its caller grants
- `PULL_REQUEST_TOKEN` must be able to push workflow files, since the pull request includes the changes bootstrap makes under `.github/workflows`
- Pull requests opened or updated with `PULL_REQUEST_TOKEN` start their `pull_request` workflow runs without waiting for approval
- The project's `build`, `lint`, `prettier` and `test` scripts run on the pull request through its `pull_request` workflows, such as the Shared Node Verify workflow, so a failing check shows on the pull request's status checks rather than stopping it from opening
- The project's `lint:fix` and `prettier:fix` scripts, whichever the root package.json defines, run before the pull request step and their changes go into the same commit; a fix script that exits non-zero keeps what it fixed and the pull request still opens

---

### Shared Dependabot Review Request ([`.github/workflows/dependabot-review-request-template.yml`](.github/workflows/dependabot-review-request-template.yml))

A reusable workflow that requests reviews on pull requests opened by Dependabot.

**Usage:**

```yaml
on:
  pull_request:
    types: [opened]

jobs:
  request:
    uses: sapphire-sh/github-actions/.github/workflows/dependabot-review-request-template.yml@main
    permissions:
      pull-requests: write
    with:
      reviewers: example-user
```

**Inputs:**

| Name        | Required | Default         | Description                                          |
| ----------- | -------- | --------------- | ---------------------------------------------------- |
| `reviewers` | No       | `''`            | Space-separated user names whose review is requested |
| `runner`    | No       | `ubuntu-latest` | Runner that the request job runs on                  |

**Secrets:** none.

**Jobs:**

1. **request**: On a pull request opened by Dependabot, requests a review from the `reviewers` users when that input is not empty

**Notes:**

- The calling job's `permissions` must include `pull-requests: write`, since a called workflow only receives the permissions its caller grants
