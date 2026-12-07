export interface QuotaSnapshot {
  readonly teacherUsed: number;
  readonly teacherLimit: number | null;
  readonly workspaceUsed: number;
  readonly workspaceLimit: number | null;
}

export function aiQuotaExhausted(quota: QuotaSnapshot): boolean {
  return (quota.teacherLimit !== null && quota.teacherUsed >= quota.teacherLimit) ||
    (quota.workspaceLimit !== null && quota.workspaceUsed >= quota.workspaceLimit);
}
