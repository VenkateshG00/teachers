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
  'resources',
  'resource_shares',
  'attachments',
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
