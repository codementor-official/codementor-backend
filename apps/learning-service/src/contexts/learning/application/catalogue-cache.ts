import { Injectable } from '@nestjs/common';
import { RedisService } from '@codementor/platform';

/** Đủ ngắn để giá/khuyến mãi (đổi ở commerce, không qua đây) không lệch lâu; checkout luôn đọc giá từ DB. */
const TTL_SECONDS = 30;
const VERSION_KEY = 'catalogue:version';

/**
 * Cache danh mục khóa học công khai (`GET /courses`, `/courses/topics`): giống nhau với mọi người
 * xem nên dùng chung được. Chi tiết khóa học phụ thuộc người xem nên không cache.
 *
 * Xoá bằng cách tăng version thay vì tìm và xoá từng key: mọi key cũ thành mồ côi và tự hết hạn.
 */
@Injectable()
export class CatalogueCache {
  constructor(private readonly redis: RedisService) {}

  async through<T>(name: string, params: object, load: () => Promise<T>): Promise<T> {
    const version = (await this.redis.get(VERSION_KEY)) ?? '0';
    const key = `catalogue:${version}:${name}:${stableKey(params)}`;
    const cached = await this.redis.getJson<T>(key);
    if (cached !== null) return cached;
    const value = await load();
    await this.redis.setJson(key, value, TTL_SECONDS);
    return value;
  }

  async invalidate(): Promise<void> {
    await this.redis.incr(VERSION_KEY);
  }
}

/** Cùng bộ lọc thì cùng key, bất kể thứ tự tham số trên URL. */
export function stableKey(params: object): string {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}
