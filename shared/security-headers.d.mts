/**
 * Types for the shared security header policy.
 *
 * The implementation is plain JavaScript so that the Node build script and the
 * TypeScript Worker can both import the same definition without a build step.
 */
export declare function securityHeaders(
  supabaseUrl: string | undefined,
  isProduction: boolean,
): Record<string, string>;

export declare function renderHeadersFile(
  supabaseUrl: string | undefined,
  isProduction: boolean,
): string;

/**
 * Why a generated `_headers` file must not ship, or null if it is fine.
 *
 * Declared here so the build script and the tests share one definition of
 * "safe to deploy" — see the implementation for the outage that prompted it.
 */
export declare function headersFileProblem(contents: string): string | null;
