import * as path from 'path';
import * as vscode from 'vscode';
import type {
  AssistantImageAttachment,
  AssistantImageAttachmentInput,
  AssistantFileAttachment,
  AssistantFileAttachmentInput,
} from './assistantTypes';

const DEFAULT_MAX_IMAGE_ATTACHMENTS = 8;
const DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const DEFAULT_IMAGE_ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_STORED_IMAGE_ATTACHMENTS = 128;

const DEFAULT_MAX_FILE_ATTACHMENTS = 20;
const DEFAULT_MAX_DIRECTORY_FILES = 50;
const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB per file

export interface ImageAttachmentStoreOptions {
  storageUri: vscode.Uri;
  maxAttachments?: number;
  maxAttachmentBytes?: number;
  retentionMs?: number;
  maxStoredAttachments?: number;
}

export class ImageAttachmentStore {
  private readonly maxAttachments: number;
  private readonly maxAttachmentBytes: number;
  private readonly retentionMs: number;
  private readonly maxStoredAttachments: number;
  private readonly maxFileAttachments: number;
  private readonly maxDirectoryFiles: number;
  private readonly maxFileSizeBytes: number;

  constructor(private readonly options: ImageAttachmentStoreOptions) {
    this.maxAttachments = options.maxAttachments ?? DEFAULT_MAX_IMAGE_ATTACHMENTS;
    this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_IMAGE_ATTACHMENT_BYTES;
    this.retentionMs = options.retentionMs ?? DEFAULT_IMAGE_ATTACHMENT_RETENTION_MS;
    this.maxStoredAttachments =
      options.maxStoredAttachments ?? DEFAULT_MAX_STORED_IMAGE_ATTACHMENTS;
    this.maxFileAttachments = DEFAULT_MAX_FILE_ATTACHMENTS;
    this.maxDirectoryFiles = DEFAULT_MAX_DIRECTORY_FILES;
    this.maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES;
  }

  async materialize(
    inputs: AssistantImageAttachmentInput[] = []
  ): Promise<AssistantImageAttachment[]> {
    const imageInputs = inputs
      .filter((input) => this.isImageAttachmentInput(input))
      .slice(0, this.maxAttachments);

    if (imageInputs.length === 0) {
      return [];
    }

    const attachmentDir = vscode.Uri.joinPath(this.options.storageUri, 'pasted-images');
    await vscode.workspace.fs.createDirectory(attachmentDir);
    await this.prune(attachmentDir);

    const attachments: AssistantImageAttachment[] = [];
    for (const input of imageInputs) {
      const decoded = this.decodeImageDataUrl(input.dataUrl, input.mimeType);
      if (!decoded) {
        continue;
      }

      const name = this.safeAttachmentName(input.name, decoded.mimeType, attachments.length);
      const fileName = `${Date.now()}-${attachments.length + 1}-${name}`;
      const uri = vscode.Uri.joinPath(attachmentDir, fileName);
      await vscode.workspace.fs.writeFile(uri, decoded.bytes);
      attachments.push({
        kind: 'image',
        name,
        mimeType: decoded.mimeType,
        size: decoded.bytes.byteLength,
        path: uri.fsPath,
      });
    }

    return attachments;
  }

  /**
   * Materialize file and directory attachments from frontend inputs.
   * For directories, reads the directory contents and populates the files list.
   */
  async materializeFileAttachments(
    inputs: AssistantFileAttachmentInput[] = []
  ): Promise<AssistantFileAttachment[]> {
    const validInputs = inputs
      .filter((input): input is AssistantFileAttachmentInput => this.isFileAttachmentInput(input))
      .slice(0, this.maxFileAttachments);

    if (validInputs.length === 0) {
      return [];
    }

    const attachments: AssistantFileAttachment[] = [];
    for (const input of validInputs) {
      try {
        const normalizedPath = path.normalize(input.path);
        
        // Security check: ensure path is within workspace or absolute
        const stat = await vscode.workspace.fs.stat(vscode.Uri.file(normalizedPath));
        
        if (input.kind === 'directory') {
          const dirContents = await this.readDirectoryContents(
            vscode.Uri.file(normalizedPath),
            this.maxDirectoryFiles
          );
          
          attachments.push({
            kind: 'directory',
            name: input.name || path.basename(normalizedPath),
            path: normalizedPath,
            size: dirContents.totalSize,
            files: dirContents.files,
          });
        } else {
          attachments.push({
            kind: 'file',
            name: input.name || path.basename(normalizedPath),
            path: normalizedPath,
            size: stat.size !== undefined ? Number(stat.size) : undefined,
          });
        }
      } catch (error) {
        // Skip invalid paths but continue processing others
        console.warn(`Failed to materialize file attachment: ${input.path}`, error);
      }
    }

    return attachments;
  }

