/**
 * Files a teacher attaches to a lesson — the PDF of a worksheet, a photo of the
 * blackboard.
 *
 * Why this lives in the lesson editor rather than in Resources: the server has
 * no way to list attachments and no way to create a `resources` row of kind
 * `file`. `POST /api/resources/link` hard-codes `kind: 'link'`
 * (worker/routes/resources.ts:101) and `/api/resources/publish` accepts only
 * lesson, quiz or worksheet (`:118`), so the `kind = 'file'` branch of
 * `resources_target` (0004_content.sql:199) is unreachable from the API. The one
 * place an attachment id is already persisted and read back is the lesson body:
 * `LessonSourceSchema` carries `kind: 'teacher_file'` with an `attachmentId`
 * (shared/lesson.ts:188-197), and `attachments.lesson_id` plus
 * `LIMITS.attachmentsPerLesson` both point the same way. So this is a controlled
 * component over `body.sources` — the editor owns the save, we own the bytes.
 *
 * Three things here are deliberate and easy to undo by accident:
 *
 *   1. The attachment row is created BEFORE the bytes are sent and nothing on
 *      the server confirms the upload (worker/routes/resources.ts:279-320).
 *      Every failure path below therefore DELETEs the row, or it becomes a
 *      phantom: invisible in the UI, counted against the quota, holding storage.
 *   2. The limits are checked here, before the upload-url call, so a teacher on
 *      a slow phone connection is told about a 10 MB file instead of discovering
 *      it after sending it.
 *   3. Nothing in this file carries a credential to Supabase. The signed URL's
 *      own token is the authority, and the bucket is private, so no URL here is
 *      ever a lasting handle on a file.
 */

import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiClientError, downloadBlob } from '../lib/api.js';
import { formatBytes } from '../lib/format.js';
import { Badge, Button, Callout, Card, Dialog } from './ui.js';
import { ALLOWED_ATTACHMENT_TYPES, LIMITS } from '../../shared/constants.js';
import type { AllowedAttachmentType } from '../../shared/constants.js';
import type { LessonSource } from '../../shared/lesson.js';

/**
 * `LessonBodySchema.sources` is `.max(20)` (shared/lesson.ts:210). A lesson can
 * already hold link and pasted-text sources, so the attachment ceiling is not
 * the only one that applies — exceeding this would make the lesson unsavable,
 * which is a far worse failure than refusing one file.
 */
const MAX_SOURCES = 20;

/** Matches the signing handler's response (worker/routes/resources.ts:316-325). */
interface UploadTicket {
  readonly attachmentId: string;
  readonly uploadUrl: string;
  readonly token: string | null;
  readonly expiresInSeconds: number;
}

interface SignedDownload {
  readonly url: string;
  readonly contentType: string;
  readonly expiresInSeconds: number;
}

const EXTENSION_TYPES: Readonly<Record<string, AllowedAttachmentType>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

const TYPE_LABEL = 'PDF, PNG, JPEG or WebP';

/**
 * The content type the Worker and the bucket will both accept, or null.
 *
 * `file.type` is not reliable on the phones this is for: an Android file manager
 * often reports `application/octet-stream`, or nothing at all, for a document it
 * handed over. The extension is the fallback rather than the first choice,
 * because `ALLOWED_ATTACHMENT_TYPES` is what the server validates against and a
 * mismatch with the bucket's `allowed_mime_types` fails the upload itself.
 */
function detectContentType(file: File): AllowedAttachmentType | null {
  const declared = file.type.trim().toLowerCase();
  if ((ALLOWED_ATTACHMENT_TYPES as readonly string[]).includes(declared)) {
    return declared as AllowedAttachmentType;
  }
  const extension = file.name.includes('.') ? (file.name.split('.').pop() ?? '') : '';
  return EXTENSION_TYPES[extension.toLowerCase()] ?? null;
}

