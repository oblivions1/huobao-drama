import { eq, isNull, and } from 'drizzle-orm'
import { db, schema } from '../db/index.js'

/** 角色/场景参考图默认像素：跟随项目画幅，避免竖屏剧却用 1920x1080 横图。 */
export function resolveAssetImageSize(aspectRatio?: string | null): string {
  const ratio = String(aspectRatio || '16:9').trim()
  if (ratio === '9:16') return '1080x1920'
  if (ratio === '1:1') return '1080x1080'
  return '1920x1080'
}

export async function resolveDramaAssetImageSize(dramaId?: number | null): Promise<string> {
  if (!dramaId) return resolveAssetImageSize('16:9')
  const drama = db.select({ aspectRatio: schema.dramas.aspectRatio })
    .from(schema.dramas)
    .where(and(eq(schema.dramas.id, dramaId), isNull(schema.dramas.deletedAt)))
    .get()
  return resolveAssetImageSize(drama?.aspectRatio)
}