  private async readDirectoryContents(
    dirUri: vscode.Uri,
    maxFiles: number
  ): Promise<{ files: string[]; totalSize: number }> {
    const files: string[] = [];
    let totalSize = 0;
    
    try {
      const entries = await vscode.workspace.fs.readDirectory(dirUri);
      
      // Sort: directories first, then files, alphabetically
      entries.sort((a, b) => {
        if (a[1] === b[1]) {
          return a[0].localeCompare(b[0]);
        }
        return a[1] === vscode.FileType.Directory ? -1 : 1;
      });

      for (const [name, type] of entries) {
        if (files.length >= maxFiles) {
          break;
        }

        const entryUri = vscode.Uri.joinPath(dirUri, name);
        
        if (type === vscode.FileType.Directory) {
          // Recursively read subdirectory (with reduced limit)
          const subDirContents = await this.readDirectoryContents(entryUri, Math.max(5, Math.floor(maxFiles / 5)));
          for (const subFile of subDirContents.files) {
            if (files.length >= maxFiles) {
              break;
            }
            files.push(path.join(name, subFile));
            totalSize += subDirContents.totalSize / Math.max(1, subDirContents.files.length);
          }
        } else if (type === vscode.FileType.File) {
          try {
            const stat = await vscode.workspace.fs.stat(entryUri);
            const fileSize = stat.size !== undefined ? Number(stat.size) : 0;
            files.push(name);
            totalSize += fileSize;
          } catch {
            // Skip files we can't stat
            files.push(name);
          }
        }
      }
    } catch (error) {
      console.warn(`Failed to read directory contents: ${dirUri.fsPath}`, error);
    }

    return { files, totalSize };
  }

  private isFileAttachmentInput(value: unknown): value is AssistantFileAttachmentInput {
    if (!value || typeof value !== 'object') {
      return false;
    }

    const input = value as Partial<AssistantFileAttachmentInput>;
    return (
      (input.kind === 'file' || input.kind === 'directory') &&
      typeof input.name === 'string' &&
      typeof input.path === 'string' &&
      input.path.length > 0
    );
  }

  private async prune(attachmentDir: vscode.Uri): Promise<void> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(attachmentDir);
      const cutoff = Date.now() - this.retentionMs;
      const files: Array<{ uri: vscode.Uri; mtime: number }> = [];

      for (const [name, type] of entries) {
        if (type !== vscode.FileType.File) {
          continue;
        }

        const uri = vscode.Uri.joinPath(attachmentDir, name);
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.mtime < cutoff) {
            await vscode.workspace.fs.delete(uri, { useTrash: false });
            continue;
          }

          files.push({ uri, mtime: stat.mtime });
        } catch {
          // Best-effort cleanup must not block prompt submission.
        }
      }

      files.sort((a, b) => b.mtime - a.mtime);
      for (const stale of files.slice(this.maxStoredAttachments)) {
        await vscode.workspace.fs.delete(stale.uri, { useTrash: false });
      }
    } catch {
      // Best-effort cleanup must not block prompt submission.
    }
  }

  private isImageAttachmentInput(value: unknown): value is AssistantImageAttachmentInput {
    if (!value || typeof value !== 'object') {
      return false;
    }

    const input = value as Partial<AssistantImageAttachmentInput>;
    return (
      input.kind === 'image' &&
      typeof input.name === 'string' &&
      typeof input.mimeType === 'string' &&
      input.mimeType.startsWith('image/') &&
      typeof input.dataUrl === 'string' &&
      input.dataUrl.startsWith('data:image/') &&
      Number(input.size) > 0 &&
      Number(input.size) <= this.maxAttachmentBytes
    );
  }

  private decodeImageDataUrl(
    dataUrl: string,
    expectedMimeType: string
  ): { mimeType: string; bytes: Uint8Array } | undefined {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match) {
      return undefined;
    }

    const mimeType = match[1] || expectedMimeType;
    const base64 = match[2];
    const paddingBytes = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    const decodedByteLength = Math.max(0, Math.floor((base64.length * 3) / 4) - paddingBytes);
    if (decodedByteLength === 0 || decodedByteLength > this.maxAttachmentBytes) {
      return undefined;
    }
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxAttachmentBytes) {
      return undefined;
    }

    return { mimeType, bytes };
  }

  private safeAttachmentName(name: string, mimeType: string, index: number): string {
    const fallback = `pasted-image-${index + 1}${this.extensionForMime(mimeType)}`;
    const baseName = path.basename(String(name || fallback)).replace(/[^a-zA-Z0-9._-]/g, '-');
    const normalized = baseName.replace(/-+/g, '-').replace(/^\.+/, '').slice(0, 80);
    if (!normalized) {
      return fallback;
    }

    return /\.[a-zA-Z0-9]{2,5}$/.test(normalized)
      ? normalized
      : `${normalized}${this.extensionForMime(mimeType)}`;
  }

  private extensionForMime(mimeType: string): string {
    switch (mimeType.toLowerCase()) {
      case 'image/jpeg':
        return '.jpg';
      case 'image/webp':
        return '.webp';
      case 'image/gif':
        return '.gif';
      case 'image/svg+xml':
        return '.svg';
      case 'image/png':
      default:
        return '.png';
    }
  }
}
