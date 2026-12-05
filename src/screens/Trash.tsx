/**
 * The trash: what this teacher threw away, within the retention window.
 *
 * One list across all four kinds rather than a tab per kind. A teacher coming
 * here is looking for one thing they deleted a few minutes ago and does not
 * necessarily remember whether it was the lesson, the quiz attached to it or
 * the library entry that published it -- so making them choose a kind first
 * would be asking the question they came here to answer. The server already
 * returns the four unions ordered newest first (`app_trash_list`), which is
 * also the order that puts "what I just deleted" at the top.
 *
 * The countdown comes from the server, not from `deletedAt` arithmetic here.
 * `GET /api/trash` computes `daysLeft` from one retention number that lives in
 * `app_trash_retention_days()`, and a second copy of that number in the client
 * would be a figure that can disagree with the purge.
 *
 * WHY "DELETE PERMANENTLY" IS DESCRIBED AS IT IS. `POST /api/trash/empty` does
 * not delete anything: it back-dates `deleted_at` so the ordinary 15-minute
 * purge collects the rows together with their storage objects, because no
 * Postgres function can make the HTTP call that removes a file. So the row does
 * leave the teacher's trash at once, and the files genuinely follow a little
 * later. The copy says both, rather than claiming an instant it cannot deliver.
 *
 * This screen is deliberately owner-only and has no "whose trash" control.
 * Migration 0030 narrowed even the Owner's widened read to exclude trashed
 * rows: a trash is the most private thing in the product.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError } from '../lib/api.js';
import { useAppState } from '../lib/app-state.js';
import { useNavigate } from '../lib/router.js';
import {
  Badge, Button, Callout, Card, Dialog, EmptyState, SkeletonLines,
} from '../components/ui.js';
import type { TrashKind } from '../../shared/api.js';
import { formatRelativeDay } from '../lib/format.js';
import { todayInZone, zonedParts } from '../../shared/time.js';

/** Exactly what `GET /api/trash` returns for one row. */
interface TrashItem {
  kind: TrashKind;
  id: string;
  title: string;
  deletedAt: string;
  daysLeft: number;
}

/**
 * The teacher's word for each kind, not the table's.
 *
 * "Library entry" rather than "resource" because that is what the Resources
 * screen calls it, and "Syllabus topic" rather than "topic" because a bare
 * "topic" in a mixed list reads as a lesson heading.
 */
const KIND_LABELS: Record<TrashKind, string> = {
  lesson: 'Lesson',
  quiz: 'Quiz',
  topic: 'Syllabus topic',
  resource: 'Library entry',
};

/** Where a restored item goes back to, so the teacher can go and check. */
const KIND_HOME: Record<TrashKind, string> = {
  lesson: 'My lessons',
  quiz: 'Quizzes',
  topic: 'Syllabus',
  resource: 'Resources',
};

