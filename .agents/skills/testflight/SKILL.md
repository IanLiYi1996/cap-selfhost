---
name: testflight
description: Publish a new CapSelf iOS build to TestFlight through the "iOS TestFlight" GitHub Actions workflow, wait for it to reach the internal "Test" group, and report the build number. Use when the user asks to release, ship, or publish the iOS app or a TestFlight build. For readiness questions, only inspect state.
---

# CapSelf TestFlight

A request to publish authorizes committing in-scope iOS changes, pushing
`release/ios-testflight`, dispatching the workflow and waiting for it. It does not
authorize merging to `main`, adding testers, or changing secrets; ask first.

Everything below runs from the repository root on Linux. Signing, build numbers,
upload and the TestFlight group are all done by `.github/workflows/ios-testflight.yml`
on a GitHub-hosted `macos-26` runner (see the "TestFlight from CI" section of
`apps/mobile-ios/README.md`). Never build or sign locally, and never bump
`CURRENT_PROJECT_VERSION` by hand: the workflow takes the latest App Store Connect
build number plus one.

## 1. Prepare

- `git status --short`, including untracked files. Commit changes that belong to
  the requested release (conventional `feat(ios):` / `fix(ios):` messages, no
  co-author trailers per `AGENTS.md`). Leave unrelated work alone; use a worktree if
  it is in the way.
- Release notes (`whats_new`): use the user's wording if given, otherwise
  `Bug fixes and improvements.` unless the release has a major user-facing feature.
- Only bump `MARKETING_VERSION` in `apps/mobile-ios/Cap.xcodeproj/project.pbxproj`
  (all occurrences) when the user asks for a new version number.

## 2. Start the run

The repository is `IanLiYi1996/cap-selfhost`. Check whether the workflow is on the
default branch:

```bash
gh workflow view ios-testflight.yml -R IanLiYi1996/cap-selfhost >/dev/null 2>&1 && echo dispatchable
```

- **Dispatchable** (the workflow is on `main`): push the release commits to the
  branch you are releasing (normally `main` via its usual review path, or
  `release/ios-testflight`) with `[skip ci]` in the last commit message if it is
  `release/ios-testflight`, so the push trigger does not start a second build. Then:
  ```bash
  gh workflow run ios-testflight.yml -R IanLiYi1996/cap-selfhost \
    --ref <branch> -f whats_new="<notes>"
  ```
- **Not dispatchable yet**: merge the latest `origin/main` into
  `release/ios-testflight` (create it from `origin/main` if missing; never
  force-push) and push it. The push starts the workflow with the default notes;
  set custom notes afterwards with step 4's `distribute` command.

Find the run: `gh run list -R IanLiYi1996/cap-selfhost --workflow ios-testflight.yml -L 1`.

## 3. Wait

Watch it in the background (`gh run watch <id> --interval 30`); it takes about
20–30 minutes. Do not report success before the "Add to TestFlight group" step
prints `==> CapSelf build <N> is VALID and IN_BETA_TESTING for "Test"`.

On failure, read the step log (`gh run view <id> --log-failed`, or the
`ios-testflight-logs` artifact for `archive.log` / `export.log`) and fix it within
the release scope. Known causes:

| Symptom | Cause and fix |
|---|---|
| `Provisioning profile ... doesn't include <capability>` | Enable it on the App ID at developer.apple.com (Enhanced Security, App Groups and Push can't be set through the API), then rerun |
| `bundle ... is missing APP_GROUPS` from `profiles` | Same: App Groups with `group.com.capselfhost.app` on the app and `.broadcast` IDs |
| `SegmentWriterTests` fails | Hardware encoder on the virtualised runner; it is already skipped, don't retry around new flakes |
| Certificate errors near 2027-11-30 | `node apps/mobile-ios/scripts/testflight.mjs certificate <dir>`, then update `IOS_DIST_P12`, `IOS_DIST_P12_PASSWORD`, `IOS_DIST_CERT_ID` |
| HTTP 500 from App Store Connect with no explanation | Ask the account holder to accept any pending Apple Developer Program agreement |

If the upload succeeded but the TestFlight step failed, do not start another build.
Finish it locally with the same key (in `~/.appstoreconnect/private_keys/`):

```bash
APPSTORE_KEY_ID=... APPSTORE_ISSUER_ID=... WHATS_NEW="<notes>" \
  node apps/mobile-ios/scripts/testflight.mjs distribute <build> <marketing version>
```

## 4. Report

Report the build number, marketing version, run URL, the internal group state,
and the release notes. Internal testers (App Store Connect users in the `Test`
group) get the update automatically.
