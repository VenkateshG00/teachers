/**
 * Downloads: what is saved on this device, and how to remove it.
 *
 * The brief asks for an explicit "Ready offline" state and a way to remove a
 * download; both are here. The list reads only the signed-in account's records,
 * so a shared staffroom phone never shows one teacher another's material.
 *
 * With signal, the copies are then checked against the server.
 */

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useAppState, useMe } from '../lib/app-state.js';
import { useNavigate } from '../lib/router.js';
import { api } from '../lib/api.js';
import { reconcileDownloads } from './Downloads-sync.js';
import { Badge, Button, Callout, Card, EmptyState, SkeletonLines } from '../components/ui.js';
import { listDownloads, removeDownload, clearAccount, storageEstimate, isAvailable } from '../lib/offline.js';
import type { OfflineManifestEntry } from '../lib/offline.js';
import { formatBytes } from '../lib/format.js';

export function DownloadsScreen(): ReactNode {
  const { online } = useAppState();
  const me = useMe();
  const navigate = useNavigate();
  const [entries, setEntries] = useState<OfflineManifestEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [storage, setStorage] = useState<{ usage: number; quota: number } | null>(null);
  const [supported, setSupported] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const available = await isAvailable();
      setSupported(available);
      if (available) {
        setEntries(await listDownloads(me.user.id));
        setStorage(await storageEstimate());
      }
    } catch {
      // IndexedDB can still throw after isAvailable() succeeded — eviction, a
      // blocked transaction, a quota failure. Without the finally below this
      // left the skeleton on screen forever and rejected unhandled.
      setNotice('Could not read the downloads on this device. Try reopening the app.');
    } finally {
      setLoading(false);
    }
  }, [me.user.id]);

  useEffect(() => {
    void load();
  }, [load]);

  // The list above is shown at once; this corrects it when the server can be asked.
  useEffect(() => {
    if (!online) return;
    void (async () => {
      const { removed } = await reconcileDownloads(api.get, me.user.id);
      setEntries(await listDownloads(me.user.id));
      if (removed.length > 0) {
        setNotice(
          `Removed from this device, because it is no longer available or approved: ${removed.join(', ')}.`,
        );
      }
    })().catch(() => {
      // Storage is blocked or failing, which `load` reports.
    });
  }, [online, me.user.id]);

  if (!supported) {
    return (
      <div className="stack">
        <h1>Downloads</h1>
        <Callout tone="warning">
          This browser will not let LessonWell store lessons on the device. Private browsing
          usually blocks it. The app still works normally while you have a connection.
        </Callout>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-between">
        <div>
          <h1>Downloads</h1>
          <p className="text-muted">Lessons saved on this device for use without a connection.</p>
        </div>
        {entries.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void clearAccount(me.user.id).then(() => {
                setNotice('All downloads removed from this device.');
                void load();
              });
            }}
          >
            Remove all
          </Button>
        ) : null}
      </div>

      {!online ? (
        <Callout tone="info">
          You are offline. Everything listed below opens; anything not listed needs a connection.
        </Callout>
      ) : null}

      {notice ? <Callout tone="success">{notice}</Callout> : null}

      {storage ? (
        <p className="text-sm text-muted">
          This device has used {formatBytes(storage.usage)} of about {formatBytes(storage.quota)}{' '}
          available to LessonWell.
        </p>
      ) : null}

      {loading ? (
        <Card>
          <SkeletonLines count={3} />
        </Card>
      ) : entries.length === 0 ? (
        <EmptyState
          title="Nothing saved offline yet"
          body="Open a lesson and choose Save for offline. It will then open in Class Mode with no connection — useful when the classroom has no signal."
          action={
            <Button variant="primary" onClick={() => navigate('/planner')}>
              Go to the planner
            </Button>
          }
        />
      ) : (
        <Card>
          <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
            {entries.map((entry) => (
              <li
                key={entry.lessonId}
                className="row-between"
                style={{ padding: 'var(--space-3) 0', borderBottom: '1px solid var(--c-border)' }}
              >
                <div className="grow">
                  <strong>{entry.title}</strong>
                  <br />
                  <span className="text-sm text-muted">
                    {entry.periodDate ? `${entry.periodDate} · ` : ''}
                    {formatBytes(entry.sizeEstimate)}
                    {entry.quizId ? ' · includes a quiz' : ''}
                  </span>
                </div>
                <div className="row-wrap">
                  {entry.ready ? (
                    <Badge tone="success">Ready offline</Badge>
                  ) : (
                    <Badge tone="warning">Out of date or incomplete</Badge>
                  )}
                  <Button size="sm" onClick={() => navigate(`/class/${entry.lessonId}`)}>
                    Open
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void removeDownload(me.user.id, entry.lessonId).then(() => void load());
                    }}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Callout tone="info">
        Downloads belong to the account that saved them and are removed when you sign out. If your
        account is suspended while you are offline, lessons already on this device stay readable
        until the next time you sign in — see the operations notes for why.
      </Callout>
    </div>
  );
}
