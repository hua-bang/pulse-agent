import type {
  DirEntry,
  FileCreateEntryRequest,
  FileEntryOperationResult,
  FilePreviewResult,
  FileReadResult,
  FileRenameEntryRequest,
  FileSaveRequest,
  FileSaveResult,
  FileTrashEntryRequest,
  FileWriteResult,
} from '../files';

export type * from '../files';

export interface ImagePreview {
  path: string;
  generated: boolean;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

/** PNG bytes are absent when the source needs no smaller preview. */
export interface RenderedImagePreview {
  png?: Uint8Array;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
}

export interface FileApi {
  savePreview: (request: FileSaveRequest) => Promise<FileSaveResult>;
  preview: (filePath: string) => Promise<FilePreviewResult>;
  createNote: (
    workspaceId?: string,
    name?: string,
  ) => Promise<{ ok: boolean; filePath?: string; fileName?: string; error?: string }>;
  read: (
    filePath: string,
  ) => Promise<FileReadResult>;
  write: (
    filePath: string,
    content: string,
    expectedVersion?: string,
  ) => Promise<FileWriteResult>;
  listDir: (
    dirPath: string,
    maxDepth?: number,
    includeHidden?: boolean,
  ) => Promise<{ ok: boolean; entries?: DirEntry[]; error?: string }>;
  createEntry: (request: FileCreateEntryRequest) => Promise<FileEntryOperationResult>;
  renameEntry: (request: FileRenameEntryRequest) => Promise<FileEntryOperationResult>;
  trashEntry: (request: FileTrashEntryRequest) => Promise<FileEntryOperationResult>;
  openInVSCode: (
    filePath: string,
  ) => Promise<{ ok: boolean; filePath?: string; command?: string; error?: string }>;
  openPath: (
    filePath: string,
  ) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
  /**
   * Absolute path of a File dropped from the OS, or '' when it has none
   * (for example an image dragged out of a web page).
   */
  getPathForFile?: (file: File) => string;
  openDialog: () => Promise<{
    ok: boolean;
    canceled?: boolean;
    filePath?: string;
    fileName?: string;
    content?: string;
    error?: string;
  }>;
  saveAsDialog: (
    defaultName: string,
    content: string,
  ) => Promise<{
    ok: boolean;
    canceled?: boolean;
    filePath?: string;
    fileName?: string;
    error?: string;
  }>;
  saveImage: (
    workspaceId: string | undefined,
    data: string,
    ext?: string,
  ) => Promise<{ ok: boolean; filePath?: string; fileName?: string; error?: string }>;
  /**
   * Stage a dropped non-image file (such as a PDF) so the workspace agent can
   * read it directly. For VPS-bound workspaces, uploads the file to the remote
   * workspace and returns its remote path; for local workspaces, returns the
   * local path directly (or saves base64 bytes into workspace uploads/).
   */
  stageDroppedFile?: (
    workspaceId: string | undefined,
    payload: { fileName: string; localPath?: string; base64?: string },
  ) => Promise<{ ok: boolean; filePath?: string; fileName?: string; remote?: boolean; error?: string }>;
  deleteSavedImage: (
    workspaceId: string | undefined,
    filePath: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Cached preview, or a request to render one and pass it to storeImagePreview. */
  getImagePreview: (
    filePath: string,
    maxDimension?: number,
  ) => Promise<{
    ok: boolean;
    preview?: ImagePreview;
    request?: { cacheKey: string; maxDimension: number };
    error?: string;
  }>;
  storeImagePreview: (
    filePath: string,
    cacheKey: string,
    rendered: RenderedImagePreview,
  ) => Promise<{ ok: boolean; preview?: ImagePreview; error?: string }>;
  exportImage: (
    defaultName: string,
    data: string,
    ext?: string,
  ) => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; fileName?: string; error?: string }>;
  copyImage: (
    filePath: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  onChanged: (callback: (filePath: string, content: string) => void) => () => void;
}

export interface DialogApi {
  openFolder: () => Promise<{ ok: boolean; canceled?: boolean; folderPath?: string; error?: string }>;
}
