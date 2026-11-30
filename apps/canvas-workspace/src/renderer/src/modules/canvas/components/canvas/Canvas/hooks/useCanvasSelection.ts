import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { CanvasNode } from '../../../../../../types';

interface Options {
  /** Live ref into the latest nodes array. The marquee handler doesn't
   *  read it directly, but consumers of the hook frequently need a
   *  matching `getAllNodes()` accessor so we surface a tiny helper. */
  nodesRef: MutableRefObject<CanvasNode[]>;
}

/**
 * Centralizes the canvas's selection-related state — selected node ids,
 * selected edge ids, highlighted id with auto-clear timer, and
 * the in-flight edge-label edit id. Exposes the click-handler logic for
 * single-node clicks (`handleSelectNode`) and marquee-driven multi-
 * select. The `suppressBlankClickRef` is shared with the root mouse
 * handlers so a click event that fires immediately after a marquee drag
 * doesn't fall through and wipe the selection we just made.
 */
export const useCanvasSelection = ({ nodesRef }: Options) => {
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<string[]>([]);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [renameSignal, setRenameSignal] = useState<{ nodeId: string; token: number } | null>(null);
  const renameNode = useCallback((nodeId: string) => {
    setRenameSignal((current) => ({ nodeId, token: (current?.token ?? 0) + 1 }));
  }, []);
  // Which edge (if any) is in label-edit mode. Driven by dbl-click on
  // the edge body; cleared on blur/Escape/Enter. Stored here (not inside
  // EdgeLabel) so that selecting a different edge or deleting the edge
  // can forcibly end the edit session.
  const [editingEdgeLabelId, setEditingEdgeLabelId] = useState<string | null>(null);

  const selectedEdgeId = selectedEdgeIds.length === 1 ? selectedEdgeIds[0] : null;
  const setSelectedEdgeId: Dispatch<SetStateAction<string | null>> = useCallback((value) => {
    setSelectedEdgeIds((current) => {
      const prev = current.length === 1 ? current[0] : null;
      const next = typeof value === 'function' ? value(prev) : value;
      return next ? [next] : [];
    });
  }, []);

  // Set to true at the end of a real marquee drag so the click event
  // that fires immediately afterward doesn't fall through to the blank-
  // canvas-click handler and wipe the selection we just made.
  const suppressBlankClickRef = useRef(false);

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear highlight after the activation flash. Kept in this hook so
  // setHighlightedId callers don't have to manage the timer themselves.
  useEffect(() => {
    if (!highlightedId) return;
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedId(null), 1500);
  }, [highlightedId]);

  const handleSelectNode = useCallback(
    (id: string, mods?: { shift?: boolean; meta?: boolean }) => {
      if (mods?.shift || mods?.meta) {
        setSelectedNodeIds((current) =>
          current.includes(id) ? current.filter((cid) => cid !== id) : [...current, id],
        );
      } else {
        setSelectedNodeIds((current) =>
          current.length > 1 && current.includes(id) ? current : [id],
        );
      }
      setSelectedEdgeIds([]);
    },
    [],
  );

  const handleMarqueeSelect = useCallback(
    (ids: string[], mods: { shift: boolean; meta: boolean }, edgeIds: string[] = []) => {
      if (ids.length > 0 || edgeIds.length > 0) suppressBlankClickRef.current = true;

      if (mods.shift || mods.meta) {
        suppressBlankClickRef.current = true;
        setSelectedNodeIds((current) => {
          const next = new Set(current);
          for (const id of ids) {
            if (next.has(id)) next.delete(id);
            else next.add(id);
          }
          return Array.from(next);
        });
        setSelectedEdgeIds((current) => {
          const next = new Set(current);
          for (const id of edgeIds) {
            if (next.has(id)) next.delete(id);
            else next.add(id);
          }
          return Array.from(next);
        });
        return;
      }

      setSelectedNodeIds(ids);
      setSelectedEdgeIds(edgeIds);
    },
    [],
  );

  const selectedNodeIdSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const selectedEdgeIdSet = useMemo(() => new Set(selectedEdgeIds), [selectedEdgeIds]);

  const getAllNodes = useCallback(() => nodesRef.current, [nodesRef]);

  return {
    selectedNodeIds,
    setSelectedNodeIds,
    selectedEdgeId,
    setSelectedEdgeId,
    selectedEdgeIds,
    setSelectedEdgeIds,
    selectedEdgeIdSet,
    highlightedId,
    setHighlightedId,
    renameSignal,
    renameNode,
    editingEdgeLabelId,
    setEditingEdgeLabelId,
    suppressBlankClickRef,
    selectedNodeIdSet,
    handleSelectNode,
    handleMarqueeSelect,
    getAllNodes,
  };
};
