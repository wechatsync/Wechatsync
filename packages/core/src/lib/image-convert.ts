/**
 * 浏览器 / Service Worker 环境下的图片格式转换工具。
 * 用于将部分平台图床不支持的 WebP 图片转换为 PNG / JPEG。
 */

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
}

export interface ConvertWebpOptions {
  /** 原始文件名（可选，若以 .webp 结尾会自动替换为目标扩展名） */
  filename?: string
  /** 体积上限（字节）；若 PNG 超过该上限则降级转 JPEG */
  maxSize?: number
}

export interface NormalizedImageResult {
  blob: Blob
  mime: string
  ext: string | undefined
  filename?: string
}

/**
 * 若输入图片为 image/webp，则在浏览器/Service Worker 中转换为 PNG（超出 maxSize 时降级为 JPEG）。
 * 非 WebP 图片原样返回，并返回标准化后的 mime / ext / filename。
 */
export async function convertWebpForUpload(
  file: Blob,
  options: ConvertWebpOptions = {}
): Promise<NormalizedImageResult> {
  const { filename, maxSize } = options
  let blob = file
  let mime = blob.type.toLowerCase().split(';')[0]
  let resolvedFilename = filename

  if (mime === 'image/webp') {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
      throw new Error('图片上传失败：目标平台不支持 WebP 格式，且当前环境无法自动转换')
    }
    const bitmap = await createImageBitmap(blob)
    try {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('图片上传失败：无法创建画布转换 WebP 图片')
      ctx.drawImage(bitmap, 0, 0)

      const png = await canvas.convertToBlob({ type: 'image/png' })
      if (png.size > 0 && (!maxSize || png.size <= maxSize)) {
        blob = png
      } else {
        const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
        if (jpeg.size > 0 && (!maxSize || jpeg.size <= maxSize)) {
          blob = jpeg
        } else {
          throw new Error(
            maxSize
              ? `图片上传失败：WebP 转换后仍超过 ${Math.round(maxSize / 1024 / 1024)} MB 限制`
              : '图片上传失败：WebP 转换失败'
          )
        }
      }
    } finally {
      bitmap.close()
    }

    mime = blob.type.toLowerCase().split(';')[0]
    const nextExt = EXTENSION_BY_MIME[mime] || 'png'
    if (resolvedFilename && /\.webp$/i.test(resolvedFilename)) {
      resolvedFilename = resolvedFilename.replace(/\.webp$/i, `.${nextExt}`)
    }
  }

  return {
    blob,
    mime,
    ext: EXTENSION_BY_MIME[mime],
    filename: resolvedFilename,
  }
}
