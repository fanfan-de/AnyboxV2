# Anybox host

`@anybox/host` verifies, installs and updates application packages, owns version selection and usage records, and coordinates startup, shutdown and removal. Each application owns its business logic, migrations, devices, permissions and remote connections. Local imports and the signed online catalog use the same installer.

D1.4 adds the formal installed-role loader and `host-package-activation` alongside the registry and installer. A successful installation remains pending; activation and opening are separate. First activation leaves a new backend disabled. A UI-only application has no simulated backend or background target. Existing Products targets and browser workspace positions survive a controlled role restart.

The host starts with no bundled applications. `@anybox/distribution` supplies the legacy composition and its [offline desktop migration](../../docs/unified-application-host-migration.md). The host can serve local web clients, run a desktop or manage an installed service without a desktop session.

## Run the minimum host

Build with `npm run build` or stage the host with `npm run artifacts:build -- --out <empty-directory> --host-only`. Use `--bundle-node` for a standalone Unix launcher or `--deb` for the [Linux desktop preview](../../docs/desktop-packaging.md#linux-自包含预览). Otherwise supply the Node or Electron runtime on the target machine. No destination npm installation is required.

```sh
ANYBOX_CLIENT_DATABASE=/absolute/data/client.sqlite \
ANYBOX_APPLICATION_DIRECTORY=/absolute/data/applications \
ANYBOX_APPLICATION_TRUST=/absolute/config/publishers.json \
ANYBOX_HOST_ROLES=client,execution \
ANYBOX_WEB_PORT=3000 \
node packages/host/dist/main.js serve
```

`serve` runs a lifecycle parent with a stable loopback proxy. It opens no Nya root, registry or application database and imports no installed app. Its client child is the sole local package writer. `ANYBOX_HOST_ROLES=client` disables managed execution. `ANYBOX_EXECUTION_DATABASE` sets the legacy execution path. Each named service uses its own data directory.

`ANYBOX_APPLICATION_CONFIG` can select a nonsecret JSON configuration file. The default is `managed-applications.json` in the package management directory, if present.

```json
{
  "schemaVersion": 1,
  "applications": {
    "example-app": {
      "client": { "applicationOwnedOption": "value" },
      "execution": { "applicationOwnedOption": "value" }
    }
  }
}
```

The host passes each role's object to that application's pure registration factory. The application defines its schema, paths and defaults; secrets still belong in its credential provider. No application configuration can choose a bootstrap executable, import path or another application role.

`@anybox/host/desktop/main` uses the same supervisor with the `anybox-app://app` protocol. `ANYBOX_DESKTOP_USER_DATA` selects a profile with `data/client.sqlite` and `applications/`. The renderer receives no proxy or usage secrets. A standalone Node executable supports preparation and independent workers on Unix. Linux preview builds include it. Utility-process-only environments and Windows retain separate limitations. `--host-smoke` requires an isolated profile and tests an empty host.

## Trust and local installation

`ANYBOX_APPLICATION_TRUST` names an external Ed25519 publisher/appId policy. The default trusts no publisher. Uploaded files, URLs, request-supplied public keys and generated example policies cannot grant trust. See the [archive manual](../../docs/modules/package-management/archives.md) for the exact schema.

```text
anybox-host verify <application.anybox-app> --trust <publishers.json>
anybox-host install <file> --directory <root> --trust <policy> --request-id <id>
anybox-host installations --directory <root>
anybox-host operations --directory <root>
anybox-host cancel <install-id> --directory <root>
anybox-host recover <install-id> --action inspect|resume|discard --directory <root> [--trust <policy>]
```

`verify` is read-only. The other commands acquire the same offline single writer and refuse an already managed directory; they do not steal ownership through PID checks or deleted locks. `install` durably accepts metadata before byte consumption, verifies the complete archive, prepares only pure registration descriptors, flushes and atomically commits an immutable directory, then records installed/pending facts. It never opens the application. Explicit recovery proves all historic work has exited and revalidates original bytes; discard never deletes a possibly committed version. See the [installation manual](../../docs/modules/package-management/installation.md).

## Apply installed versions

The shell's “Apply changes” action and lifecycle HTTP API live outside application routes at `/api/client/v1/app-packages`. Status reports registry revision, installations, safe actual role generations, activation progress and manager availability. Prepare, commit, cancel and explicit resume are separate controls. A 202 response confirms an accepted stage; only all-role ready receipts establish completion.

The coordinator freezes Products controls and application Activity guards for every affected process. Every registered browser page, including hidden pages, checks all mounted interfaces. The initiating page rechecks and joins actual `dispose()` exits before commit; peers acknowledge their own disposal. Unsaved drafts, busy applications, uncertain cleanup or disconnected pages retain pending versions. The default upgrade never cancels business work. A stable origin survives child port changes, and pages observe the original operation through reconnect before reloading. Newly installed applications are not opened or inserted into the workspace.

A failed interface cleanup retains its handle and failed promise, including ordinary close, initial activation failure and close during mounting. It cannot be remounted or omitted from later guards. Page registrations survive SSE disconnection; reconnects and acknowledgements use a document-local registration credential. Only an explicit exit after all interface cleanup succeeds unregisters the page. Controlled reload waits for that receipt. A hard refresh or forced close that interrupts cleanup retains an uncertain registration and may require restarting the page coordinator; a new document or a timeout does not prove the old one disposed.

Explicit activation recovery uses the same two-minute preparation timeout. Expiry releases only its temporary guards and preserves the durable recovery intent. Pre-spawn worker failures release their parent locks; once a process exists, actual exit proof is still required.

`createClientHost` / `createMinimumHost` remain embeddable APIs. A composition without a lifecycle manager can install packages and report pending state, but cannot promise process restart or hot replacement. `createClientHost` accepts trusted `applications`, optional capability `providers`, package policy and role hooks; `createExecutionHost` receives an explicit catalog and does not open another registry writer. Every service process owns one Nya root. SQL and directory selection remain optional application capabilities; no shared business layer is created.

Online lifecycle CLI uses the running local manager and never opens a second writer:

```text
anybox-host apply --endpoint http://127.0.0.1:3000 --request-id apply-001 [--app agent --app personal-agent]
anybox-host uninstall <appId> --endpoint http://127.0.0.1:3000 --request-id remove-001
anybox-host activation <id> --endpoint http://127.0.0.1:3000 [--action inspect|resume|cancel]
```

Only an explicit HTTP loopback root origin is accepted; remote hosts, credentials, query/hash, paths and redirects are rejected. Apply prepares and commits once, then only observes the original ID. Inspect is read-only; resume is explicit. Unknown responses, observation timeout or recovery do not become completion and never trigger an automatic repeated mutation.

## Uninstall a local application

In “My applications”, choose “Uninstall <appId>” from the installed package list, or use the online uninstall command above. This removes every nonremoved installed version of that application on this device. No trust policy is needed to read the uninstall target's package; damaged packages remain removable once ownership and exit are proven. Application databases, Models configuration, Vault entries, worker records, project files, images and remote services remain application-owned and are preserved. There is no delete-data option.

Uninstall uses an explicit `kind: remove` batch and nonempty appIds in the same prepare/commit API. All affected role guards and page interfaces participate. After actual page disposal, the coordinator saves existing backend targets as closed through the generic Products port, then replaces roles with plans excluding the removed application. It does not call business cancellation or migration. Other applications retain their targets and workspace positions. Independent workers or service managers still using a package block removal until their actual exit is proven.

A new role reporting ready only advances the batch to reclaiming. The registry pins its original canonical root directory handle and physical identity until controlled work exits. The trusted file adapter compares that private anchor with its captured root and rechecks exclusive usage protection before deleting each fixed identity container; it never follows links into application data. Completion requires every target installation removed and every remove operation completed. Windows currently rejects destructive reclamation when secure directory handles are unavailable; its ledger and UI-only installation remain usable. A changed original root, partial deletion, unsafe paths or failed cleanup retain recovery facts and cannot show uninstall success. Explicit `activation <id> --action resume` rechecks ownership and retries the original batch; reads never replay deletion. Once completed, every browser page removes only the target app's tabs and route before reloading. A historical uninstall does not clear positions after a subsequent reinstall, which starts closed and lets the application read its compatible retained data.

## Ownership and compatibility

The registry's v4 domain keeps v1 installation/usage data, v2 file jobs and v3 durable activation batches. It normalizes old batches to kind activate and records explicit remove batches without adding a separate component. `installed`, `selected`, `pending`, actual ready snapshots and Products targets are independent. Before any package import, the loader holds an actual SHARED usage anchor, claims the exact snapshot, checks immutable bytes, external trust, runtime/capability compatibility and resource closure. Complete archives can carry standalone runtime copies; hosted resolution uses canonical public Nya/API/SQL and rejects actually loading private copies or outside fallback. Corruption can quarantine a version; unsupported runtime or policy changes do not become fabricated disk damage.

Packages with `lifecycleVersion: 1` can declare `services` alongside `entries.client` and `entries.execution`. A client runtime can inspect, start, contact and stop its own [named services](../../docs/modules/package-management/activation.md#应用命名的按需服务). The execution factory receives `serviceId` and `dataDirectory`. Each managed instance has one application, one Nya root and its own authentication state. Application business readiness is checked separately.

Use `entries.worker` and `startIndependentWorker(args, signal)` for an independent process. Older `computerWorker` manifests with the supported lifecycle contract retain `startRole`. Only the declared main can launch. Cancelling startup before handoff joins the startup group. After handoff, the worker retains its package usage lock across host shutdown. A version change requires proof of exit. Publish changed bytes under a new version.

Version exit is proven by an EXCLUSIVE anchor and durable credential revocation. Missing, damaged or occupied anchors block reuse/reclamation. The host never infers exit from PID or timeout, restores shared business database backups or automatically replays uncertain operations. Activation recovery is explicit. Cleanup failure preserves the owner and blocks replacement; shutdown drains accepted local work before releasing the writer, without waiting on a restart that requires that writer to close.

New usage and installation-work anchors use format v2 and persist their original physical device/inode identity. Copied replacements, symbolic/hard-link aliases and legacy v1 anchors without an original identity cannot authorize use or reclamation, even if the ledger previously recorded exited. They are not silently adopted or upgraded. The managed host falls back to an empty management client while retaining such uncertain uses; restarting alone does not supply missing original anchor evidence. See the [registry compatibility boundary](../../docs/modules/package-management/registry.md).

## Build and tests

Run `npm run build --workspace @anybox/host` after public dependencies are built; `npm test --workspace @anybox/host` runs package behavior tests. Repository `npm run check` builds dependencies and includes host, application API and integration coverage. Key entries are `package-activation-ledger`, `package-loader`, `package-managed-process`, `package-independent-role`, `package-role-proxy`, page lifecycle, removal ledger/managed process/reclamation, package HTTP/UI and `desktop-managed-utility` tests, plus root `tests/application-shell.test.mjs`.

See the [release plan](../../docs/anybox-distribution-plan.md) for verified platforms and remaining acceptance work. Tests for concurrent startup, authorization boundaries, crashes, updates and removal are in [managed-service.test.mjs](tests/managed-service.test.mjs).

Trusted same-process compositions may supply an existing root to client/execution hosts. The enclosing owner must prepare both sides, dispose the one root, and join their HTTP drains. Execution hosts accept explicit service bindings; these rename real Nya service identities rather than creating a second Context or copying dependency coordination. Independent hosts continue to own their roots.
