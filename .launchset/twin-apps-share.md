---
bump: minor
---

Store checks for two apps on one store listing: `store.tracks` on an Android target limits the "store is ahead" check to the Play tracks that target releases to (for example `["tv:internal"]` for an Android TV app next to the phone app), and `store.platform` on an iOS target (`tvos`, `visionos`, `macos`) compares with that platform's builds in the App Store Connect record instead of the iOS ones.
