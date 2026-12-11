/** Putting an approved quiz in the school library (PRD T16). */

import type { Get } from './class-mode-sources.js';

type Post = (path: string, body: unknown) => Promise<unknown>;

export async function publishQuiz(
  { get, post }: { readonly get: Get; readonly post: Post },
  quizId: string,
  title: string,
): Promise<string> {
  // The route adds an entry every time it is called, so look first.
  const { resources } = await get<{ resources: { quiz_id: string | null }[] }>(
    '/api/resources?scope=mine&limit=100',
  );
  if (resources.some((entry) => entry.quiz_id === quizId)) {
    return 'This quiz is already in the library. Share it from Resources.';
  }
  await post('/api/resources/publish', {
    kind: 'quiz',
    id: quizId,
    title: title.trim() || 'Untitled quiz',
  });
  return 'Published. Share it with the school from Resources.';
}
