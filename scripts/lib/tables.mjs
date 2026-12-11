/**
 * The tables a backup covers, in dependency order.
 *
 * Kept in its own module with no side effects so that `backup.mjs`,
 * `restore.mjs` and the round-trip test all read the SAME list. The test
 * asserts that every durable table appears here, which is what stops a newly
 * added table from quietly being left out of backups until someone needs one.
 *
 * ORDER IS LOAD-BEARING: a restore inserts in this order and clears in reverse,
 * so a child must never appear before its parent.
 */
export const TABLES = [
  'workspaces',
  'profiles',
  'memberships',
  /*
   * Durable, and backed up, with one caveat worth knowing before a restore.
   *
   * The rows hold a teacher's own provider key sealed under AI_KEY_SECRET,
   * which lives in the Worker and is NOT in any backup. Restoring into the
   * same deployment restores working keys. Restoring into a DIFFERENT one --
   * a throwaway project for a restore drill, say -- restores ciphertext that
   * cannot be opened, and each teacher simply pastes their key again. That is
   * the correct outcome: a backup file should not be a way to lift forty
   * teachers' credentials out of one deployment and into another.
   *
   * After `memberships` because the row references the member who owns it.
   */
  'teacher_ai_keys',
  'subjects',
  'classes',
  'terms',
  'syllabus_topics',
  'schedule_slots',
  'period_exceptions',
  'calendar_days',
  'extra_periods',
  'carry_forwards',
  'lessons',
  'quizzes',
  'quiz_results',
  'quiz_question_results',
  'class_logs',
  'tasks',
  'quotes',
  // Before `resources`: a file entry there references its attachment (0009).
  'attachments',
  'resources',
  'resource_shares',
  'push_subscriptions',
  'ai_usage',
  'audit_events',
];

/**
 * Deliberately excluded: all are ephemeral and rebuilt by normal operation.
 * `ai_requests` additionally holds cached provider responses that would bloat a
 * backup for no recovery value.
 */
export const EPHEMERAL_TABLES = [
  'ai_requests',
  'rate_limits',
  'import_previews',
  'reminder_runs',
  'schema_migrations',
];
