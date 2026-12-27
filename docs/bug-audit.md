# Cloudflared Tunnel GUI: bugs and proposed fixes

Reviewed version 1.2.0 at `9510ece` on 2026-12-26. All findings are open. The fixes and regression checks below are proposals, not changes to the application.

| Priority | Findings | Main risk |
| --- | --- | --- |
| Critical | 01–04 | Lost configuration, DNS outages, or unintended starts and stops |
| High | 05–11 | Broken discovery, process controls, sharing, or backup recovery |
| Medium | 12–15 | Incorrect status, incomplete cleanup, or silent failures |

**Evidence:** Six failures were reproduced in isolated probes using the application code with temporary files and simulated dependencies. Nine findings come from tracing the source. The probes did not operate real Windows services or Cloudflare resources. The Electron UI was not tested interactively.

## Critical

### 01. Creating a local tunnel can overwrite an existing YAML file

**Reproduced.** With an existing `config.yml` in a temporary config directory, creating a tunnel named `config` replaced the original contents after simulated CLI success. The atomic writer replaces existing destinations; it does not prevent collisions.

**Proposed fix:** Check for a name collision before calling the CLI. Use an exclusive create operation for new configurations, leaving ordinary saves unchanged. If another file appears after the check, preserve it and report the created tunnel ID and recovery steps.

**Regression check:** Test both an existing file and a collision during CLI execution. The original bytes must survive; an up-front conflict must not invoke the CLI.

Source: `src/main/config/LocalConfigStore.ts:323–339`, `src/main/util/atomicWrite.ts:18`.

### 02. Failed tunnel deletion can take hostnames offline

**Reproduced.** The simulated API recorded DNS deletion before rejecting tunnel deletion. Both remote and API-backed local deletion follow this order. The tunnel can remain while its CNAME records are gone.

**Proposed fix:** Identify the matching records without changing them. Confirm tunnel deletion before removing DNS records. Recheck each record still targets the deleted tunnel. Report partial cleanup and retain enough information to retry without deleting the tunnel again.

**Regression check:** Reject deletion for a tunnel with an active connector and assert zero DNS writes. Then simulate a successful deletion followed by a DNS failure and verify that retry handles only outstanding records.

Source: `src/main/ipc/registerCommands.ts:662–687,715–717,734–753`.

### 03. Concurrent starts can leave an unmanaged connector running

**Reproduced.** Two concurrent starts for one tunnel spawned two simulated children. `stopAll()` stopped only the second. Both calls passed the running check before either registered a child.

**Proposed fix:** Reserve the tunnel ID before the first asynchronous operation. Serialize starts, stops, and automatic restarts per ID. Release reservations on failure and ignore callbacks from superseded children. A stop during startup must cancel or await that start.

**Regression check:** Delay binary lookup, start twice, then stop. Assert one spawn, no live child, no poll timer, and no stored PID. Repeat with a stop while startup is pending.

Source: `src/main/process/ProcessSupervisor.ts:167–240,351–395,398–433`.

### 04. A button labeled Start can stop a running Windows service

**Code review.** The card renders from app-process status, but the click handler checks Windows service state. With a running service and no app process, the card can say **Stopped / Start** while clicking it sends a stop request.

**Proposed fix:** Derive the displayed status, button label, pending state, and command from one shared decision. For service mode, use the matching service and disable controls while its state is unknown or changing. Send an explicit start or stop command rather than recalculating a toggle on click.

**Regression check:** Render a running service with no app status. Expect **Running / Stop**, one stop request on click, and a disabled button until the operation settles. Repeat for a stopped service.

Source: `src/renderer/src/pages/TunnelsPage.tsx:143–168,262–267,344–364`.

## High

### 05. Refresh can switch a local Windows service back to app mode

**Reproduced.** Parsing a local service command recovered its config path but no Cloudflare tunnel ID. Discovery skipped the service, then the YAML candidate changed the registered tunnel to `app` mode.

**Proposed fix:** Carry the normalized config path through service discovery and match it against scanned YAML or the existing service name. Preserve a known service binding when discovery is inconclusive. Only switch modes after a confirmed removal or explicit user action.

