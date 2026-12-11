/** What a failed restore left behind. Accounts are outside the table transaction. */
export function describeFailure({ reason, accountAttempts, tablesRestored }) {
  const lines = [`Restore failed: ${reason}`];
  lines.push(
    tablesRestored
      ? 'The tables WERE restored; the failure came afterwards.'
      : 'The table restore did not happen or was rolled back.',
  );
  if (accountAttempts > 0) {
    lines.push(
      `Creation was requested for ${accountAttempts} sign-in account(s). Any that were created remain, ` +
        'and creating them writes profile rows and can claim pending invitations, so the target HAS changed.',
      'Running the restore again reuses the accounts.',
    );
  }
  return lines.join('\n');
}
