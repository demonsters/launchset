---
title: "Amazon Appstore: security profile and upload"
description: Fire TV and Fire tablet builds from CI to the Amazon Appstore, step by step.
---

Fire TV and Fire tablet apps on Fire OS are Android apps: the same Gradle project, `versionName` and `versionCode`. launchset stamps them with an ordinary [`android` target](/targets/android/). What differs is the store. For the Amazon Appstore you need:

1. the **upload keystore** your CI signs the APK with (the same one as for Google Play is fine, see [Google Play](/store-pipelines/google-play/#2-create-the-upload-key)),
2. a **security profile** attached to Amazon's App Submission API. CI uses its client ID and secret to upload, and launchset uses them for `verify: ["amazon"]`.

You need an Amazon Developer account.

:::note
Fire TV devices with **Vega OS** don't run Android apps, so this page doesn't apply to them. A Vega app has its own build and package format. launchset can stamp its version with a [custom target](/targets/custom/), but `verify: ["amazon"]` only reads Android APKs.
:::

## 1. Create the app and upload the first APK by hand

1. Open the [Amazon Developer Console](https://developer.amazon.com/apps-and-games/console/apps/list.html) → **Add new app** → **Android**.
2. Fill in the app details and upload a first signed APK, then submit it.
3. Note the **App ID**: open the app → **Policies and Compliance** (or a release track's **View**), section **Additional information**. It starts with `amzn1.devportal.mobileapp.`. The package name works as well.

The upload step below replaces the APKs of the live version, so the app needs one live, or submitted, version before CI can upload.

## 2. Create the security profile

1. Developer Console → **My Settings** → **API Access**.
2. Under **App Submission API**, click **Create a new security profile**. Name it, for example `launchset-ci`.
3. Open the profile's **Web Settings** tab and note the **Client ID** (`amzn1.application-oa2-client.…`) and the **Client Secret**. The secret is what you store.
4. Back on **API Access**, select the profile under **App Submission API** and click **Attach**.

## 3. Store the secrets

On your machine, with the GitHub CLI (see [how to add a secret](/store-pipelines/#add-a-secret)):

```sh
gh secret set LAUNCHSET_AMAZON_CLIENT_ID --repo acme/app
gh secret set LAUNCHSET_AMAZON_CLIENT_SECRET --repo acme/app
```

Both are text values: `gh` asks for them without echoing. On GitLab, add them as masked CI/CD variables.

## 4. Configure the target

Give the Amazon build its own target, next to the Google Play one, pointing at the same Gradle file:

```ts
targets: {
  android: {
    type: "android",
    source: { kind: "gradle", file: "apps/mobile/android/app/build.gradle" },
    verify: ["store"],
    store: { packageName: "com.acme.app" },
  },
  firetv: {
    type: "android",
    source: { kind: "gradle", file: "apps/mobile/android/app/build.gradle" },
    verify: ["amazon"],
    amazon: { appId: "amzn1.devportal.mobileapp.0123abcd" },
  },
}
```

Why a separate target and not `verify: ["store", "amazon"]` on one: a target counts as already published only when every check says so. If the Play upload worked and the Amazon one failed, a re-run of a combined target would upload to Play again, which Play rejects. With two targets, each re-runs on its own. Both get the same version and, by default, the same build number.

`amazon.appId` is optional when `store.packageName` is set: the API takes the package name too.

`init` doesn't set up Amazon targets, so add the target by hand. The release and preview workflows build every target of the matrix, so `firetv` gets a job without changes there, but its steps and credentials are yours to add:

- pass the two secrets to the `verify` step, next to the ones already there:

  ```yaml
  - id: verify
    # …
    env:
      LAUNCHSET_AMAZON_CLIENT_ID: ${{ secrets.LAUNCHSET_AMAZON_CLIENT_ID }}
      LAUNCHSET_AMAZON_CLIENT_SECRET: ${{ secrets.LAUNCHSET_AMAZON_CLIENT_SECRET }}
  ```

- on GitLab, add a `.launchset-firetv` job to `.gitlab/launchset-targets.yml`, like the `android` one.

## 5. Add the build and upload steps

The Amazon Appstore takes APKs, so build with `assembleRelease`. Upload with the community fastlane plugin [`fastlane-plugin-amazon_appstore`](https://github.com/ntsk/fastlane-plugin-amazon_appstore). The full steps are in [Workflow recipes](/guides/recipes/#android-upload-to-the-amazon-appstore).

- Set `overwrite_upload: true`. Amazon allows only one open edit per app, and its edits don't expire, so a draft left by a failed run, or opened in the Developer Console, would otherwise block every later upload.
- Upload only on the `release` channel. Amazon has no internal testing track that the API can reach (Live App Testing is set up in the Developer Console), so previews and prereleases skip the Amazon upload.

## How `verify: ["amazon"]` works

1. It gets an access token with the client ID and secret.
2. When an edit is open, it reads that edit's APKs and the live version's (`edits/previous`). Otherwise it opens an edit, which is a copy of the live version, reads its APKs and deletes it again.
3. An APK counts as published when it's in the live version or in a submitted edit. An APK in an open draft edit doesn't: it was uploaded but never submitted. The message says so.
4. Then the usual rules apply: this exact `versionCode` published means `already-published=true`. A higher one in the store stops the run with a `buildNumber.offset` suggestion.

## Checks

| Check | How |
| --- | --- |
| The secrets exist | `gh secret list --repo acme/app` shows `LAUNCHSET_AMAZON_CLIENT_ID` and `LAUNCHSET_AMAZON_CLIENT_SECRET`. |
| The workflow passes them to `verify` | `grep -n "LAUNCHSET_AMAZON" .github/workflows/launchset-*.yml` |
| The security profile works | The `verify` step prints a line like `firetv: not published yet (Amazon Appstore (amzn1.devportal.mobileapp.0123abcd): highest versionCode is 12, below this run's 217175105: not published yet)`. |
| The upload worked | The new version shows up in the Developer Console as submitted, then in review. |

Common failures:

| Message | Cause |
| --- | --- |
| `needs the environment variables LAUNCHSET_AMAZON_CLIENT_ID and ...` | The secrets aren't passed to the `verify` step. |
| Token exchange HTTP `400` or `401` (`invalid_client`) | Wrong client ID or secret, or the secret was regenerated. |
| HTTP `403` | The security profile isn't attached to the App Submission API, or belongs to another developer account. |
| HTTP `404` | `amazon.appId` (or `store.packageName`) doesn't match an app in the account. |
| `Amazon won't open one (HTTP 412 ...)` | A version is in review. launchset can't see the build in review, so it can't tell whether it is this run's. Re-run after the review. |
| `couldn't delete it` | The check opened an edit and couldn't delete it. Delete the upcoming version in the Developer Console, or rely on `overwrite_upload: true` in the upload step. |
| "already has versionCode ..." | The store is ahead of the build number. Raise `buildNumber.offset` as the message says. |