export function TrashScreen(): ReactNode {
  const { config } = useAppState();
  const navigate = useNavigate();
  const timezone = config?.timezone ?? 'Asia/Kolkata';
  const today = todayInZone(timezone);

  const [items, setItems] = useState<TrashItem[]>([]);
  const [retentionDays, setRetentionDays] = useState(7);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Keyed per row, so one row's spinner does not disable the whole list. */
  const [busy, setBusy] = useState<string | null>(null);
  /** An item for one row, 'all' for the whole trash, null when nothing is asked. */
  const [confirming, setConfirming] = useState<TrashItem | 'all' | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.get<{ items: TrashItem[]; retentionDays: number }>('/api/trash');
      setItems(response.items);
      setRetentionDays(response.retentionDays);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not read your trash.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * A 404 from either action is not an error the teacher caused.
   *
   * The server answers `not_found` when the row is already restored, already
   * purged, or never theirs -- it deliberately does not distinguish them. The
   * only two that can happen to one's own trash are the first two, so the
   * message names both and the list is reloaded to show the truth.
   */
  const explain = (caught: unknown, fallback: string): string => {
    if (caught instanceof ApiClientError && caught.code === 'not_found') {
      return 'That is not in your trash any more. It may already have been put back on another device, or its retention window may have run out. The list below is now up to date.';
    }
    return caught instanceof Error ? caught.message : fallback;
  };

  const restore = async (item: TrashItem): Promise<void> => {
    setBusy(`restore:${item.kind}:${item.id}`);
    setActionError(null);
    setNotice(null);
    try {
      await api.post('/api/trash/restore', { kind: item.kind, id: item.id });
      setNotice(
        `“${item.title}” is back, exactly as it was. You will find it under ${KIND_HOME[item.kind]}.`,
      );
    } catch (caught) {
      setActionError(explain(caught, 'Could not put that back.'));
    } finally {
      setBusy(null);
      // Either way: a success removes the row, and a 404 means the row was
      // already wrong.
      await load();
    }
  };

  const empty = async (target: TrashItem | 'all'): Promise<void> => {
    const key = target === 'all' ? 'empty:all' : `empty:${target.kind}:${target.id}`;
    setBusy(key);
    setActionError(null);
    setNotice(null);
    try {
      const response = await api.post<{ emptied: number }>('/api/trash/empty', {
        // Both null means everything. Sent explicitly rather than left out, so
        // the intent is visible in the request as well as here.
        kind: target === 'all' ? null : target.kind,
        id: target === 'all' ? null : target.id,
      });
      setConfirming(null);
      setNotice(
        target === 'all'
          ? `Trash emptied — ${response.emptied} ${response.emptied === 1 ? 'item' : 'items'} removed. Any files attached to them are deleted by the next clean-up, within about fifteen minutes.`
          : `“${target.title}” is gone from your trash. Any files attached to it are deleted by the next clean-up, within about fifteen minutes.`,
      );
    } catch (caught) {
      setActionError(explain(caught, 'Could not empty that.'));
    } finally {
      setBusy(null);
      await load();
    }
  };

  /**
   * The last few days are marked, the rest are not.
   *
   * A teacher who opens this screen once a fortnight needs to see which rows
   * are about to go, and marking all thirty days would mark nothing.
   */
  const countdownTone = (daysLeft: number): 'danger' | 'warning' | 'neutral' => {
    if (daysLeft <= 1) return 'danger';
    if (daysLeft <= 7) return 'warning';
    return 'neutral';
  };

  const countdownLabel = (daysLeft: number): string => {
    if (daysLeft <= 0) return 'Going now';
    return `${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left`;
  };

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Trash</h1>
          <p className="text-muted">
            Lessons, quizzes, syllabus topics and library entries you deleted. They wait here for{' '}
            {retentionDays} days, then they are removed for good. This is your trash only — nobody
            else at the school can see it, not even the principal.
          </p>
        </div>
        {items.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setActionError(null);
              setNotice(null);
              setConfirming('all');
            }}
          >
            Empty the trash
          </Button>
        ) : null}
      </div>

      {actionError ? <Callout tone="danger">{actionError}</Callout> : null}
      {notice ? <Callout tone="success">{notice}</Callout> : null}

      {loading ? (
        <Card>
          <SkeletonLines count={5} />
        </Card>
      ) : error ? (
        <Callout tone="danger">
          <div className="stack-sm">
            <p>{error}</p>
            <p className="text-sm">
              Nothing has been lost — the trash is read from the server, so it is still there when
              the connection is.
            </p>
            <Button size="sm" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        </Callout>
      ) : items.length === 0 ? (
        /*
         * `EmptyState` requires an action precisely so an empty state is never a
         * dead end, and the useful action here is not on this screen: a teacher
         * who found nothing in the trash is looking for a lesson, so send them
         * to the one screen that lists every lesson they have written.
         */
        <EmptyState
          title="Nothing in the trash"
          body={`Deleted lessons, quizzes, topics and library entries wait here for ${retentionDays} days before they are removed for good.`}
          action={<Button onClick={() => navigate('/lessons')}>Go to My lessons</Button>}
        />
      ) : (
        <Card>
          <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
            {items.map((item) => (
              <li
                /*
                 * Keyed on kind and id together. The four kinds are four tables,
                 * so two rows of different kinds could in principle carry the
                 * same id and React would reuse one row's state for the other.
                 */
                key={`${item.kind}:${item.id}`}
                className="row-between"
                style={{ padding: 'var(--space-3) 0', borderBottom: '1px solid var(--c-border)' }}
              >
                <div className="grow">
                  <strong>{item.title}</strong>
                  <br />
                  <span className="text-sm text-muted">
                    {KIND_LABELS[item.kind]}
                    {/* `deletedAt` is a UTC instant and the school day is IST:
                        slicing the string would call 01:00 IST "yesterday". */}
                    {` · deleted ${formatRelativeDay(
                      zonedParts(new Date(item.deletedAt), timezone).date,
                      today,
                    )}`}
                  </span>
                </div>
                <div className="row-wrap">
                  <Badge tone={countdownTone(item.daysLeft)}>
                    {countdownLabel(item.daysLeft)}
                  </Badge>
                  <Button
                    size="sm"
                    loading={busy === `restore:${item.kind}:${item.id}`}
                    onClick={() => void restore(item)}
                  >
                    Restore
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setActionError(null);
                      setNotice(null);
                      setConfirming(item);
                    }}
                  >
                    Delete permanently
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {confirming ? (
        <Dialog
          title={confirming === 'all' ? 'Empty the whole trash?' : 'Delete this permanently?'}
          open
          onClose={() => {
            setConfirming(null);
            setActionError(null);
          }}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirming(null);
                  setActionError(null);
                }}
              >
                Keep it
              </Button>
              <Button
                variant="danger"
                loading={busy === (confirming === 'all' ? 'empty:all' : `empty:${confirming.kind}:${confirming.id}`)}
                onClick={() => void empty(confirming)}
              >
                {confirming === 'all' ? 'Empty the trash' : 'Delete permanently'}
              </Button>
            </>
          }
        >
          {actionError ? <Callout tone="danger">{actionError}</Callout> : null}

          {confirming === 'all' ? (
            <p>
              All {items.length} {items.length === 1 ? 'item' : 'items'} in your trash will be
              removed for good. There is nothing after this — the trash is the last step.
            </p>
          ) : (
            <p>
              <strong>{confirming.title}</strong> will be removed for good, with no way back.
              {confirming.daysLeft > 0
                ? ` Left alone, it would wait here for another ${confirming.daysLeft} ${
                    confirming.daysLeft === 1 ? 'day' : 'days'
                  }.`
                : ''}
            </p>
          )}

          {/*
           * Honest about the one part that is not instant. "Empty" back-dates
           * the row so the ordinary purge collects it along with its files,
           * because Postgres cannot delete from storage itself.
           */}
          <p className="text-sm text-muted">
            {confirming === 'all' ? 'They leave' : 'It leaves'} your trash straight away. Any file
            attachments are deleted from the school's storage by the next clean-up, which runs every
            fifteen minutes — so the space they take is freed shortly afterwards rather than at
            once.
          </p>

          <Callout tone="info">
            If you are not sure, restore it instead. A restored item comes back exactly as it was —
            an archived lesson comes back archived, not as a draft — and you can delete it again
            later.
          </Callout>
        </Dialog>
      ) : null}
    </div>
  );
}
