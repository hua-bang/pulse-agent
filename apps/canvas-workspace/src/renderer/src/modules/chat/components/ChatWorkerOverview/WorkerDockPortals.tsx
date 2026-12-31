import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useRightDockWorkerPortal } from '../../../../shared/dockPort';
import { useChatWorkerOverview, type WorkerOverviewEntry } from './context';
import { H5WorkerDetail, type WorkerDraft } from './H5WorkerDetail';
import { WorkerDetailSheet } from './WorkerDetailSheet';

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

  useEffect(() => {
    if (!useDockTabs || !activeDetailEntry || !openWorker || !ctx) return;
    openWorker(
      activeDetailEntry.dispatchId,
      activeDetailEntry.title || activeDetailEntry.agentLabel,
      activeDetailEntry.agentType,
    );
    ctx.closeWorkerDetail();
  }, [useDockTabs, activeDetailEntry, openWorker, ctx]);

  if (!ctx) return null;

  return (
    <>
      {entries.map((entry) => {
        const host = workerHosts[entry.dispatchId];
        if (!host) return null;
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
