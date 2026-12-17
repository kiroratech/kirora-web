# @kirora/web

## Unreleased

- A push registration that failed while offline is tried again when the browser comes
  back online, instead of waiting for the next `identify()`.
- Calling `requestPushPermission()` or `setPushEnabled(true)` during `logout()` no
  longer registers the user who is signing out.

## 0.1.0

First release: event tracking, sessions, page views, tracking consent and web push.
