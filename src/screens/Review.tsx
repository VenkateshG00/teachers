/**
 * The weekly review.
 *
 * Every figure shows its denominator and every suggestion names the evidence it
 * came from, because the brief requires suggestions to be linked to the class logs
 * or quiz aggregates that support them, and forbids unsupported scores about
 * teaching ability. Nothing on this screen rates the teacher.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, downloadBlob } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { Badge, Button, Callout, Card, EmptyState, SkeletonLines } from '../components/ui.js';
import { addDays, startOfWeek, todayInZone } from '../../shared/time.js';

interface ReviewResponse {
  range: { from: string; to: string };
  coverage: { subjectId: string; taught: number; total: number }[];
  quizResults: {
    id: string; quiz_id: string; class_id: string; taken_on: string;
    present_count: number; average_percent: number | null;
  }[];
  logCount: number;
  suggestions: {
    kind: string;
    topicId: string | null;
    classId: string | null;
    reason: string;
    evidence: { type: string; id: string }[];
  }[];
  hasData: boolean;
}

export function ReviewScreen(): ReactNode {
  const { config } = useAppState();
  const timezone = config?.timezone ?? 'Asia/Kolkata';

  const [anchor, setAnchor] = useState(() => todayInZone(timezone));
  const [data, setData] = useState<ReviewResponse | null>(null);
  const [subjects, setSubjects] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [converting, setConverting] = useState<string | null>(null);
  const [resolving, setResolving] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const from = startOfWeek(anchor);
  const to = addDays(from, 6);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [review, subjectList] = await Promise.all([
        api.get<ReviewResponse>(`/api/review?from=${from}&to=${to}`),
        api.get<{ subjects: { id: string; name: string }[] }>('/api/subjects'),
      ]);
      setData(review);
      setSubjects(Object.fromEntries(subjectList.subjects.map((s) => [s.id, s.name])));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load the review.');
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Close a carry-forward, then reload so the list reflects it. */

  const resolveCarryForward = async (id: string): Promise<void> => {

    setResolving(id);

    try {

      await api.patch(`/api/carry-forward/${id}`, { resolved: true });

      await load();

    } catch (caught) {

      setError(caught instanceof Error ? caught.message : 'Could not update that.');

    } finally {

      setResolving(null);

    }

  };


  const convertToTask = async (reason: string): Promise<void> => {
    setConverting(reason);
    try {
      await api.post('/api/tasks', {
        title: `Revision: ${reason.slice(0, 150)}`,
        category: 'follow_up',
        dueDate: addDays(todayInZone(timezone), 7),
        classId: null,
        lessonId: null,
        notes: 'Created from the weekly review.',
      });
      setNotice('Added to your tasks.');
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : 'Could not create the task.');
    } finally {
      setConverting(null);
    }
  };

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Review</h1>
          <p className="text-muted">
            {from} to {to}
          </p>
        </div>
        <div className="row-wrap no-print">
          <Button size="sm" onClick={() => setAnchor(addDays(from, -7))}>
            ‹ Previous
          </Button>
          <Button size="sm" onClick={() => setAnchor(todayInZone(timezone))}>
            This week
          </Button>
          <Button size="sm" onClick={() => setAnchor(addDays(from, 7))}>
            Next ›
          </Button>
        </div>
      </div>

      <Button
        size="sm"
        variant="ghost"
        onClick={() =>
          void api
            .blob(`/api/exports/results?from=${from}&to=${to}`)
            .then((blob) => downloadBlob(blob, `results-${from}-to-${to}.csv`))
        }
      >
        Export results as CSV
      </Button>

      {error ? <Callout tone="danger">{error}</Callout> : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}

      {loading ? (
        <Card>
          <SkeletonLines count={5} />
        </Card>
      ) : !data?.hasData ? (
        <EmptyState
          title="No data for this week yet"
          body="Once you record what you taught and any class results, this page shows syllabus coverage, recurring mistakes, and what is worth revisiting — each one linked to the record it came from."
          action={<span className="text-sm text-muted">Record a class log after your next lesson.</span>}
        />
      ) : (
        <>
          <Card title="Syllabus coverage">
            {data.coverage.length === 0 ? (
              <p className="text-muted">No syllabus topics have been added yet.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Subject</th>
                    <th scope="col">Taught</th>
                    <th scope="col">Of total</th>
                  </tr>
                </thead>
                <tbody>
                  {data.coverage.map((row) => (
                    <tr key={row.subjectId}>
                      <td>{subjects[row.subjectId] ?? 'Subject'}</td>
                      {/* Both numbers are shown. A bare percentage would hide a
                          "3 of 4" that reads very differently from "30 of 40". */}
                      <td>{row.taught}</td>
                      <td>{row.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <Card title="Class results">
            {data.quizResults.length === 0 ? (
              <p className="text-muted">No quiz results recorded this week.</p>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Pupils present</th>
                    <th scope="col">Class average</th>
                  </tr>
                </thead>
                <tbody>
                  {data.quizResults.map((result) => (
                    <tr key={result.id}>
                      <td>{result.taken_on}</td>
                      <td>{result.present_count}</td>
                      <td>
                        {result.average_percent === null ? (
                          <span className="text-muted">Not recorded</span>
                        ) : (
                          `${result.average_percent}%`
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <Card title="Worth revisiting">
            {data.suggestions.length === 0 ? (
              <p className="text-muted">
                Nothing stands out from this week's logs and results.
              </p>
            ) : (
              <div className="stack">
                {data.suggestions.map((suggestion, index) => (
                  <div key={index} className="card">
                    <div className="row-between">
                      <Badge tone={suggestion.kind === 'low_quiz_average' ? 'warning' : 'info'}>
                        {suggestion.kind.replace(/_/g, ' ')}
                      </Badge>
                      <div className="row">
                        {/*
                          A carried-forward topic is the one suggestion a
                          teacher can actually finish, so it gets the action
                          that finishes it. Without this, `resolved_at` was
                          never written by anything and the list grew for the
                          life of the workspace — which teaches a teacher to
                          stop reading the section.

                          The id comes from the suggestion's own evidence, so
                          the button acts on the record the text is about.
                        */}
                        {suggestion.kind === 'carried_forward' &&
                        suggestion.evidence[0]?.type === 'carry_forward' ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            loading={resolving === suggestion.evidence[0].id}
                            onClick={() => void resolveCarryForward(suggestion.evidence[0]!.id)}
                          >
                            Mark taught
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={converting === suggestion.reason}
                          onClick={() => void convertToTask(suggestion.reason)}
                        >
                          Make a task
                        </Button>
                      </div>
                    </div>
                    <p>{suggestion.reason}</p>
                    {/* The evidence is named, so a teacher can check the claim. */}
                    <p className="text-sm text-muted">
                      Based on {suggestion.evidence.length}{' '}
                      {suggestion.evidence[0]?.type.replace(/_/g, ' ') ?? 'record'}
                      {suggestion.evidence.length === 1 ? '' : 's'}.
                    </p>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