/**
 * PUTs the bytes to the signed Storage URL, reporting progress.
 *
 * XMLHttpRequest, not `fetch`, for one reason: `fetch` cannot report upload
 * progress, and a teacher on a weak connection sending a 5 MB scan needs to see
 * that something is happening rather than decide the app has frozen. The handle
 * is returned so the caller can abort it.
 */
function putWithProgress(
  url: string,
  file: File,
  contentType: string,
  onProgress: (percent: number) => void,
): { readonly promise: Promise<void>; readonly abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<void>((resolve, reject) => {
    xhr.open('PUT', url, true);
    /*
     * The bucket re-checks the type against `allowed_mime_types`
     * (0007_storage.sql), and for a raw-body upload Storage takes it from this
     * header. It must be the type the Worker validated, not whatever the file
     * picker reported, or a correct file is rejected at the last step.
     */
    xhr.setRequestHeader('content-type', contentType);
    // The signed URL is minted with `expiresIn: 300`, so waiting longer than it
    // can live is waiting for a guaranteed failure.
    xhr.timeout = 290_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`storage_${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('network'));
    xhr.ontimeout = () => reject(new Error('timeout'));
    xhr.onabort = () => reject(new Error('cancelled'));
    // No Authorization and no apikey header: the token inside the signed URL is
    // the whole authority, and the browser holds no other Supabase credential.
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}

function uploadMessage(caught: unknown): string {
  if (caught instanceof ApiClientError) {
    if (caught.code === 'offline') {
      return 'You are offline. The file stays on your phone — attach it again when you reconnect.';
    }
    if (caught.code === 'rate_limited') {
      return 'That is a lot of uploads in a short time. Wait a few minutes and try again.';
    }
    if (caught.code === 'payload_too_large') {
      return 'Your attachment allowance is full. Remove a file you no longer need.';
    }
    if (caught.code === 'upstream_unavailable') {
      return 'File storage did not respond. Nothing was saved; please try again.';
    }
    return caught.message;
  }
  const reason = caught instanceof Error ? caught.message : '';
  if (reason === 'cancelled') return 'Upload cancelled. Nothing was saved.';
  if (reason === 'timeout' || reason === 'network') {
    return 'The upload did not finish — the connection dropped. Nothing was saved; please try again.';
  }
  if (reason === 'no_token') {
    return 'File storage returned an upload address we cannot use. Please report this; nothing was saved.';
  }
  if (reason.startsWith('storage_')) {
    return `File storage refused the upload (${reason.replace('storage_', '')}). Nothing was saved.`;
  }
  return 'Could not attach that file.';
}

export interface AttachmentsProps {
  /** Recorded on the attachment row, so the file is tied to this lesson. */
  readonly lessonId: string;
  /** `body.sources` in full — non-file entries are passed through untouched. */
  readonly sources: readonly LessonSource[];
  readonly onChange: (next: LessonSource[]) => void;
  readonly disabled?: boolean;
}

export function Attachments({
  lessonId,
  sources,
  onChange,
  disabled = false,
}: AttachmentsProps): ReactNode {
  const files = sources.filter((s) => s.kind === 'teacher_file' && s.attachmentId !== null);

  const [uploading, setUploading] = useState(false);
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [removing, setRemoving] = useState<LessonSource | null>(null);
  const [preview, setPreview] = useState<{ label: string; url: string } | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<(() => void) | null>(null);

  const closePreview = (): void => {
    // The blob URL holds the decoded file in memory until it is revoked, and a
    // phone has little to spare.
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };

  const upload = async (file: File): Promise<void> => {
    setError(null);
    setNotice(null);

    const contentType = detectContentType(file);
    if (!contentType) {
      setError(`${file.name} is not a kind of file that can be attached. Use a ${TYPE_LABEL}.`);
      return;
    }
    if (file.size < 1) {
      setError('That file is empty.');
      return;
    }
    if (file.size > LIMITS.attachmentBytes) {
      setError(
        `${file.name} is ${formatBytes(file.size)}. The limit is ` +
          `${formatBytes(LIMITS.attachmentBytes)} — a smaller photo or a split PDF will work.`,
      );
      return;
    }
    if (files.length >= LIMITS.attachmentsPerLesson) {
      setError(
        `This lesson already has ${LIMITS.attachmentsPerLesson} files, which is the limit. ` +
          'Remove one to add another.',
      );
      return;
    }
    if (sources.length >= MAX_SOURCES) {
      setError(
        `This lesson already lists ${MAX_SOURCES} sources, which is the limit for one lesson.`,
      );
      return;
    }

    setUploading(true);
    setPercent(0);
    let created: string | null = null;
    try {
      const ticket = await api.post<UploadTicket>('/api/attachments/upload-url', {
        // Exactly the four keys of `RequestUploadSchema`, which is `.strict()`:
        // an extra key here is a rejected request, not an ignored field.
        fileName: file.name,
        contentType,
        sizeBytes: file.size,
        lessonId,
      });
      created = ticket.attachmentId;

      /*
       * The Worker builds `uploadUrl` as `${SUPABASE_URL}/storage/v1` plus
       * `signedBody.url ?? ''` (worker/routes/resources.ts:320). If Storage ever
       * answers in a shape that fallback swallows, the result is a URL with no
       * token that would 400 after the whole file had been sent. Checked here so
       * the failure is immediate and legible.
       */
      if (!ticket.uploadUrl.includes('token=')) throw new Error('no_token');

      const transfer = putWithProgress(ticket.uploadUrl, file, contentType, setPercent);
      abortRef.current = transfer.abort;
      await transfer.promise;

      // Only now is the row worth keeping, so stop treating it as rollbackable.
      const attachmentId = created;
      created = null;
      onChange([
        ...sources,
        {
          kind: 'teacher_file',
          // `label` is the display name; it never reaches a storage path.
          label: file.name.slice(0, 300),
          url: null,
          attachmentId,
        },
      ]);
      setNotice(`${file.name} attached. Save the lesson to keep it.`);
    } catch (caught) {
      setError(uploadMessage(caught));
      if (created) {
        // Compensating delete: see the file header. Best effort — if this also
        // fails there is nothing more the client can do, and the row is at least
        // not referenced by the lesson.
        await api.delete(`/api/attachments/${created}`).catch(() => undefined);
      }
    } finally {
      abortRef.current = null;
      setUploading(false);
      setPercent(0);
      // Lets the teacher pick the same file again after a failure; without this
      // the input's value is unchanged and `onChange` never fires.
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const open = async (source: LessonSource): Promise<void> => {
    const id = source.attachmentId;
    if (!id) return;
    setError(null);
    setNotice(null);
    setOpening(id);
    try {
      const signed = await api.get<SignedDownload>(`/api/attachments/${id}/url`);
      /*
       * The bucket is private, so this is a short-lived signed URL and not a
       * public one. It is fetched rather than used as an `<img src>` or a link
       * target because the CSP's `img-src` is `'self' data: blob:` and does NOT
       * include the Supabase origin (shared/security-headers.mjs) — `connect-src`
       * does. So the bytes come over fetch and are shown from a blob: URL.
       */
      const response = await fetch(signed.url, { credentials: 'omit' });
      if (!response.ok) throw new Error(`storage_${response.status}`);
      const blob = await response.blob();

      if (signed.contentType.startsWith('image/')) {
        setPreview({ label: source.label, url: URL.createObjectURL(blob) });
      } else {
        // A PDF goes to the device, where the phone's own viewer opens it. That
        // is one tap more than an inline viewer and works without one.
        downloadBlob(blob, source.label || 'attachment.pdf');
      }
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === 'not_found') {
        setError(
          `${source.label} is no longer in storage. Remove it from the lesson to tidy the list.`,
        );
      } else if (caught instanceof ApiClientError && caught.code === 'offline') {
        setError('You are offline. Attachments are not saved to this device.');
      } else {
        setError(`Could not open ${source.label}.`);
      }
    } finally {
      setOpening(null);
    }
  };

  const remove = async (source: LessonSource): Promise<void> => {
    setRemoving(null);
    setError(null);
    setNotice(null);
    const id = source.attachmentId;
    if (!id) return;
    try {
      await api.delete(`/api/attachments/${id}`);
    } catch (caught) {
      /*
       * A 404 means the row has already gone, so dropping it from the lesson is
       * the right answer rather than an error. Anything else leaves the entry in
       * place: the file still exists and the lesson should still point at it.
       */
      if (!(caught instanceof ApiClientError && caught.code === 'not_found')) {
        setError(`Could not remove ${source.label}. Please try again.`);
        return;
      }
    }
    onChange(sources.filter((s) => s !== source));
    setNotice(`${source.label} removed. Save the lesson to confirm.`);
  };

  return (
    <Card
      title="Files"
      action={
        files.length > 0 ? (
          <Badge tone="neutral">
            {files.length} of {LIMITS.attachmentsPerLesson}
          </Badge>
        ) : null
      }
    >
      <div className="stack">
        <p className="text-sm text-muted">
          A worksheet, a photo of the blackboard, a scanned page. Only you can open these — an
          file itself is never shared: only you can open it, even when the lesson is
          published. A colleague reading a shared lesson can see that a file is attached and
          what it is called.
        </p>

        {error ? <Callout tone="danger">{error}</Callout> : null}
        {notice ? <Callout tone="success">{notice}</Callout> : null}

        {files.length > 0 ? (
          <ul style={{ listStyle: 'none', paddingLeft: 0 }}>
            {files.map((source) => (
              <li
                key={source.attachmentId}
                className="row-between"
                style={{ padding: 'var(--space-3) 0', borderBottom: '1px solid var(--c-border)' }}
              >
                <span className="grow">{source.label}</span>
                <span className="row-wrap">
                  <Button
                    size="sm"
                    loading={opening === source.attachmentId}
                    disabled={disabled || uploading}
                    onClick={() => void open(source)}
                  >
                    Open
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled || uploading}
                    onClick={() => setRemoving(source)}
                  >
                    Remove
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {uploading ? (
          <div className="quota-bar">
            <span>Uploading… {percent}%</span>
            <span className="quota-meter" role="img" aria-label={`${percent} percent sent`}>
              <span className="quota-meter-fill" style={{ width: `${percent}%` }} />
            </span>
            <Button size="sm" variant="ghost" onClick={() => abortRef.current?.()}>
              Cancel
            </Button>
          </div>
        ) : (
          /*
           * Raw JSX: `TextField`'s `type` is a fixed union with no 'file', so a
           * file input is written out here the way Planner.tsx writes its import.
           */
          <label className="field">
            <span className="field-label">Attach a file</span>
            <input
              ref={inputRef}
              className="input"
              type="file"
              accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
              disabled={disabled || files.length >= LIMITS.attachmentsPerLesson}
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void upload(file);
              }}
            />
            <span className="field-hint">
              {TYPE_LABEL}, up to {formatBytes(LIMITS.attachmentBytes)}. Up to{' '}
              {LIMITS.attachmentsPerLesson} files per lesson.
            </span>
          </label>
        )}
      </div>

      <Dialog
        title="Remove this file?"
        open={removing !== null}
        onClose={() => setRemoving(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const target = removing;
                if (target) void remove(target);
              }}
            >
              Remove
            </Button>
          </>
        }
      >
        <p>
          {removing?.label} will be deleted from storage. This cannot be undone, and no copy is
          kept on this device.
        </p>
      </Dialog>

      <Dialog title={preview?.label ?? 'File'} open={preview !== null} onClose={closePreview}>
        {preview ? (
          <img
            src={preview.url}
            alt={preview.label}
            style={{ maxWidth: '100%', height: 'auto', display: 'block' }}
          />
        ) : null}
      </Dialog>
    </Card>
  );
}
