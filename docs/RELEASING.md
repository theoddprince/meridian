# Releasing Meridian SQL

A release is a git tag. Pushing `v1.2.0` (it must match `apps/desktop/package.json`) runs
`.github/workflows/release.yml` on Windows and macOS. That workflow tests and builds, signs where
credentials are configured, and uploads the installers to a draft GitHub release. Once both platforms
have uploaded, it publishes the release with the notes in `docs/releases/<tag>.md` (write them before
tagging). Only published releases reach the auto-updater, so a failed build never ships half a release.
To review each draft by hand instead, set the repository variable `RELEASE_KEEP_DRAFT` to `true`.

```bash
npm version 1.2.0 -w @meridian/desktop   # bump the app version
git commit -am "Release 1.2.0" && git tag v1.2.0 && git push --follow-tags
```

Every service below is optional. Each one switches on only when its settings are present. Without
any of them you get unsigned installers, no license check (the "disabled" state), and no crash
reporting.

## Repository settings (Settings → Secrets and variables → Actions)

| What                                    | Kind     | Name                                                        | Notes                                                                                     |
| --------------------------------------- | -------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Windows signing (Azure Trusted Signing) | secret   | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | A service principal with the _Trusted Signing Certificate Profile Signer_ role.           |
|                                         | variable | `AZURE_SIGNING_ENDPOINT`                                    | For example `https://weu.codesigning.azure.net`.                                          |
|                                         | variable | `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE`            | The Trusted Signing account name and the certificate profile name.                        |
|                                         | variable | `AZURE_SIGNING_PUBLISHER`                                   | Must equal the certificate's subject CN. The updater checks updates against it.           |
| macOS signing                           | secret   | `MAC_CERT_P12_BASE64`, `MAC_CERT_PASSWORD`                  | A _Developer ID Application_ certificate exported as .p12, then base64-encoded.           |
| macOS notarization                      | secret   | `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`  | An App Store Connect API key (the .p8 file's text, its key id, and the issuer id).        |
| Licensing (Keygen)                      | variable | `KEYGEN_ACCOUNT`, `KEYGEN_PUBLIC_KEY`                       | The account id and its Ed25519 public key (hex), both from the Keygen dashboard settings. |
| Crash reports (Sentry)                  | variable | `SENTRY_DSN`                                                | The project's DSN. It is public by design and ends up inside the app.                     |

Local builds read the same names from the environment: `npm run dist` after exporting them. The
build-time values for the app itself are `MAIN_VITE_KEYGEN_ACCOUNT`, `MAIN_VITE_KEYGEN_PUBLIC_KEY`
and `MAIN_VITE_SENTRY_DSN`.

## Keygen setup

1. Create a product and a policy:
   - authentication strategy `LICENSE`, so the app authenticates with the key itself;
   - machine limit: the number of computers per license;
   - signing scheme `ED25519_SIGN`.
2. Licenses you create for that policy are the keys customers enter in **Help → License**.
3. App behaviour:
   - It validates online at start-up and every 12 hours.
   - It checks out a machine file valid for 14 days, so it keeps working offline for up to 14 days.
   - A key that is suspended, expired, revoked or deactivated stops working at the next online check.
4. The 14-day trial is counted on the computer. Its start date is stored in `license.json` in the
   app data folder. Setting the clock back does not extend it.

## What the release contains

**Windows:**

- One NSIS installer per architecture (x64, arm64), plus a combined one.
- `latest.yml` and `.blockmap` files for the updater.
- The installer shows the EULA, and the user can choose the install folder.

**macOS:**

- A universal DMG for first installs.
- A universal ZIP plus `latest-mac.yml`, which the updater uses.
- Built with hardened runtime and the entitlements in `apps/desktop/build/entitlements.mac.plist`.
- Updates on macOS require a signed app.

**Both:**

- The app's security fuses are set: it cannot run as Node, `NODE_OPTIONS` and `--inspect` are
  ignored, and only the bundled, integrity-checked `app.asar` loads.
- `resources/legal` contains the EULA, the privacy notice and the third-party notices.
- `npm run build` regenerates the third-party notices from the shipped dependencies. It fails when a
  copyleft licence appears.

There is no MSI package. `electron-updater` only updates NSIS installs, so an MSI install could not
update itself. Add an MSI target only if customers need it for managed deployment, and give that
build updates through their own deployment tooling.

## Before the first public release

- Have the EULA (`apps/desktop/resources/legal/EULA.txt`) and the privacy notice reviewed by a
  lawyer. Both are drafts and name no legal entity.
- Clear the name. See [TRADEMARK.md](TRADEMARK.md).
- Point `PURCHASE_URL` in `apps/desktop/src/renderer/src/app/ReleaseDialogs.tsx` at the real store.
