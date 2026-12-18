import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  AttachmentStore,
  AttachmentId,
  ImageVariantId,
  type ImageAttachmentRef,
  type ImageRequestTarget,
  type RequestImageAttachment,
  type SaveImageAttachment,
} from '@deepseek-ai/dsh-attachment';

// Only the tool-free dialogue runtime uses this store. No session or disk attachments.
const digest = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export class SightImages extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 16 << 20,
    maxImagesPerMessage: 3,
    maxMessageImageBytes: 48 << 20,
    maxImagePixels: 40_000_000,
    maxImageDimension: 10000,
    mediaTypes: ['image/jpeg'] as const,
  };
  private readonly images = new Map<string, { ref: ImageAttachmentRef; data: Uint8Array; uses: number }>();
  async validateImage(i: SaveImageAttachment) {
    if (i.mediaType !== 'image/jpeg' || i.data.byteLength > this.imageLimits.maxImageBytes)
      throw Error('无效的视觉图片');
  }
  async saveImage(i: SaveImageAttachment) {
    await this.validateImage(i);
    const { width, height, format } = await sharp(i.data, {
      limitInputPixels: this.imageLimits.maxImagePixels,
    }).metadata();
    if (format !== 'jpeg' || !width || !height) throw Error('截图无效');
    const attachmentId = AttachmentId(digest(i.data));
    const ref = { attachmentId, mediaType: i.mediaType, bytes: i.data.byteLength, width, height };
    this.images.set(attachmentId, { ref, data: i.data, uses: (this.images.get(attachmentId)?.uses ?? 0) + 1 });
    return ref;
  }
  releaseImages(refs: ImageAttachmentRef[]) {
    for (const ref of refs) {
      const item = this.images.get(ref.attachmentId);
      if (item && !--item.uses) this.images.delete(ref.attachmentId);
    }
  }
  async readImage(ref: ImageAttachmentRef, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const img = this.images.get(ref.attachmentId);
    if (!img) throw Error('画面已失效');
    return { ref, data: img.data };
  }
  async readImageRequest(
    attachment: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    const image = await this.readImage(attachment, signal);
    const { data, info } = await sharp(image.data)
      .resize(target.width, target.height, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 86 })
      .toBuffer({ resolveWithObject: true });
    signal?.throwIfAborted();
    if (data.length > target.maxImageBytes) throw Error('画面过大');
    return {
      variantId: ImageVariantId(digest(data)),
      attachment,
      data,
      mediaType: 'image/jpeg',
      bytes: data.length,
      width: info.width,
      height: info.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: false,
    };
  }
}
