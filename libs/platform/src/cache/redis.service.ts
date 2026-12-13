import { Global, Injectable, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

/**
 * Redis chỉ giữ thứ dựng lại được: cache và bộ đếm. Không bao giờ là nguồn sự thật.
 *
 * Mọi lệnh đều "fail open": Redis tắt, chưa cấu hình (`REDIS_URL` trống) hay chậm thì trả
 * `null` ngay, nơi gọi đọc thẳng từ DB hoặc đếm trong RAM như trước khi có Redis. Một cache
 * hỏng không được phép làm hỏng API.
 */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis | null;
  private warned = false;

  constructor() {
    const url = process.env.REDIS_URL;
    this.client = url
      ? new Redis(url, {
          // Không xếp hàng lệnh khi mất kết nối: thà bỏ cache còn hơn bắt request chờ.
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
          connectTimeout: 2000,
          commandTimeout: 300,
        })
      : null;
    this.client?.on('error', (error) => {
      if (this.warned) return;
      this.warned = true;
      this.logger.warn(`Redis không dùng được, chạy không cache: ${error.message || error.name}`);
    });
    this.client?.on('ready', () => {
      if (this.warned) this.logger.log('Redis đã kết nối lại');
      this.warned = false;
    });
  }

  async get(key: string): Promise<string | null> {
    return this.run((c) => c.get(key));
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    return raw === null ? null : (JSON.parse(raw) as T);
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.run((c) => c.set(key, JSON.stringify(value), 'EX', ttlSeconds));
  }

  async incr(key: string): Promise<number | null> {
    return this.run((c) => c.incr(key));
  }

  /** Đếm một lượt trong cửa sổ cố định `windowMs`; trả số lượt đã có, `null` nếu không có Redis. */
  async hit(key: string, windowMs: number): Promise<number | null> {
    return this.run(async (c) => {
      const result = await c.multi().incr(key).pexpire(key, windowMs, 'NX').exec();
      return (result?.[0]?.[1] as number | undefined) ?? null;
    });
  }

  /** Số mili giây còn lại của cửa sổ đếm; `null` nếu không biết. */
  async ttlMs(key: string): Promise<number | null> {
    const ms = await this.run((c) => c.pttl(key));
    return ms !== null && ms > 0 ? ms : null;
  }

  onModuleDestroy(): void {
    this.client?.disconnect();
  }

  private async run<T>(command: (client: Redis) => Promise<T>): Promise<T | null> {
    if (!this.client || this.client.status !== 'ready') return null;
    try {
      return await command(this.client);
    } catch (error) {
      this.logger.warn(`Lệnh Redis lỗi, bỏ qua cache: ${(error as Error).message}`);
      return null;
    }
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