**Regression check:** Import an installed local service with a quoted config path but no inline ID. Refresh twice and verify one registry entry, the original service name, and `service` mode.

Source: `src/main/services/ServiceManager.ts:194–201,579–600`, `src/main/import/ImportService.ts:47–81,109–118`.

### 06. Quick Share can remain stuck after startup fails

**Reproduced.** With cloudflared unavailable, startup failed but one quick tunnel survived a settings reload. Quick Share selects the first saved quick tunnel and assumes it is starting when status is absent.

**Proposed fix:** Roll back the new entry on failed startup after safely stopping any partially started child. Reconcile old quick entries with actual processes at launch. Keep recent targets separate from active sessions and show the error with a retry action.

**Regression check:** Simulate a missing binary, reload settings, and verify there is no active share or endless URL spinner. A retry must create exactly one session.

Source: `src/main/ipc/registerCommands.ts:134–164`, `src/renderer/src/pages/QuickSharePage.tsx:40–43,176–181`.

### 07. One local tunnel without a YAML file can abort refresh

**Reproduced.** An API-discovered local tunnel without a matching file failed validation with `Invalid app state`. A valid remote tunnel later in the same batch was not imported. Startup also suppresses the import error.

**Proposed fix:** Validate candidates individually. Skip local entries without a usable config path, report them as requiring a local file, and continue importing valid entries. Keep the persisted schema strict and distinguish invalid candidates from storage failures.

**Regression check:** Import an API-only local tunnel followed by a valid remote tunnel. Verify the remote entry appears, the missing file is reported, and adding that file allows a later refresh to import the local entry.

Source: `src/main/import/ImportService.ts:87–133`, `src/shared/schemas.ts:41–48`, `src/main/index.ts:189`.

### 08. Degraded app tunnels cannot be stopped from the dashboard or tray

**Code review.** A live child can become `degraded` after repeated readiness failures. Both controls offer Start instead of Stop. The supervisor rejects the duplicate start, and the tray suppresses the error.

**Proposed fix:** Separate process ownership from connection health. Offer Stop for a live degraded child, display its health reason, and use the same rule in both controls. Surface rejected actions.

**Regression check:** Keep a child alive with failing readiness checks beyond 30 seconds. Verify both controls issue Stop, not Start, and the child exits.

Source: `src/main/process/ProcessSupervisor.ts:168–174,323–341`, `src/main/tray/TrayController.ts:72–82`, `src/renderer/src/pages/TunnelsPage.tsx:148–163,263–264`.

### 09. Tray controls bypass Windows service management

**Code review.** The tray uses only supervisor statuses and calls the supervisor directly. Selecting a service-managed tunnel can therefore launch another app connector rather than control the installed service.

**Proposed fix:** Route tray and dashboard actions through the same main-process command handlers, including the existing duplicate-connector checks. Populate tray state from service discovery and disable ambiguous actions until the service is identified.

**Regression check:** Toggle a running and a stopped service from the tray. Verify the corresponding service command is called and no app child is spawned.

Source: `src/main/index.ts:258–269`, `src/main/tray/TrayController.ts:63–83`, `src/main/ipc/registerCommands.ts:100–126,772–785`.

### 10. A failed Windows stop can be reported as successful

**Code review.** The Windows `taskkill` callback ignores errors. The supervisor then clears PID tracking and reports `stopped` even if the child remains alive.

**Proposed fix:** Check the termination result and confirm the tracked child exited. Treat an already-exited child as success. If it remains alive, retain process tracking, restore monitoring, and show a retryable error instead of reporting success.

**Regression check:** Simulate access denied with a live child, then retry successfully. Verify the PID remains tracked after failure and is removed only after confirmed exit.

Source: `src/main/process/ProcessSupervisor.ts:30–35,398–426`.

### 11. Unsaved editor content can undo a backup restore

**Code review.** Edit a rule or raw YAML, then restore a backup. The local draft still takes precedence over the restored configuration. Saving can write the pre-restore draft back to disk.

**Proposed fix:** Ask before discarding unsaved edits. After a successful restore, clear the draft, reload the restored file, and disable Save until the editor shows that version. Preserve the draft if restoration fails.

