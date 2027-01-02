import { useEffect, useReducer, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useRightDockWorkerPortal } from '../../../../shared/dockPort';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import { H5WorkerDetail, type WorkerDraft } from './H5WorkerDetail';
import { WorkerDetailSheet } from './WorkerDetailSheet';

/**
 * Multiple ChatViews (e.g. Pulse Agent + a kept-mounted Canvas chat) can share
 * the same RightDock `workerHosts` map for the same workspace/conversation.
 * Enforce a single portal owner per host element so two H5WorkerDetail panes
 * never stack inside one dock tab.
 */
const workerHostOwners = new WeakMap<HTMLElement, symbol>();
const workerHostListeners = new Set<() => void>();

function notifyHostOwnershipChanged(): void {
  for (const listener of workerHostListeners) {
    listener();
  }
}

interface Props {
  entries: WorkerOverviewEntry[];
  activeDetailEntry: WorkerOverviewEntry | null;
  unified: boolean;
  isMobileSheet: boolean;
  drafts: Map<string, WorkerDraft>;
  onUpdateDraft: (ptySessionId: string, next: WorkerDraft) => void;
}

/**
 * Hosts Worker detail either inside RightDock tabs (Pulse Agent full-page desktop
 * mode) or as the fallback modal/sheet (Canvas workspace & mobile H5).
 */
export function WorkerDockPortals({
  entries,
  activeDetailEntry,
  unified,
  isMobileSheet,
  drafts,
  onUpdateDraft,
}: Props) {
  const ctx = useChatWorkerOverview();
  const { canOpenInTab, workerHosts, openWorker, closeWorker } = useRightDockWorkerPortal();
  const useDockTabs = unified && !isMobileSheet && canOpenInTab && Boolean(openWorker);
  const ownerId = useRef(Symbol('worker-dock-portal')).current;
  const ownedHostsRef = useRef<Set<HTMLElement>>(new Set());
  const [, bumpOwnership] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    workerHostListeners.add(bumpOwnership);
    return () => {
      workerHostListeners.delete(bumpOwnership);
      let released = false;
      for (const host of ownedHostsRef.current) {
        if (workerHostOwners.get(host) === ownerId) {
          workerHostOwners.delete(host);
          released = true;
        }
      }
      ownedHostsRef.current.clear();
      if (released) notifyHostOwnershipChanged();
    };
  }, [ownerId]);

  useEffect(() => {
    if (!useDockTabs || !activeDetailEntry || !openWorker || !ctx) return;
    const host = workerHosts[activeDetailEntry.dispatchId];
    if (host && workerHostOwners.get(host) !== ownerId) {
      workerHostOwners.set(host, ownerId);
      ownedHostsRef.current.add(host);
      notifyHostOwnershipChanged();
    }
    openWorker(
      activeDetailEntry.dispatchId,
      activeDetailEntry.title || activeDetailEntry.agentLabel,
      activeDetailEntry.agentType,
    );
    ctx.closeWorkerDetail();
  }, [useDockTabs, activeDetailEntry, openWorker, ctx, workerHosts, ownerId]);

  useEffect(() => {
    const activeHosts = new Set<HTMLElement>();
    if (useDockTabs) {
      for (const entry of entries) {
        const host = workerHosts[entry.dispatchId];
        if (host) activeHosts.add(host);
      }
    }
    let released = false;
    for (const host of Array.from(ownedHostsRef.current)) {
      if (!activeHosts.has(host)) {
        ownedHostsRef.current.delete(host);
        if (workerHostOwners.get(host) === ownerId) {
          workerHostOwners.delete(host);
          released = true;
        }
      }
    }
    if (released) notifyHostOwnershipChanged();
  }, [entries, workerHosts, useDockTabs, ownerId]);

  if (!ctx) return null;

  return (
    <>
      {useDockTabs &&
        entries.map((entry) => {
          const host = workerHosts[entry.dispatchId];
          if (!host) return null;
          const currentOwner = workerHostOwners.get(host);
          if (!currentOwner) {
            workerHostOwners.set(host, ownerId);
            ownedHostsRef.current.add(host);
          } else if (currentOwner !== ownerId) {
            return null;
          }
          return createPortal(
            <H5WorkerDetail
              key={entry.ptySessionId}
              entry={entry}
              draft={drafts.get(entry.ptySessionId)}
              update={(next) => onUpdateDraft(entry.ptySessionId, next)}
              inline
              onCloseInline={() => closeWorker?.(entry.dispatchId)}
            />,
            host,
            entry.dispatchId,
          );
        })}
      {!useDockTabs &&
        activeDetailEntry &&
        (unified ? (
          <H5WorkerDetail
            key={activeDetailEntry.ptySessionId}
            entry={activeDetailEntry}
            draft={drafts.get(activeDetailEntry.ptySessionId)}
            update={(next) => onUpdateDraft(activeDetailEntry.ptySessionId, next)}
          />
        ) : (
          <WorkerDetailSheet
            entry={activeDetailEntry}
            onClose={ctx.closeWorkerDetail}
            onLocate={() => ctx.locateWorker(activeDetailEntry.dispatchId)}
            onOpenTerminal={() => ctx.openWorkerTerminal(activeDetailEntry.dispatchId)}
            onStop={() => ctx.stopWorker(activeDetailEntry.dispatchId)}
            onSendInput={(text, submit) =>
              ctx.sendWorkerInput(activeDetailEntry.dispatchId, text, submit)
            }
            onRefresh={() => ctx.refreshWorker(activeDetailEntry.dispatchId)}
          />
        ))}
    </>
  );
}
