/**
 * Types for the shared table list.
 *
 * `tables.mjs` is plain JavaScript because the operational scripts are run
 * directly by Node with no build step. This declaration lets the TypeScript
 * round-trip test import the same list the scripts use, so the test and the
 * backup cannot disagree about which tables exist.
 */
export declare const TABLES: readonly string[];
export declare const EPHEMERAL_TABLES: readonly string[];
