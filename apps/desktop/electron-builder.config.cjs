// Packaging for Windows (NSIS) and macOS (DMG + ZIP), with code signing and notarization switched on
// only when their credentials are present in the environment (see docs/RELEASING.md). Unsigned builds
// (local and CI pull requests) need nothing.
const env = process.env

/** Azure Trusted Signing: the service principal plus the signing account details. */
const azure =
  env.AZURE_TENANT_ID && env.AZURE_CLIENT_ID && env.AZURE_CLIENT_SECRET && env.AZURE_SIGNING_ACCOUNT
    ? {
        publisherName: env.AZURE_SIGNING_PUBLISHER,
        endpoint: env.AZURE_SIGNING_ENDPOINT,
        codeSigningAccountName: env.AZURE_SIGNING_ACCOUNT,
        certificateProfileName: env.AZURE_SIGNING_PROFILE
      }
    : undefined

/** A Developer ID Application certificate (CSC_LINK + CSC_KEY_PASSWORD) signs; an App Store Connect API key notarizes. */
const macSigned = Boolean(env.CSC_LINK)
const macNotarized = macSigned && Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER)

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.meridiansql.desktop',
  productName: 'Meridian SQL',
  copyright: 'Copyright © 2026 Meridian SQL',
  directories: { output: 'release/${version}', buildResources: 'build' },
  files: ['out/**', 'package.json'],
  extraResources: [{ from: 'resources/legal', to: 'legal' }],
  asar: true,
  // Every driver is pure JavaScript (oracledb thin mode, node:sqlite), so nothing needs compiling.
  npmRebuild: false,
  // Updates are served from GitHub Releases; the release workflow publishes drafts for review.
  publish: [{ provider: 'github', owner: 'theoddprince', repo: 'meridian', releaseType: 'draft' }],
  // Hardening: the packaged app cannot be run as plain Node, ignores NODE_OPTIONS and --inspect,
  // and loads only its own verified app.asar.
  electronFuses: {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    // Flipping fuses breaks Electron's ad-hoc signature, and Apple Silicon refuses to run unsigned code.
    // A Developer ID signature replaces it; without one, re-apply an ad-hoc signature.
    resetAdHocDarwinSignature: !macSigned
  },
  win: {
    target: [{ target: 'nsis', arch: ['x64', 'arm64'] }],
    artifactName: 'Meridian-SQL-${version}-win-${arch}.${ext}',
    azureSignOptions: azure,
    // Updates must carry the same publisher signature as the installed app.
    verifyUpdateCodeSignature: Boolean(azure)
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    license: 'resources/legal/EULA.txt'
  },
  mac: {
    category: 'public.app-category.developer-tools',
    // The ZIP is what the updater downloads; the DMG is for first installs.
    target: [
      { target: 'dmg', arch: ['universal'] },
      { target: 'zip', arch: ['universal'] }
    ],
    artifactName: 'Meridian-SQL-${version}-mac-${arch}.${ext}',
    // A universal app merges the x64 and arm64 builds, and refuses native files that are the same in
    // both. These come from npm as one binary for every arch (oracledb's prebuilds; ssh2's optional
    // addons compiled on the build machine). All are optional at runtime: oracledb loads its binary
    // only in thick mode, and ssh2 falls back to JavaScript. So keep one copy as it is.
    x64ArchFiles: '**/node_modules/{oracledb,ssh2,cpu-features}/**/*.node',
    hardenedRuntime: true,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    // null: no signing at all (rather than a failing search for an identity) when there is no certificate.
    identity: macSigned ? undefined : null,
    notarize: macNotarized
  }
}
