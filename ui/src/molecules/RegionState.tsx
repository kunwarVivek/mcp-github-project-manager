import type { ReactNode } from "react";
import type { Resource } from "../app/useResource";
import { Button, Skeleton } from "../atoms";
import { Notice } from "./Notice";
import { Updated } from "./Updated";

interface RegionStateProps<T> {
  resource: Resource<T>;
  /** Names the region for assistive tech while it loads. */
  label: string;
  /** Returns the empty-state content when the data holds nothing to show; undefined when it does. */
  empty?: (data: T) => ReactNode | undefined;
  skeletonLines?: number;
  children: (data: T) => ReactNode;
}

/**
 * Every region that loads data has four states: loading (a skeleton), error
 * (what broke and a retry), empty (what belongs here) and full. A failed
 * refresh keeps the last good data on screen and says so.
 */
export function RegionState<T>({
  resource,
  label,
  empty,
  skeletonLines,
  children,
}: RegionStateProps<T>) {
  const { data, error, loading, reload } = resource;
  if (data === undefined) {
    if (error !== undefined) {
      return (
        <div className="region region--error" role="alert">
          <p className="region__title">Could not load {label.toLowerCase()}</p>
          <p className="region__text">{error.message}</p>
          <Button onClick={reload}>Try again</Button>
        </div>
      );
    }
    if (loading) return <Skeleton lines={skeletonLines} label={`Loading ${label.toLowerCase()}`} />;
    return null;
  }
  const emptyContent = empty?.(data);
  return (
    <>
      {error !== undefined ? (
        <Notice tone="caution">
          Refresh failed ({error.message}). Showing the last data received.
        </Notice>
      ) : null}
      {emptyContent !== undefined ? (
        <div className="region region--empty">{emptyContent}</div>
      ) : (
        children(data)
      )}
      {resource.updatedAt ? <Updated at={resource.updatedAt} /> : null}
    </>
  );
}
