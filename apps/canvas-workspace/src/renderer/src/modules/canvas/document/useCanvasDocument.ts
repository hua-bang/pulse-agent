import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CanvasEdge,
  CanvasNode,
  CanvasSaveData,
  CanvasTransform,
} from '../../../types';
import { count } from '../../../perf/counters';
import { flushWorkspacePersistence, registerWorkspacePersistence } from '../../../shared/workspacePersistence';
import { registerBeforeQuit } from './beforeQuit';
import {
  mergeExternalDocumentUpdate,
  shouldReloadForExternalUpdate,
} from './externalMerge';
import { useCanvasDocumentHistory } from './useCanvasDocumentHistory';
import { useCanvasContentCommands } from './useCanvasContentCommands';
import { useCanvasCoreCommands } from './useCanvasCoreCommands';
import { useMindmapTransfers } from './useMindmapTransfers';
import { CanvasDocumentPersistence } from './CanvasDocumentPersistence';
import { copyDocument } from './revisionMerge';
export type { AddNodeOptions } from './useCanvasContentCommands';

const SAVE_DEBOUNCE_MS = 800;
const DEFAULT_CANVAS_ID = 'default';

export const useCanvasDocument = (
  canvasId = DEFAULT_CANVAS_ID,
  onRestoreTransform?: (t: CanvasTransform) => void,
  /** Fires once per CLI-created node detected via the external-update
   *  socket. The hook hides update/delete events from the callback so
   *  callers can treat it strictly as "Agent introduced a new node".
   *  Stored in a ref so callback identity changes don't tear down the
   *  subscription effect on every render. */
  onAgentCreated?: (node: CanvasNode) => void,
  /** Invoked when a save fails to persist (store rejection or IPC
   *  error). The canvas surfaces a retry toast — without this, failed
   *  saves were console.warn-only and edits could be silently lost. */
  onSaveError?: () => void,
  /** Invoked when a local edit was kept over an external change to the same field. */
  onConflictResolved?: () => void,
) => {
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const transformRef = useRef<CanvasTransform>({ x: 0, y: 0, scale: 1 });
  const onRestoreTransformRef = useRef(onRestoreTransform);
  onRestoreTransformRef.current = onRestoreTransform;
  const onAgentCreatedRef = useRef(onAgentCreated);
  onAgentCreatedRef.current = onAgentCreated;
  const onSaveErrorRef = useRef(onSaveError);
  onSaveErrorRef.current = onSaveError;
  const onConflictResolvedRef = useRef(onConflictResolved);
  onConflictResolvedRef.current = onConflictResolved;

  /**
   * Mirrors `loaded` state so `doSave`/`flushSave` (stable callbacks) can
   * synchronously check it without re-creating on every render. We refuse
   * any save before the initial load completes — otherwise an early
   * `beforeunload` / unmount flushSave can persist an empty node list
   * over the real data on disk.
   */
  const loadedRef = useRef(false);
  const loadFailedRef = useRef(false);

  /**
   * Ids that have been confirmed on disk in this session — either seeded
   * from the initial load or from a completed save. The `onExternalUpdate`
   * handler uses this to distinguish "CLI deleted a persisted node" (drop)
   * from "renderer just created a node whose save is still debounced"
   * (keep). Without this guard, a watcher fire that arrives while an
   * add-node save is still pending would treat the fresh in-memory node
   * as a CLI delete and wipe it from the canvas.
   */
  const persistedIdsRef = useRef<Set<string>>(new Set());
  const persistedEdgeIdsRef = useRef<Set<string>>(new Set());
  const persistenceRef = useRef<CanvasDocumentPersistence | null>(null);

  const captureDraft = useCallback((): CanvasSaveData => ({
    nodes: nodesRef.current,
    edges: edgesRef.current,
    transform: transformRef.current,
    savedAt: new Date().toISOString(),
  }), []);

  const doSave = useCallback(() => {
    if (!loadedRef.current) {
      console.debug(`[canvas] save skipped for ${canvasId}: not yet loaded`);
      return;
    }
    if (!persistenceRef.current) {
      console.warn('[canvas] save skipped: store API unavailable');
      return;
    }
    persistenceRef.current.setDraft(captureDraft());
    if (persistenceRef.current.hasChanges) void persistenceRef.current.requestSave();
  }, [canvasId, captureDraft]);

  const scheduleSave = useCallback(() => {
    persistenceRef.current?.setDraft(captureDraft());
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      doSave();
    }, SAVE_DEBOUNCE_MS);
  }, [captureDraft, doSave]);

  /** Flush any pending debounced save immediately. */
  const flushSave = useCallback(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    doSave();
  }, [doSave]);

  const [loaded, setLoaded] = useState(false);
  /** A read failed. Distinct from a save failure: Retry must call load again. */
  const [loadFailed, setLoadFailed] = useState(false);
  /** Bumped by `reloadCanvas` to re-run the load effect for the same canvas. */
  const [reloadToken, setReloadToken] = useState(0);

  const markLoadFailed = useCallback((failed: boolean) => {
    loadFailedRef.current = failed;
    setLoadFailed(failed);
  }, []);

  const {
    nodes, edges, nodesRef, edgesRef,
    applyNodes, applyEdges, applyState, replaceState, resetState,
    commitHistory, undo, redo,
  } = useCanvasDocumentHistory(scheduleSave);
  const { mergeMindmapTopic, splitMindmapTopic } = useMindmapTransfers({
    nodesRef, edgesRef, applyState,
  });

  const setTransformForSave = useCallback(
    (t: CanvasTransform) => {
      transformRef.current = t;
      try {
        window.localStorage?.setItem(`pulse-canvas:viewport:${canvasId}`, JSON.stringify(t));
      } catch {
        // Ignore storage quota or private-mode errors.
      }
    },
    [canvasId]
  );

  /**
   * IDs of nodes recently touched by an external process (canvas-cli). The
   * Canvas component reads this to render a transient "agent edited here"
   * highlight. Entries expire after ~2.5s.
   */
  const [externallyEditedIds, setExternallyEditedIds] = useState<Set<string>>(() => new Set());
  const [remotelyEditedIds, setRemotelyEditedIds] = useState<Set<string>>(() => new Set());
  const externalClearTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Listen for canvas-cli writes bubbled up from the main process via the
  // local IPC socket. When we hear about a change, pull the fresh nodes
  // straight from disk (to handle arbitrary field updates including file
  // content, terminal scrollback, frame label, etc) and merge them into
  // our in-memory state WITHOUT calling scheduleSave — the disk is already
  // authoritative for these ids, and re-saving would race against the CLI.
  useEffect(() => {
    const storeApi = window.canvasWorkspace?.store;
    if (!storeApi?.onExternalUpdate) return;

    let subscribed = true;
    const unsubscribe = storeApi.onExternalUpdate(async (event) => {
      if (event.workspaceId !== canvasId) return;
      if (!shouldReloadForExternalUpdate(event)) return;
      // Drop events that arrive before the initial load completes —
      // the upcoming load will read the latest disk state anyway, and
      // operating on an empty nodesRef here would corrupt the view.
      if (!loadedRef.current) return;

      const persistence = persistenceRef.current;
      const result = await storeApi.load(canvasId).catch(() => null);
      if (!subscribed || persistenceRef.current !== persistence) return;
      if (!result) return;
      if (!result.ok || !result.data || !Array.isArray(result.data.nodes)) return;
      const diskNodes = result.data.nodes;
      // Any id we can read from disk is by definition persisted.
      for (const n of diskNodes) persistedIdsRef.current.add(n.id);

      // Semantics of `event.nodeIds`: every id here is a node that main's
      // fs.watch diff saw differ between its last-known snapshot and the
      // fresh disk contents. For each id, the combination of disk presence
      // and whether we've ever persisted it ourselves tells us what to do:
      //   - on disk only                         → CLI create, append
      //   - on disk AND in memory                → CLI update, replace in place
      //   - memory only, id was persisted before → CLI delete, drop
      //   - memory only, id never persisted      → local create whose save
      //                                            is still debounced; keep it.
      //                                            Dropping here would wipe
      //                                            nodes the user just added
      //                                            via the toolbar/context menu.
      const changedIds = new Set(event.nodeIds);
      // Our own saves also arrive here (the SQLite change feed has no writer),
      // so only nodes someone else changed get the "agent edited" highlight.
      const editedIds = persistence
        ? persistence.foreignNodeIds(diskNodes, changedIds)
        : diskNodes.filter(node => changedIds.has(node.id)).map(node => node.id);
      const diskEdges = Array.isArray(result.data.edges) ? result.data.edges : [];
      const changedEdgeIds = new Set(event.edgeIds ?? []);
      const merged = mergeExternalDocumentUpdate({
        currentNodes: nodesRef.current,
        currentEdges: edgesRef.current,
        diskNodes,
        diskEdges,
        changedNodeIds: changedIds,
        changedEdgeIds,
        persistedNodeIds: persistedIdsRef.current,
        persistedEdgeIds: persistedEdgeIdsRef.current,
      });

      const versioned = result.data.revision !== undefined
        || result.data.storageGeneration !== undefined || persistence?.storageGeneration !== undefined;
      if (versioned) {
        // The complete baseline is merged before adopting a newer revision.
        // In-flight saves defer this until their actual commit is known.
        await persistence?.receiveExternal(copyDocument(result.data));
      } else {
        // Legacy file storage retains its event-specific merge behavior.
        for (const edge of diskEdges) persistedEdgeIdsRef.current.add(edge.id);
        replaceState({ nodes: merged.nodes, edges: merged.edges });
        persistence?.setLegacyDraft(captureDraft());
      }

      // Mark the affected nodes as externally-edited for 2.5s so the Canvas
      // component can render a transient highlight.
      if (editedIds.length) {
        const isRemote = event.source === 'remote-vps';
        setExternallyEditedIds((prev) => {
          const next = new Set(prev);
          for (const id of editedIds) next.add(id);
          return next;
        });
        setRemotelyEditedIds((prev) => {
          const next = new Set(prev);
          for (const id of editedIds) {
            if (isRemote) next.add(id);
            else next.delete(id);
          }
          return next;
        });
      }
      for (const id of editedIds) {
        const existing = externalClearTimers.current.get(id);
        if (existing) clearTimeout(existing);
        const t = setTimeout(() => {
          setExternallyEditedIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          setRemotelyEditedIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          externalClearTimers.current.delete(id);
        }, 2500);
        externalClearTimers.current.set(id, t);
      }

      // Notify the consumer about CLI-created nodes after state has
      // been applied, so handlers that re-read state (e.g. a viewport
      // visibility check) see the new nodes already in nodesRef.
      const notify = onAgentCreatedRef.current;
      if (notify && !versioned) {
        for (const node of merged.createdNodes) notify(node);
      }
    });

    return () => {
      subscribed = false;
      unsubscribe();
      for (const t of externalClearTimers.current.values()) clearTimeout(t);
      externalClearTimers.current.clear();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasId, replaceState]);

  // File-watcher sync is temporarily disabled.  The fs.watch-based watcher
  // introduced race conditions with user edits (the onChanged callback could
  // call applyNodes with stale nodesRef.current, reverting in-flight changes).
  // To re-enable, flip FILE_WATCHER_ENABLED in file-watcher.ts and uncomment
  // the block below.
  //
  // useEffect(() => {
  //   const storeApi = window.canvasWorkspace?.store;
  //   const fileApi = window.canvasWorkspace?.file;
  //   if (!storeApi || !fileApi) return;
  //   void storeApi.watchWorkspace(canvasId);
  //   const cleanup = fileApi.onChanged((filePath, content) => {
  //     const node = nodesRef.current.find(
  //       (n) =>
  //         n.type === 'file' &&
  //         (n.data as FileNodeData).filePath === filePath &&
  //         !(n.data as FileNodeData).modified
  //     );
  //     if (!node) return;
  //     const updated = nodesRef.current.map((n) =>
  //       n.id === node.id
  //         ? { ...n, data: { ...(n.data as FileNodeData), content, modified: false } }
  //         : n
  //     );
  //     applyNodes(updated, false);
  //   });
  //   return cleanup;
  // }, [canvasId, applyNodes, nodesRef]);

  useEffect(() => {
    // New canvas selected — block saves until this load finishes.
    loadedRef.current = false;
    setLoaded(false);
    markLoadFailed(false);
    transformRef.current = { x: 0, y: 0, scale: 1 };
    const api = window.canvasWorkspace?.store;
    if (!api) {
      const empty: CanvasNode[] = [];
      const emptyEdges: CanvasEdge[] = [];
      resetState({ nodes: empty, edges: emptyEdges });
      loadedRef.current = true;
      setLoaded(true);
      return;
    }
    persistedIdsRef.current = new Set();
    persistedEdgeIdsRef.current = new Set();
    let active = true;
    const persistence = new CanvasDocumentPersistence({
      workspaceId: canvasId,
      save: async (payload) => {
        count('canvas-save-ipc');
        return api.save(canvasId, payload);
      },
      load: async () => {
        const result = await api.load(canvasId);
        if (!result.ok || !result.data) throw new Error('Cannot load the latest canvas revision');
        return result.data;
      },
      publish: (data) => {
        if (!active || persistenceRef.current !== persistence) return;
        const knownIds = new Set(nodesRef.current.map(node => node.id));
        transformRef.current = data.transform;
        replaceState({ nodes: data.nodes, edges: data.edges ?? [] });
        for (const node of data.nodes) {
          if (!knownIds.has(node.id)) onAgentCreatedRef.current?.(node);
        }
      },
      persisted: (data) => {
        if (!active || persistenceRef.current !== persistence) return;
        for (const node of data.nodes) persistedIdsRef.current.add(node.id);
        for (const edge of data.edges ?? []) persistedEdgeIdsRef.current.add(edge.id);
      },
      failed: (error) => {
        console.warn(`[canvas] save failed for ${canvasId}:`, error);
        if (active) {
          if (saveTimer.current) clearTimeout(saveTimer.current);
          saveTimer.current = null;
          onSaveErrorRef.current?.();
        }
      },
      overrode: (paths) => {
        console.warn(`[canvas] kept local edits over external changes for ${canvasId}:`, paths);
        if (active) onConflictResolvedRef.current?.();
      },
    });
    persistenceRef.current = persistence;
    const unregisterPersistence = registerWorkspacePersistence(canvasId, async () => {
      if (!active || !loadedRef.current) throw new Error('Workspace is still loading.');
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      persistence.setDraft(captureDraft());
      await persistence.requestSave();
      if (persistence.hasChanges) throw new Error('Save failed. Retry before deleting.');
    });
    // Quit must flush this document even when no terminal node is mounted.
    // A still-loading canvas has nothing to persist, so it does not fail quit.
    const unregisterQuit = registerBeforeQuit(() => {
      if (!loadedRef.current) return undefined;
      return flushWorkspacePersistence(canvasId);
    });
    void api.load(canvasId).then((result) => {
      if (!active) return;
      if (!result.ok) {
        console.warn(`[canvas] load failed for ${canvasId}:`, result.error);
        markLoadFailed(true);
        return;
      }
      if (result.ok && result.data) {
        const saved = result.data;
        const loadedNodes = Array.isArray(saved.nodes) ? saved.nodes : [];
        const loadedEdges = Array.isArray(saved.edges) ? saved.edges : [];
        resetState({ nodes: loadedNodes, edges: loadedEdges });
        let restoredTransform = saved.transform;
        try {
          const rawLocal = window.localStorage?.getItem(`pulse-canvas:viewport:${canvasId}`);
          if (rawLocal) {
            const parsed = JSON.parse(rawLocal) as Partial<CanvasTransform>;
            if (
              typeof parsed.x === 'number'
              && typeof parsed.y === 'number'
              && typeof parsed.scale === 'number'
              && Number.isFinite(parsed.x)
              && Number.isFinite(parsed.y)
              && Number.isFinite(parsed.scale)
              && parsed.scale > 0
            ) {
              restoredTransform = { x: parsed.x, y: parsed.y, scale: parsed.scale };
            }
          }
        } catch {
          // Ignore malformed localStorage viewport entries.
        }
        // Keep the persisted viewport as the save baseline even when the
        // caller intentionally renders a local-only viewport (for example,
        // the AI Chat dock editor). A later node-only save must not replace
        // the main canvas viewport with the hook's default transform.
        if (restoredTransform) transformRef.current = restoredTransform;
        // Every node we loaded is on disk — seed the persisted set so
        // the external-update handler can tell future deletes apart
        // from locally-added unsaved nodes.
        for (const n of loadedNodes) persistedIdsRef.current.add(n.id);
        for (const edge of loadedEdges) persistedEdgeIdsRef.current.add(edge.id);
        if (restoredTransform && onRestoreTransformRef.current) {
          onRestoreTransformRef.current(restoredTransform);
        }
      } else {
        resetState({ nodes: [], edges: [] });
      }
      persistence.initialize(copyDocument(result.data ?? captureDraft()));
      loadedRef.current = true;
      setLoaded(true);
    }).catch((error) => {
      console.warn(`[canvas] load failed for ${canvasId}:`, error);
      if (active) markLoadFailed(true);
    });
    return () => {
      active = false;
      unregisterQuit();
      unregisterPersistence();
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = null;
      if (persistence.hasChanges) void persistence.requestSave();
      if (persistenceRef.current === persistence) persistenceRef.current = null;
      loadedRef.current = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasId, markLoadFailed, resetState, reloadToken]);

  /** Re-run the load after a read failure. Does not call save. */
  const retryLoad = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  /**
   * Re-read the current canvas from disk (the "refresh" shortcut). Pending
   * edits are saved first so the reload can never drop them; when that save
   * fails the reload is skipped and `false` is returned. A failed load has
   * nothing to save, so refresh runs the load again.
   */
  const reloadCanvas = useCallback(async (): Promise<boolean> => {
    if (!loadedRef.current || !persistenceRef.current) {
      if (loadFailedRef.current) {
        retryLoad();
        return true;
      }
      return false;
    }
    const persistence = persistenceRef.current;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    persistence.setDraft(captureDraft());
    await persistence.requestSave();
    if (persistence.hasChanges) return false;
    setReloadToken((token) => token + 1);
    return true;
  }, [captureDraft, retryLoad]);

  const contentCommands = useCanvasContentCommands({
    canvasId,
    nodesRef,
    edgesRef,
    applyNodes,
    applyState,
  });
  const coreCommands = useCanvasCoreCommands({
    nodesRef,
    edgesRef,
    persistedNodeIdsRef: persistedIdsRef,
    applyNodes,
    applyEdges,
    applyState,
    replaceState,
  });

  return {
    nodes,
    edges,
    loaded,
    loadFailed,
    externallyEditedIds,
    remotelyEditedIds,
    mergeMindmapTopic,
    splitMindmapTopic,
    setTransformForSave,
    flushSave,
    reloadCanvas,
    retryLoad,
    commitHistory,
    undo,
    redo,
    ...contentCommands,
    ...coreCommands,
  };
};