**Regression check:** Edit, restore, and immediately save. Verify both editor views and the file contain the backup contents. Also verify that a failed restore preserves edits.

Source: `src/renderer/src/components/IngressEditorDialog.tsx:54–55,156,171–178`.

## Medium

### 12. Page navigation loses the current tunnel status

**Code review.** Each status hook starts empty and listens only for new events. Returning to a page can briefly show the wrong state. A terminal status such as `crashed` may never be replayed.

**Proposed fix:** Keep a shared status cache above page navigation. Subscribe before fetching an initial supervisor snapshot and ensure older snapshot data cannot overwrite newer events.

**Regression check:** Navigate away and back with a connected tunnel and a crashed tunnel. Both must retain their status without another event.

Source: `src/renderer/src/lib/api.ts:97–113`, `src/main/process/ProcessSupervisor.ts:110–115`.

### 13. Hostname removal can leave a stale DNS record

**Code review.** Deletion takes the first zone suffix match. If `foo.com` precedes `myfoo.com`, `app.myfoo.com` can select `foo.com`. The backend searches only that zone when given its ID, leaving the real DNS record behind.

**Proposed fix:** Reuse `findZoneForHostname` for exact or dot-boundary matching and prefer the longest valid zone. Report incomplete DNS cleanup separately from successful ingress removal.

**Regression check:** Test overlapping suffixes and nested zones in both orders. Verify only the record in the intended zone pointing to the target tunnel is removed.

Source: `src/renderer/src/components/RemoteHostnamesDialog.tsx:359–369`, `src/renderer/src/lib/remoteHostnames.ts:33–40`, `src/main/ipc/registerCommands.ts:610–636`.

### 14. Failed service discovery looks like an empty installation

**Code review.** PowerShell failures and malformed output can return an empty list. The app cannot distinguish a failed query from a successful query with no installed services. Refresh can then make incorrect mode decisions.

**Proposed fix:** Return an explicit discovery error. Keep last-known service bindings, mark state as stale, provide Retry, and block operations that require a verified absence of competing services.

**Regression check:** Compare a timeout, malformed JSON, and a successful empty result. Only the last should display no installed services.

Source: `src/main/services/ServiceManager.ts:554–565,604–605`, `src/main/import/ImportService.ts:47–63,109–118`.

### 15. Quitting does not wait for tunnel cleanup

**Code review.** The Electron `before-quit` handler starts asynchronous `stopAll()` without awaiting it. Because stops run sequentially, Electron may exit before later app-managed children are stopped or their state is saved.

**Proposed fix:** Defer the first quit event, block new starts, and run a single bounded cleanup operation. Resume quitting through a re-entry guard. Preserve recovery information for unconfirmed exits and leave Windows services alone. Verify updater restarts follow the same lifecycle.

**Regression check:** Quit with multiple delayed child exits, repeat Quit during cleanup, and simulate one failed stop. Confirm every child receives a stop attempt and the application does not hang or quit recursively.

Source: `src/main/index.ts:292–297`, `src/main/process/ProcessSupervisor.ts:428–433`.

## Verification and rollout

Baseline before fixes: 371 Vitest tests and 9 script tests passed. Both TypeScript checks and the production build passed. ESLint reported 0 errors and 17,060 warnings, including widespread CRLF formatting warnings. These results do not cover all failure paths above.

1. Protect configuration and DNS first (01–02). Test with temporary files and a simulated API, never production DNS.
2. Fix process ownership and shutdown together (03, 08, 10, 15). Verify no child survives an acknowledged stop.
3. Unify Windows service discovery, status, and controls (04, 05, 09, 12, 14). Verify dashboard and tray behavior on an isolated Windows installation.
4. Cover Quick Share, import, backup restore, and hostname cleanup (06, 07, 11, 13). Repeat the failure cases and confirm recovery without restarting the app.
5. Run `npm test`, `npm run test:scripts`, `npm run lint -- --no-cache`, and `npm run build`. Before release, exercise the packaged Electron application with disposable tunnels and a test zone.
