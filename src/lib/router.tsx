/**
 * A small history router.
 *
 * Written rather than imported: the app has about fifteen routes with simple
 * parameters, and a router dependency would be larger than this file and one more
 * thing to keep current in the supply chain. If routing needs grow past nested
 * layouts or data loaders, swapping in a real router is a contained change,
 * because everything outside this file uses `navigate`, `useRoute`, `Link` and
 * `useNavigationGuard`.
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, MouseEvent, CSSProperties } from 'react';

export interface RouteState {
  readonly path: string;
  readonly search: URLSearchParams;
}

interface RouterContextValue extends RouteState {
  readonly navigate: (to: string, options?: { replace?: boolean }) => void;
  readonly setGuard: (guard: NavigationGuard) => () => void;
}

/** May the current screen be left? `true` at once, or after e.g. saving. */
export type NavigationGuard = () => boolean | Promise<boolean>;

interface HistoryPort {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url: string): void;
  replaceState(data: unknown, unused: string, url: string): void;
  go(delta: number): void;
}

const pathOf = (url: string): string => url.split(/[?#]/)[0]!;

const indexOf = (state: unknown): number | null => {
  const index = (state as { lwIndex?: unknown } | null)?.lwIndex;
  return typeof index === 'number' ? index : null;
};

/**
 * Navigation with one optional guard, kept free of React so it can be tested.
 *
 * Links, the tab bar and code all arrive at `navigate`, which asks before
 * moving. Back and Forward cannot be asked in advance: the browser has already
 * moved when `popstate` fires. So each entry is numbered, the controller steps
 * back to the guarded screen, asks, and repeats the step if allowed. Closing
 * the tab or reloading is the screen's own `beforeunload`.
 */
export function createHistoryController({
  history,
  url,
  onChange,
}: {
  readonly history: HistoryPort;
  /** Path, query and fragment currently in the address bar. */
  readonly url: () => string;
  readonly onChange: (pushed: boolean) => void;
}) {
  let guard: NavigationGuard | null = null;
  let asking = false;
  /** Set while stepping back to the guarded screen; the step to repeat after. */
  let returning: number | null = null;
  /** The next popstate is that repeat, already agreed. */
  let agreed = false;

  const tag = (index: number, at: string): void =>
    history.replaceState({ ...(history.state as object | null), lwIndex: index }, '', at);

  let index = indexOf(history.state) ?? 0;
  let current = url();
  tag(index, current);

  const ask = (proceed: () => void): void => {
    if (asking || !guard) return;
    const answer = guard();
    if (answer === true) proceed();
    if (typeof answer === 'boolean') return;
    asking = true;
    void answer.then(
      (leave) => {
        asking = false;
        if (leave) proceed();
      },
      () => {
        asking = false;
      },
    );
  };

  const commit = (to: string, replace: boolean): void => {
    if (replace) history.replaceState({ lwIndex: index }, '', to);
    else history.pushState({ lwIndex: (index += 1) }, '', to);
    current = to;
    onChange(!replace);
  };

  const accept = (): void => {
    const known = indexOf(history.state);
    current = url();
    if (known === null) tag((index += 1), current);
    else index = known;
    onChange(false);
  };

  return {
    navigate(to: string, { replace = false }: { replace?: boolean } = {}): void {
      if (guard && pathOf(to) !== pathOf(current)) ask(() => commit(to, replace));
      else commit(to, replace);
    },

    popstate(): void {
      const known = indexOf(history.state);
      if (returning !== null) {
        // Back pressed again before the step back landed.
        if (known !== null && known !== index) return history.go(index - known);
        const step = returning;
        returning = null;
        return ask(() => {
          agreed = true;
          history.go(step);
        });
      }
      if (agreed || !guard || pathOf(url()) === pathOf(current)) {
        agreed = false;
        return accept();
      }
      if (known !== null && known !== index) {
        returning = known - index;
        return history.go(index - known);
      }
      // An entry this router never numbered: put the screen on top of it.
      const target = url();
      history.pushState({ lwIndex: index }, '', current);
      ask(() => commit(target, false));
    },

    // An arrow, because it is passed around on its own.
    setGuard: (next: NavigationGuard): (() => void) => {
      guard = next;
      return () => {
        if (guard === next) guard = null;
      };
    },
  };
}

const RouterContext = createContext<RouterContextValue | null>(null);

function currentState(): RouteState {
  return {
    path: window.location.pathname,
    search: new URLSearchParams(window.location.search),
  };
}

export function RouterProvider({ children }: { children: ReactNode }): ReactNode {
  const [state, setState] = useState<RouteState>(currentState);
  const [controller] = useState(() =>
    createHistoryController({
      history: window.history,
      url: () => `${window.location.pathname}${window.location.search}${window.location.hash}`,
      onChange: (pushed) => {
        setState(currentState());
        // A route change should start at the top; a teacher scrolled halfway down
        // the planner and then opening a lesson should not land mid-page.
        if (pushed) window.scrollTo(0, 0);
      },
    }),
  );

  useEffect(() => {
    const onPopState = (): void => controller.popstate();
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [controller]);

  const value = useMemo<RouterContextValue>(
    () => ({
      ...state,
      // Only same-origin, path-relative navigation. An absolute URL from data
      // would otherwise be able to push an off-site entry into the history stack.
      navigate: (to, options) => controller.navigate(to.startsWith('/') ? to : `/${to}`, options),
      setGuard: controller.setGuard,
    }),
    [state, controller],
  );

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterContextValue {
  const value = useContext(RouterContext);
  if (!value) throw new Error('useRouter must be used inside RouterProvider');
  return value;
}

export function useRoute(): RouteState {
  const { path, search } = useRouter();
  return { path, search };
}

export function useNavigate(): RouterContextValue['navigate'] {
  return useRouter().navigate;
}

/** Asked before the current screen is left, for as long as the caller is mounted. */
export function useNavigationGuard(guard: NavigationGuard): void {
  const { setGuard } = useRouter();
  const latest = useRef(guard);
  useEffect(() => {
    latest.current = guard;
  });
  useEffect(() => setGuard(() => latest.current()), [setGuard]);
}

/**
 * Matches `/lessons/:id` style patterns. Returns the parameters, or null.
 */
export function matchPath(
  pattern: string,
  path: string,
): Readonly<Record<string, string>> | null {
  const patternParts = pattern.split('/').filter(Boolean);
  const pathParts = path.split('/').filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i]!;
    const actual = pathParts[i]!;
    if (expected.startsWith(':')) params[expected.slice(1)] = decodeURIComponent(actual);
    else if (expected !== actual) return null;
  }
  return params;
}

export interface LinkProps {
  readonly to: string;
  readonly children: ReactNode;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly replace?: boolean;
  readonly 'aria-current'?: 'page' | undefined;
  readonly 'aria-label'?: string;
  readonly onClick?: () => void;
}

/**
 * A real anchor, so middle-click, ctrl-click and "open in new tab" behave as a
 * teacher expects, with client-side navigation only for a plain left click.
 */
export function Link({ to, children, className, style, replace, onClick, ...rest }: LinkProps): ReactNode {
  const navigate = useNavigate();

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onClick?.();
    navigate(to, replace === undefined ? {} : { replace });
  };

  return (
    <a href={to} className={className} style={style} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}
