/**
 * The shared component vocabulary.
 *
 * Every screen is built from these, so loading, empty, error and saved states look
 * and behave the same everywhere — which is the point of having a design system at
 * all. Each one is a thin wrapper over semantic HTML with the token classes
 * applied; none of them hides a <div> behind a fake button.
 */

import { useEffect, useId, useRef } from 'react';
import type { ReactNode, FormEvent } from 'react';

/* ------------------------------------------------------------------ button */

export interface ButtonProps {
  readonly children: ReactNode;
  readonly onClick?: () => void;
  readonly type?: 'button' | 'submit';
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  readonly size?: 'sm' | 'md' | 'lg';
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly block?: boolean;
  readonly className?: string;
  readonly title?: string;
  readonly 'aria-pressed'?: boolean;
  readonly 'aria-label'?: string;
}

export function Button({
  children,
  onClick,
  type = 'button',
  variant = 'secondary',
  size = 'md',
  disabled = false,
  loading = false,
  block = false,
  className = '',
  ...rest
}: ButtonProps): ReactNode {
  const classes = [
    'btn',
    `btn-${variant}`,
    size !== 'md' ? `btn-${size}` : '',
    block ? 'btn-block' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type={type}
      className={classes}
      onClick={onClick}
      // A loading button stays disabled so a second tap cannot double-submit.
      disabled={disabled || loading}
      // Tells assistive technology the control is working, not broken.
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

/* ------------------------------------------------------------------- field */

export interface TextFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly type?: 'text' | 'email' | 'password' | 'date' | 'time' | 'datetime-local' | 'number' | 'color';
  readonly placeholder?: string;
  readonly hint?: string;
  readonly error?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly autoComplete?: string;
  readonly lang?: string;
  readonly maxLength?: number;
}

export function TextField({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  hint,
  error,
  required,
  disabled,
  autoComplete,
  lang,
  maxLength,
}: TextFieldProps): ReactNode {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      <input
        id={id}
        className="input"
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        autoComplete={autoComplete}
        lang={lang}
        maxLength={maxLength}
        aria-invalid={error ? 'true' : undefined}
        // Both are listed so a field with a hint AND an error announces both.
        aria-describedby={[hint ? hintId : '', error ? errorId : ''].filter(Boolean).join(' ') || undefined}
      />
      {hint ? (
        <p id={hintId} className="field-hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="field-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export interface TextAreaProps extends Omit<TextFieldProps, 'type'> {
  readonly rows?: number;
}

export function TextArea({
  label,
  value,
  onChange,
  placeholder,
  hint,
  error,
  required,
  disabled,
  lang,
  maxLength,
  rows = 4,
}: TextAreaProps): ReactNode {
  const id = useId();
  const hintId = `${id}-hint`;

  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      <textarea
        id={id}
        className="textarea"
        value={value}
        rows={rows}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        lang={lang}
        maxLength={maxLength}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={hint ? hintId : undefined}
      />
      {hint ? (
        <p id={hintId} className="field-hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      {maxLength ? (
        <p className="field-hint" aria-live="polite">
          {value.length} / {maxLength}
        </p>
      ) : null}
    </div>
  );
}

export interface SelectFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  /**
   * `disabled` marks a choice that exists but cannot be selected here. Shown
   * rather than hidden, so the reason can be read in the label instead of the
   * option appearing to be missing.
   */
  readonly options: readonly { value: string; label: string; disabled?: boolean }[];
  readonly hint?: string;
  readonly error?: string;
  readonly disabled?: boolean;
  readonly placeholder?: string;
}

export function SelectField({
  label,
  value,
  onChange,
  options,
  hint,
  error,
  disabled,
  placeholder,
}: SelectFieldProps): ReactNode {
  const id = useId();
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className="select"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error ? 'true' : undefined}
      >
        {placeholder ? <option value="">{placeholder}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      {hint ? <p className="field-hint">{hint}</p> : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------- cards */

export function Card({
  title,
  action,
  children,
  className = '',
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <section className={`card ${className}`}>
      {title || action ? (
        <header className="card-header">
          {title ? <h2 className="card-title">{title}</h2> : <span />}
          {action}
        </header>
      ) : null}
      {children}
    </section>
  );
}

/* ------------------------------------------------------------------ states */

/**
 * An empty state always carries an action. The brief requires every empty state
 * to help the teacher start, so `action` is a required prop rather than optional —
 * a dead end cannot be built by forgetting it.
 */
export function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action: ReactNode;
}): ReactNode {
  return (
    <div className="empty-state">
      <p className="empty-state-title">{title}</p>
      <p className="empty-state-body">{body}</p>
      {action}
    </div>
  );
}

export function Callout({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warning' | 'danger' | 'success';
  children: ReactNode;
}): ReactNode {
  return (
    <div className={`callout callout-${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <div className="grow">{children}</div>
    </div>
  );
}

export function Badge({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info';
  children: ReactNode;
}): ReactNode {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Loading({ label = 'Loading' }: { label?: string }): ReactNode {
  return (
    <div className="row" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span className="text-muted">{label}…</span>
    </div>
  );
}

export function SkeletonLines({ count = 3 }: { count?: number }): ReactNode {
  return (
    <div className="stack-sm" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="skeleton" style={{ height: 16, width: `${90 - i * 12}%` }} />
      ))}
    </div>
  );
}

export function ErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}): ReactNode {
  return (
    <div className="callout callout-danger" role="alert">
      <div className="grow">
        <p>{message}</p>
        {onRetry ? (
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------- save status */

export type SaveState = 'idle' | 'unsaved' | 'saving' | 'saved' | 'error';

/**
 * Whether the teacher's work is safe. The brief asks for this explicitly, and it
 * is announced politely so a screen reader reports a save without stealing focus.
 */
export function SaveStatus({ state, error }: { state: SaveState; error?: string }): ReactNode {
  const text: Record<SaveState, string> = {
    idle: '',
    unsaved: 'Unsaved changes',
    saving: 'Saving…',
    saved: 'Saved',
    error: error ?? 'Not saved',
  };
  if (state === 'idle') return null;

  return (
    <span className={`save-status save-status-${state}`} role="status" aria-live="polite">
      {state === 'saving' ? <span className="spinner" aria-hidden="true" /> : null}
      {state === 'saved' ? <span aria-hidden="true">✓</span> : null}
      {state === 'error' ? <span aria-hidden="true">!</span> : null}
      {text[state]}
    </span>
  );
}

/* ------------------------------------------------------------------ dialog */

/**
 * A modal dialog with a focus trap, Escape to close, and focus returned to
 * whatever opened it.
 */
export function Dialog({
  title,
  open,
  onClose,
  children,
  footer,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}): ReactNode {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const titleId = useId();

  /*
   * `onClose` is held in a ref, and the effect below depends only on `open`.
   *
   * Every call site passes an inline arrow, so `onClose` has a new identity on
   * each render of the parent. With it in the dependency array, any state
   * change while the dialog was open tore the effect down and set it up again:
   * the cleanup restored focus to the opener, and the setup moved focus to the
   * first focusable element, which is the Close button.
   *
   * The result was that typing a single character into any field inside a
   * dialog bounced focus to Close. That made four features completely
   * unusable — inviting a teacher, adding a resource link, entering a
   * suspension reason, and giving a rewrite instruction.
   */
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return undefined;

    previouslyFocused.current = document.activeElement as HTMLElement | null;
    const node = dialogRef.current;
    const focusable = (): HTMLElement[] =>
      Array.from(
        node?.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      ).filter((element) => !element.hasAttribute('disabled'));

    focusable()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      // Keep Tab inside the dialog, wrapping at both ends.
      const elements = focusable();
      if (elements.length === 0) return;
      const first = elements[0]!;
      const last = elements[elements.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    // Stop the page behind from scrolling while the dialog is up.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      previouslyFocused.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialogRef}>
        <div className="row-between" style={{ marginBottom: 'var(--space-4)' }}>
          <h2 id={titleId}>{title}</h2>
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
            ✕
          </Button>
        </div>
        {children}
        {footer ? (
          <div className="row" style={{ marginTop: 'var(--space-5)', justifyContent: 'flex-end' }}>
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------- form */

export function Form({
  onSubmit,
  children,
}: {
  onSubmit: () => void;
  children: ReactNode;
}): ReactNode {
  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    onSubmit();
  };
  // A real <form> so Enter submits and browsers offer autofill.
  return <form onSubmit={handleSubmit}>{children}</form>;
}
