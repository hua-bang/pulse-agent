import { lazy, Suspense } from 'react';
import { FolderIcon, WorkspaceIcon } from '../../../../components/icons';

const NamedGlyph = lazy(() => import('./NamedGlyph').then((m) => ({ default: m.NamedGlyph })));

export interface WorkspaceGlyphProps {
  icon?: string;
  kind?: 'workspace' | 'folder';
  open?: boolean;
  size?: number;
}

/**
 * Renders a workspace or folder's custom emoji/vector icon, falling back to
 * the standard WorkspaceIcon / FolderIcon when no custom icon is set.
 */
export function WorkspaceGlyph({ icon, kind = 'workspace', open = false, size = 14 }: WorkspaceGlyphProps) {
  const trimmed = icon?.trim();
  const fallback =
    kind === 'folder' ? (
      <FolderIcon size={size} open={open} strokeWidth={open ? 1.1 : 1.2} />
    ) : (
      <WorkspaceIcon size={size} />
    );

  if (!trimmed) return fallback;

  if (trimmed.startsWith('icon:')) {
    return (
      <Suspense fallback={fallback}>
        <NamedGlyph id={trimmed} size={size} />
      </Suspense>
    );
  }

  return (
    <span className="workspace-glyph-emoji" style={{ fontSize: `${size}px` }} aria-hidden="true">
      {trimmed}
    </span>
  );
}
