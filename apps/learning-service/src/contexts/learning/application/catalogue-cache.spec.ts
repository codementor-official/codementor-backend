jest.mock('@codementor/platform', () => ({ RedisService: class {} }));

import type { RedisService } from '@codementor/platform';
import { CatalogueCache, stableKey } from './catalogue-cache';

/** Redis giả trong RAM; `down` mô phỏng Redis tắt (mọi lệnh trả null như RedisService thật). */
function fakeRedis() {
  const store = new Map<string, string>();
  const state = { down: false };
  const redis = {
    get: async (key: string) => (state.down ? null : (store.get(key) ?? null)),
    getJson: async (key: string) => (state.down || !store.has(key) ? null : JSON.parse(store.get(key)!)),
    setJson: async (key: string, value: unknown) => void (state.down || store.set(key, JSON.stringify(value))),
    incr: async (key: string) => {
      if (state.down) return null;
      const next = Number(store.get(key) ?? 0) + 1;
      store.set(key, String(next));
      return next;
    },
  };
  return { cache: new CatalogueCache(redis as unknown as RedisService), state };
}

describe('CatalogueCache', () => {
  it('lần hai cùng bộ lọc đọc từ cache, không chạm DB', async () => {
    const { cache } = fakeRedis();
    const load = jest.fn(async () => ({ items: [{ id: 'c1', updatedAt: '2026-12-01T00:00:00.000Z' }] }));

    const first = await cache.through('list', { level: 'beginner', limit: 12 }, load);
    const second = await cache.through('list', { limit: 12, level: 'beginner' }, load);

    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('bộ lọc khác thì key khác', async () => {
    const { cache } = fakeRedis();
    const load = jest.fn(async () => ({ items: [] }));
    await cache.through('list', { level: 'beginner' }, load);
    await cache.through('list', { level: 'advanced' }, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('invalidate làm lần đọc sau lấy dữ liệu mới', async () => {
    const { cache } = fakeRedis();
    const load = jest.fn().mockResolvedValueOnce({ title: 'cũ' }).mockResolvedValueOnce({ title: 'mới' });

    await cache.through('topics', {}, load);
    await cache.invalidate();

    await expect(cache.through('topics', {}, load)).resolves.toEqual({ title: 'mới' });
  });

  it('Redis tắt thì luôn đọc DB và không ném lỗi', async () => {
    const { cache, state } = fakeRedis();
    state.down = true;
    const load = jest.fn(async () => ({ items: [] }));

    await cache.through('list', {}, load);
    await cache.through('list', {}, load);
    await expect(cache.invalidate()).resolves.toBeUndefined();

    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stableKey bỏ tham số undefined và không phụ thuộc thứ tự', () => {
    expect(stableKey({ b: 1, a: undefined, c: [2, 1] })).toBe(stableKey({ c: [2, 1], b: 1 }));
  });
});
