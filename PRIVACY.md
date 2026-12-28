# Privacy — Magpie

Magpie is local-first. It has no server, no analytics, no telemetry and no account.

## What it stores

All state lives in your own browser profile:

- `chrome.storage.local` — your downloads (job records) and settings (folder, concurrency, live
  caps, optional exact local endpoint exceptions). Survives browser restarts so a finished download
  stays in history.
- `chrome.storage.session` — the per-tab detection list and short-lived bookkeeping (pending
  download handoffs, DNR rule ids). Cleared when the browser closes.
- **OPFS** (Origin Private File System) — the raw bytes of finished and in-progress downloads,
  inside the extension's own origin. Deleted as jobs leave the list and when the retention sweep
  keeps only the newest few.

Nothing is uploaded anywhere. The extension makes network requests only to the media URLs it is
asked to download, and to the pages you visit in order to detect their media.

Magpie does **not** scan local ports, read system proxy configuration, or change VPN/proxy
settings. Local/loopback endpoints without positive media evidence are ignored so VPN/proxy
control APIs are not treated as videos; an exact endpoint can be allowlisted by the user in
Settings.

## Permissions, and why

| Permission | Why it is needed |
|---|---|
| `webRequest` (+ `responseHeaders`) | observe responses to find media URLs and their Content-Type. Read-only; requests are never modified or blocked. |
| `declarativeNetRequestWithHostAccess` | set a **Referer/Origin** header for a media host that requires it, scoped to one job and removed when the job ends. |
| `downloads` | hand a finished, verified file to Chrome's download manager. |
| `storage`, `unlimitedStorage` | job records and settings; large OPFS files. |
| `tabs`, `scripting`, `activeTab` (not used) | re-run detection in a tab and follow the active tab in the side panel. |
| `offscreen` | run the download engine in a document that outlives the panel and the worker. |
| `sidePanel` | the interface itself. |
| `contextMenus` | a right-click shortcut to open the panel. |
| `host_permissions: <all_urls>` | media can be on any site, and detection runs where you are. |

No web-accessible resources are exposed to web pages; the bundled libraries are used only from
extension pages.

## Removing your data

- Delete individual downloads (and "Clear finished") to drop their files.
- Removing the extension from `chrome://extensions` erases its storage and OPFS data entirely.

## Contact

Built by [Nerdy Prince](https://github.com/Nerdy-Prince) · [@Nerdy_Prince1](https://x.com/Nerdy_Prince1).
