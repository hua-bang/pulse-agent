export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  const copied = document.execCommand('copy');
  document.body.removeChild(textarea);

  if (!copied) {
    throw new Error('Clipboard API is unavailable.');
  }
}

const imageElementToPngBlob = (img: HTMLImageElement): Promise<Blob | null> => {
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    return Promise.resolve(null);
  }
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  try {
    ctx.drawImage(img, 0, 0);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), 'image/png');
    } catch {
      resolve(null);
    }
  });
};

/**
 * Copies an image as PNG bitmap data via the browser Clipboard API.
 * Returns `false` when the API is unavailable or the image cannot be read.
 */
export async function copyImageToClipboard(
  img: HTMLImageElement | null,
  src: string,
): Promise<boolean> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    return false;
  }
  try {
    let pngBlob = img ? await imageElementToPngBlob(img) : null;
    if (!pngBlob && src) {
      const response = await fetch(src);
      if (response.ok) {
        const fetched = await response.blob();
        if (fetched.type === 'image/png') {
          pngBlob = fetched;
        } else if (typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(fetched);
          try {
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.drawImage(bitmap, 0, 0);
              pngBlob = await new Promise<Blob | null>((resolve) => {
                canvas.toBlob((blob) => resolve(blob), 'image/png');
              });
            }
          } finally {
            bitmap.close();
          }
        }
      }
    }
    if (!pngBlob) return false;
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return true;
  } catch {
    return false;
  }
}

