/** Build-time configuration, from MAIN_VITE_* environment variables when the app is built. */
interface ImportMetaEnv {
  /** Keygen account id; licensing is off in builds without it. */
  readonly MAIN_VITE_KEYGEN_ACCOUNT?: string
  /** The Keygen account's Ed25519 public key (hex). */
  readonly MAIN_VITE_KEYGEN_PUBLIC_KEY?: string
  /** Sentry DSN; crash reporting cannot be turned on in builds without it. */
  readonly MAIN_VITE_SENTRY_DSN?: string
}
