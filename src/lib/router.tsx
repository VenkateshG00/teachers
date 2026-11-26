/**
 * A small history router.
 *
 * Written rather than imported: the app has about fifteen routes with simple
 * parameters, and a router dependency would be larger than this file and one more
 * thing to keep current in the supply chain. If routing needs grow past nested
 * layouts or data loaders, swapping in a real router is a contained change,
 * because everything outside this file uses `navigate`, `useRoute` and `Link`.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode, MouseEvent, CSSProperties } from 'react';

export interface RouteState {
  readonly path: string;
  readonly search: URLSearchParams;
}

interface RouterContextValue extends RouteState {
  readonly navigate: (to: string, options?: { replace?: boolean }) => void;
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

  useEffect(() => {
    const onPopState = (): void => setState(currentState());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: string, options: { replace?: boolean } = {}) => {
    // Only same-origin, path-relative navigation. An absolute URL from data would
    // otherwise be able to push an off-site entry into the history stack.
    const target = to.startsWith('/') ? to : `/${to}`;
    if (options.replace) window.history.replaceState(null, '', target);
    else window.history.pushState(null, '', target);
    setState(currentState());
    // A route change should start at the top; a teacher scrolled halfway down the
    // planner and then opening a lesson should not land mid-page.
    window.scrollTo(0, 0);
  }, []);

  const value = useMemo<RouterContextValue>(
    () => ({ ...state, navigate }),
    [state, navigate],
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
