interface TransferredOsFile {
  file: File;
  isDirectory: boolean;
}

export interface OsFileTargets {
  onAttachFiles?: (files: File[]) => void;
  onInsertFile?: (filePath: string, isDirectory?: boolean) => void;
  scopeId?: string;
  onStageError?: (fileName: string, message: string) => void;
}

const MAX_BROWSER_STAGE_BYTES = 32 * 1024 * 1024;

const readFileAsBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result ?? '');
    const comma = result.indexOf(',');
    if (comma < 0) {
      reject(new Error('Failed to read file content'));
      return;
    }
    resolve(result.slice(comma + 1));
  };
  reader.onerror = () => reject(reader.error ?? new Error('Failed to read file content'));
  reader.readAsDataURL(file);
});

const stageAndInsertFile = (
  file: File,
  localPath: string,
  scopeId: string | undefined,
  onInsertFile: (filePath: string, isDirectory?: boolean) => void,
  onStageError?: (fileName: string, message: string) => void,
): void => {
  const stageDroppedFile = window.canvasWorkspace?.file?.stageDroppedFile;
  if (!stageDroppedFile) return;
  void (async () => {
    try {
      if (localPath) {
        const res = await stageDroppedFile(scopeId, { fileName: file.name, localPath });
        if (res.ok && res.filePath) {
          onInsertFile(res.filePath, false);
          return;
        }
        onStageError?.(file.name, res.error || 'Failed to upload file');
        return;
      }
      if (file.size > MAX_BROWSER_STAGE_BYTES) {
        onStageError?.(file.name, 'File exceeds the 32 MB limit');
        return;
      }
      const base64 = await readFileAsBase64(file);
      const res = await stageDroppedFile(scopeId, { fileName: file.name, base64 });
      if (res.ok && res.filePath) {
        onInsertFile(res.filePath, false);
        return;
      }
      onStageError?.(file.name, res.error || 'Failed to upload file');
    } catch (err) {
      onStageError?.(file.name, err instanceof Error ? err.message : String(err));
    }
  })();
};

/**
 * Directory detection must run while the drop or paste event is still
 * dispatching; the entries are gone afterwards.
 */
const readOsFiles = (dataTransfer: DataTransfer): TransferredOsFile[] => {
  const items = Array.from(dataTransfer.items ?? []).filter(item => item.kind === 'file');
  if (items.length === 0) {
    return Array.from(dataTransfer.files ?? []).map(file => ({ file, isDirectory: false }));
  }
  return items.flatMap((item) => {
    const file = item.getAsFile();
    if (!file) return [];
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
    return [{ file, isDirectory: entry?.isDirectory === true }];
  });
};

/**
 * Routes OS files from a drop or a paste into the chat composer. Images
 * become attachments; other files are staged (uploaded to VPS when needed, or
 * referenced directly locally) and inserted as file mentions. Folders with a
 * real path become folder mentions.
 *
 * Returns true when at least one file was routed, so a paste caller knows
 * whether to fall back to the clipboard text (Finder also puts the file
 * name there).
 */
const routeTransferredFiles = (
  files: TransferredOsFile[],
  { onAttachFiles, onInsertFile, scopeId, onStageError }: OsFileTargets,
): boolean => {
  const images: File[] = [];
  let routed = false;
  const hasStageApi = typeof window.canvasWorkspace?.file?.stageDroppedFile === 'function';
  for (const { file, isDirectory } of files) {
    if (!isDirectory && file.type.startsWith('image/') && onAttachFiles) {
      images.push(file);
      continue;
    }
    const candidate = window.canvasWorkspace?.file?.getPathForFile?.(file);
    const filePath = typeof candidate === 'string' ? candidate : '';
    if (!isDirectory && hasStageApi && onInsertFile) {
      stageAndInsertFile(file, filePath, scopeId, onInsertFile, onStageError);
      routed = true;
      continue;
    }
    if (filePath && onInsertFile) {
      onInsertFile(filePath, isDirectory);
      routed = true;
    }
  }
  if (images.length > 0) {
    onAttachFiles?.(images);
    routed = true;
  }
  return routed;
};

export const routeOsFiles = (dataTransfer: DataTransfer, targets: OsFileTargets): boolean => (
  routeTransferredFiles(readOsFiles(dataTransfer), targets)
);

/** File pickers share the same upload and mention path as drop and paste. */
export const routeSelectedFiles = (files: FileList | File[], targets: OsFileTargets): boolean => (
  routeTransferredFiles(Array.from(files, file => ({ file, isDirectory: false })), targets)
);
