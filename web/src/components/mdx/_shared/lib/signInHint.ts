/**
 * The hint AwsAuth, AzureAuth and GoogleAuth show above their sign-in form, ahead of
 * "Check again". GitAuth writes its own, which names its CLI's login command
 * and gives the same sign-in-failed hint.
 *
 * - `invalidDetected`: detection found credentials that don't validate (the
 *   warning above the form says which).
 * - `nothingDetected`: detection found no credentials at all.
 * - `signInFailed`: the last sign-in failed (the error above the form says
 *   why: rejected credentials, a timeout, an unreachable server), so whatever
 *   detection found, it says nothing was found.
 *
 * None is set after the user turned detected credentials down, chose
 * Re-authenticate, or pressed Check again (each resets the sign-in status):
 * they are on the form to use other credentials.
 */
export function signInHint({
  invalidDetected,
  nothingDetected,
  signInFailed,
}: {
  invalidDetected: boolean
  nothingDetected: boolean
  signInFailed: boolean
}): string {
  if (signInFailed) return "Sign-in failed. Fix what the error above says, or sign in again below."
  if (invalidDetected) return "Fix the credentials, or sign in below."
  if (nothingDetected) return "No existing credentials found. Sign in below."
  return "Sign in below with different credentials."
}
