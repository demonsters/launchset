---
bump: minor
---

`verify: ["amazon"]` on an Android target checks the build number against the Amazon Appstore (Fire TV and Fire tablet apps on Fire OS) with the App Submission API, like `verify: ["store"]` does for Google Play. It needs `amazon.appId` (or `store.packageName`) and the secrets `LAUNCHSET_AMAZON_CLIENT_ID` and `LAUNCHSET_AMAZON_CLIENT_SECRET`. It only reads the app: an open draft edit is left as it is, and an edit it opens itself is deleted again. The new [Amazon Appstore pipeline](https://demonsters.github.io/launchset/store-pipelines/amazon-appstore/) page covers the setup and the upload with fastlane.
