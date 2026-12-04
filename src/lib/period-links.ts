import type { ResolvedPeriod } from '../../shared/day.js';

export function assistantPathForPeriod(period: ResolvedPeriod): string {
  const query = new URLSearchParams({
    subject: period.subjectId,
    class: period.classId,
    period: period.key,
    date: period.date,
  });
  return `/assistant?${query}`;
}
