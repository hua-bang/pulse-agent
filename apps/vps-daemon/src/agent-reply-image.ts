import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import type { WorkspaceFiles } from '@pulse-coder/storage';
import type { Tool } from 'pulse-coder-engine';
import { z } from 'zod';
import { isPathWithin } from './auth.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function identifyImage(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { extension: 'png', mimeType: 'image/png' };
  }
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) {
    return { extension: 'jpg', mimeType: 'image/jpeg' };
  }
  const header = bytes.toString('ascii', 0, 6);
  if (header === 'GIF87a' || header === 'GIF89a') {
    return { extension: 'gif', mimeType: 'image/gif' };
  }
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { extension: 'webp', mimeType: 'image/webp' };
  }
  return null;
}

export function createReplyImageTool(options: {
  files: WorkspaceFiles;
  dataDir: string;
  workspaceId: string;
  workDir: string;
  isAdmin: boolean;
}): Tool {
  const { files, dataDir, workspaceId, workDir, isAdmin } = options;
  return {
    name: 'reply_with_image',
    description: 'Display a PNG, JPEG, GIF, or WebP file from this host inline in the current chat, including mobile and desktop Web. Use for screenshots and image deliverables. The tool result itself displays the image.',
    inputSchema: z.object({
      filePath: z.string().min(1).describe('Path relative to the working directory, or an absolute path on this host.'),
      title: z.string().trim().max(200).optional().describe('Short caption for the image.'),
    }),
    execute: async ({ filePath, title }: { filePath: string; title?: string }) => {
      try {
        const inputPath = await realpath(resolve(workDir, filePath));
        if (!isAdmin && !isPathWithin(await realpath(workDir), inputPath)) {
          return { ok: false, error: 'The image must be inside the working directory.' };
        }

        const handle = await open(inputPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        let bytes: Buffer;
        try {
          const stats = await handle.stat();
          if (!stats.isFile() || stats.size > MAX_IMAGE_BYTES) {
            return { ok: false, error: 'Choose a regular image file up to 20 MB.' };
          }
          const chunks: Buffer[] = [];
          // The range also bounds the read if a writer grows the file after stat().
          for await (const chunk of handle.createReadStream({ end: MAX_IMAGE_BYTES, autoClose: false })) {
            chunks.push(chunk);
          }
          bytes = Buffer.concat(chunks);
          if (bytes.length > MAX_IMAGE_BYTES) {
            return { ok: false, error: 'Choose an image file up to 20 MB.' };
          }
        } finally {
          await handle.close();
        }

        const image = identifyImage(bytes);
        if (!image) return { ok: false, error: 'Choose a PNG, JPEG, GIF, or WebP image.' };

        const scopeRoot = join(await realpath(dataDir), workspaceId);
        await mkdir(scopeRoot, { recursive: true });
        if (await realpath(scopeRoot) !== scopeRoot) throw new Error('Invalid image workspace');
        const imageDir = join(scopeRoot, 'chat-images');
        await mkdir(imageDir, { recursive: true });
        if (await realpath(imageDir) !== imageDir) throw new Error('Invalid chat image directory');

        const fileName = `${randomUUID()}.${image.extension}`;
        await files.write(files.uriForPath(join(imageDir, fileName)), bytes, { expectedVersion: null });
        return {
          ok: true,
          type: 'generated_image',
          outputPath: `pulse-remote:///${workspaceId}/chat-images/${fileName}`,
          mimeType: image.mimeType,
          title: title || basename(inputPath, extname(inputPath)).slice(0, 200),
        };
      } catch {
        return { ok: false, error: 'Could not read or save the image for this chat.' };
      }
    },
  };
}
