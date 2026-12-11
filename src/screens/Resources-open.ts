/** Where "Open" goes for a library entry. A link has its own "Open link". */
export function openPathFor(resource: {
  readonly lesson_id: string | null;
  readonly quiz_id: string | null;
}): string | null {
  if (resource.lesson_id) return `/lessons/${resource.lesson_id}`;
  return resource.quiz_id ? `/quizzes/${resource.quiz_id}` : null;
}
