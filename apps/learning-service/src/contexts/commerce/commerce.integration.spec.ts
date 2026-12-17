import { randomUUID } from 'node:crypto';
import { PrismaService } from '@codementor/platform';
import type { AuthenticatedUser } from '@codementor/platform';
import { CommerceStore } from './infrastructure/commerce.store';
import { PaymentProviders, mac, vnpCanonical } from './infrastructure/payment-providers';
import { OrdersService } from './application/orders.service';
import { WalletService, MockPayoutAdapter } from './application/wallet.service';
import { CommerceAccessService } from './application/commerce-access.service';
import { PrismaCourseRepository } from '../learning/infrastructure/prisma-course.repository';
import { splitRevenue } from './domain/money';
import { Module, ValidationPipe, VersioningType, UnauthorizedException } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { CommerceController } from './presentation/commerce.controller';
import { CommerceJobs } from './application/commerce.jobs';
import { RevenueAnalyticsService } from './application/revenue-analytics.service';
import { RolesGuard } from '../../../../../libs/platform/src/auth/roles.guard';
import { ResponseInterceptor } from '../../../../../libs/platform/src/http/interceptors/response.interceptor';
jest.mock('jwks-rsa', () => ({ passportJwtSecret: jest.fn() }));

// Explicit opt-in, isolated local database only. Never falls back to DATABASE_URL/.env.
const url = process.env.COMMERCE_TEST_DATABASE_URL;
if (
  url &&
  (!['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
    new URL(url).pathname !== '/commerce_test')
)
  throw new Error('Commerce tests require an isolated local commerce_test database');
const integration = url ? describe : describe.skip;
integration('Commerce transactions (real PostgreSQL)', () => {
  const db = new PrismaService({ datasourceUrl: url! });
  const store = new CommerceStore(db);
  const providers = new PaymentProviders();
  const orders = new OrdersService(store, providers);
  const wallet = new WalletService(store, providers, new MockPayoutAdapter());
  const access = new CommerceAccessService(store);
  let instructor: string;
  let admin: string;
  async function user(role = 'learner') {
    const id = randomUUID();
    await db.$executeRaw`INSERT INTO users(id,email,display_name,role) VALUES (${id}::uuid,${`${id}@test.invalid`},'Commerce test',${role}::platform_role)`;
    return id;
  }
  function actor(id: string, role: AuthenticatedUser['role'] = 'lecturer'): AuthenticatedUser {
    return {
      id,
      externalId: id,
      email: 'test@test.invalid',
      displayName: 'Test',
      role,
      actorType: 'human',
    };
  }
  async function course(price = 200000) {
    const id = randomUUID();
    await db.$executeRaw`INSERT INTO courses(id,slug,title,level,status,created_by,published_at) VALUES (${id}::uuid,${id},'Commerce test','basic','published',${instructor}::uuid,now())`;
    await db.$executeRaw`INSERT INTO course_prices(course_id,price_vnd) VALUES (${id}::uuid,${price})`;
    return id;
  }
  async function purchase() {
    const buyer = await user();
    const id = await course();
    const order = await orders.create(buyer, id, 'mock');
    await orders.mock(buyer, order.id, 'success');
    return { buyer, courseId: id, order };
  }
  function recipient(label: string, testReference: string) {
    return {
      method: 'bank' as const,
      institutionCode: 'VCB',
      accountName: 'COMMERCE TEST',
      accountNumber: '0123456789',
      label,
      testReference,
    };
  }
  async function release(id: string) {
    await db.$executeRaw`UPDATE commerce_orders SET available_at=now()-interval '1 second' WHERE id=${id}::uuid`;
    await wallet.releaseIncome(id);
  }
  async function cleanupFixtures() {
    await db.$transaction(async (tx) => {
      // Posted ledgers are immutable in the application. Integration fixtures still need
      // to be removed so a test run never leaks dozens of "Commerce test" courses into
      // the local catalogue; disabling these triggers is restricted to this guarded DB.
      await tx.$executeRawUnsafe('ALTER TABLE commerce_entries DISABLE TRIGGER USER');
      await tx.$executeRawUnsafe('ALTER TABLE commerce_journals DISABLE TRIGGER USER');
      await tx.$executeRawUnsafe('ALTER TABLE commerce_audit DISABLE TRIGGER USER');
      await tx.$executeRawUnsafe('ALTER TABLE commerce_reconciliation_issues DISABLE TRIGGER USER');
      await tx.$executeRawUnsafe(`DELETE FROM commerce_reconciliation_issues WHERE payment_id IS NULL OR payment_id IN (
        SELECT p.id FROM commerce_payments p JOIN commerce_orders o ON o.id=p.order_id
        JOIN users u ON u.id=o.buyer_id WHERE u.email::text LIKE '%@test.invalid')`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_provider_events WHERE payment_id IN (
        SELECT p.id FROM commerce_payments p JOIN commerce_orders o ON o.id=p.order_id
        WHERE o.buyer_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
          OR o.instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_entries WHERE owner_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
        OR journal_id IN (SELECT j.id FROM commerce_journals j
          LEFT JOIN commerce_orders o ON o.id=j.order_id
          LEFT JOIN commerce_withdrawals w ON w.id=j.withdrawal_id
          LEFT JOIN commerce_refunds r ON r.id=j.refund_id
          WHERE o.buyer_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
             OR o.instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
             OR w.instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
             OR r.requested_by IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_journals WHERE order_id IN (
          SELECT id FROM commerce_orders WHERE buyer_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
            OR instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))
        OR withdrawal_id IN (SELECT id FROM commerce_withdrawals WHERE instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))
        OR refund_id IN (SELECT id FROM commerce_refunds WHERE requested_by IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_refunds WHERE requested_by IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
        OR order_id IN (SELECT id FROM commerce_orders WHERE buyer_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
          OR instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_payments WHERE order_id IN (
        SELECT id FROM commerce_orders WHERE buyer_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
          OR instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM course_access_grants WHERE user_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
        OR course_id IN (SELECT id FROM courses WHERE created_by IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_orders WHERE buyer_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
        OR instructor_id IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid')`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_audit WHERE actor_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_withdrawals WHERE instructor_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')`);
      await tx.$executeRawUnsafe(`DELETE FROM commerce_recipients WHERE user_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')`);
      await tx.$executeRawUnsafe(`DELETE FROM course_enrollments WHERE user_id IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')
        OR course_id IN (SELECT id FROM courses WHERE created_by IN (SELECT id FROM users WHERE email::text LIKE '%@test.invalid'))`);
      await tx.$executeRawUnsafe(`DELETE FROM courses WHERE created_by IN (
        SELECT id FROM users WHERE email::text LIKE '%@test.invalid')`);
      await tx.$executeRawUnsafe(`DELETE FROM users WHERE email::text LIKE '%@test.invalid'`);
      await tx.$executeRawUnsafe('ALTER TABLE commerce_entries ENABLE TRIGGER USER');
      await tx.$executeRawUnsafe('ALTER TABLE commerce_journals ENABLE TRIGGER USER');
      await tx.$executeRawUnsafe('ALTER TABLE commerce_audit ENABLE TRIGGER USER');
      await tx.$executeRawUnsafe('ALTER TABLE commerce_reconciliation_issues ENABLE TRIGGER USER');
    });
  }
  beforeAll(async () => {
    process.env.COMMERCE_MODE = 'mock';
    await db.$connect();
    await db.$executeRawUnsafe(
      'ALTER TABLE course_prices ADD COLUMN IF NOT EXISTS pending_price_vnd INTEGER, ADD COLUMN IF NOT EXISTS pending_price_requested_at TIMESTAMPTZ',
    );
    admin = await user('admin');
  }, 20000);
  beforeEach(async () => {
    instructor = await user('lecturer');
    await db.$executeRaw`UPDATE commerce_policy SET instructor_bps=8000,hold_days=7,minimum_withdrawal=100000,approval_required=true`;
  });
  afterAll(async () => {
    await cleanupFixtures();
    await db.$disconnect();
  }, 20000);
  it('HTTP E2E: authorization, purchase, payout, refund and validation', async () => {
    const buyer = await user();
    const c = await course();
    // Only the identity boundary is stubbed; the real RolesGuard, validation, controller,
    // transaction services and PostgreSQL run. This test module is never in an app module.
    const identities = new Map([
      ['buyer', actor(buyer, 'learner')],
      ['lecturer', actor(instructor)],
      ['admin', actor(admin, 'admin')],
    ]);
    const jobs = new CommerceJobs(store, orders, wallet);
    class Harness {}
    Module({
      controllers: [CommerceController],
      providers: [
        { provide: CommerceStore, useValue: store },
        { provide: OrdersService, useValue: orders },
        { provide: WalletService, useValue: wallet },
        { provide: CommerceAccessService, useValue: access },
        { provide: PaymentProviders, useValue: providers },
        { provide: CommerceJobs, useValue: jobs },
        { provide: RevenueAnalyticsService, useValue: new RevenueAnalyticsService(store) },
      ],
    })(Harness);
    const app = await NestFactory.create<NestFastifyApplication>(Harness, new FastifyAdapter(), {
      logger: false,
    });
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI });
    app.useGlobalGuards(
      {
        canActivate(ctx) {
          const req = ctx.switchToHttp().getRequest();
          const identity = identities.get(req.headers.authorization);
          if (!identity) throw new UnauthorizedException();
          req.user = identity;
          return true;
        },
      },
      new RolesGuard(new Reflector()),
    );
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    app.useGlobalInterceptors(new ResponseInterceptor());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const call = (
      who: string,
      method: 'GET' | 'POST' | 'PUT',
      path: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        method,
        url: '/api/v1/commerce/' + path,
        headers: { authorization: who },
        payload,
      });
    try {
      expect((await call('', 'GET', 'orders')).statusCode).toBe(401);
      expect((await call('buyer', 'GET', 'admin/orders')).statusCode).toBe(403);
      expect((await call('buyer', 'GET', 'wallet')).statusCode).toBe(403);
      expect(
        (await call('buyer', 'POST', 'orders', { courseId: c, provider: 'mock', amount: 1 }))
          .statusCode,
      ).toBe(400);
      expect(
        (
          await call('admin', 'PUT', 'admin/policy', {
            instructorBps: 8000,
            holdDays: 0,
            minimumWithdrawal: 100000,
            approvalRequired: true,
          })
        ).statusCode,
      ).toBe(200);
      const created = await call('buyer', 'POST', 'orders', { courseId: c, provider: 'mock' });
      expect(created.statusCode).toBe(201);
      const order = created.json().data;
      expect((await call('lecturer', 'GET', `orders/${order.id}`)).statusCode).toBe(404);
      const paid = await call('buyer', 'POST', `orders/${order.id}/mock`, { result: 'success' });
      expect(paid.json().data.status).toBe('paid');
      const lecturerOrders = await call('lecturer', 'GET', `wallet/courses/${c}/orders?page=1&status=paid`);
      expect(lecturerOrders.statusCode).toBe(200);
      expect(lecturerOrders.json().data.items[0].buyer.email).toBe(`${buyer}@test.invalid`);
      expect(lecturerOrders.json().data.summary.paidCount).toBe(1);
      const adminOrders = await call('admin', 'GET', `admin/orders?page=1&q=${buyer}%40test.invalid`);
      expect(adminOrders.json().data.items.some((item: { id: string }) => item.id === order.id)).toBe(true);
      expect((await call('buyer', 'GET', `wallet/courses/${c}/orders`)).statusCode).toBe(403);
      await wallet.releaseIncome(order.id);
      expect(
        (
          await call('lecturer', 'PUT', 'wallet/recipient', {
            method: 'bank',
            institutionCode: 'VCB',
            accountName: 'HTTP TEST',
            accountNumber: '0123456789',
            label: 'HTTP recipient',
            testReference: 'TEST-HTTP',
          })
        ).statusCode,
      ).toBe(200);
      const withdrawal = await call('lecturer', 'POST', 'wallet/withdrawals', {
        amount: 160000,
        idempotencyKey: randomUUID(),
        scenario: 'timeout',
      });
      expect(withdrawal.statusCode).toBe(201);
      const id = withdrawal.json().data.id;
      expect(
        (
          await call('buyer', 'POST', `admin/withdrawals/${id}/decide`, {
            approve: true,
            reason: 'Not authorized',
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await call('admin', 'POST', `admin/withdrawals/${id}/decide`, {
            approve: true,
            reason: 'Approved HTTP test',
          })
        ).statusCode,
      ).toBe(201);
      await wallet.processPayout(id);
      expect((await call('lecturer', 'GET', 'wallet')).json().data.balances.reserved).toBe(160000);
      expect(
        (await call('admin', 'POST', `admin/withdrawals/${id}/mock-result`, { result: 'success' }))
          .statusCode,
      ).toBe(201);
      expect(
        (await call('admin', 'POST', `orders/${order.id}/mock`, { result: 'success' })).statusCode,
      ).toBe(404);
      expect(
        (
          await call('admin', 'POST', `admin/orders/${order.id}/refund`, {
            reason: 'Refund HTTP test',
            amount: 1,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await call('admin', 'POST', `admin/orders/${order.id}/refund`, {
            reason: 'Refund HTTP test',
          })
        ).statusCode,
      ).toBe(201);
      expect((await call('buyer', 'GET', `orders/${order.id}`)).json().data.status).toBe(
        'refunded',
      );
      expect((await call('lecturer', 'GET', 'wallet')).json().data.balances.debt).toBe(-160000);
    } finally {
      await app.close();
    }
  }, 30000);
  it('integer rounding always preserves the full amount', () => {
    expect(splitRevenue(100001, 8000)).toEqual({ instructor: 80000, platform: 20001 });
  });
  it('payment callbacks publish one transactional notification', async () => {
    const buyer = await user();
    const externalId = randomUUID();
    await db.$executeRaw`UPDATE users SET external_id=${externalId}::uuid WHERE id=${buyer}::uuid`;
    const c = await course();
    const order = await orders.create(buyer, c, 'mock');
    await orders.mock(buyer, order.id, 'success');
    await orders.mock(buyer, order.id, 'success');
    const [row] = await db.$queryRaw<
      { total: bigint }[]
    >`SELECT count(*) AS total FROM outbox WHERE payload->>'correlationId'=${order.id}`;
    expect(Number(row.total)).toBe(1);
  });
  it('shows buyers only to the course lecturer and notifies that lecturer once', async () => {
    const lecturerExternalId = randomUUID();
    await db.$executeRaw`UPDATE users SET external_id=${lecturerExternalId} WHERE id=${instructor}::uuid`;
    const buyer = await user();
    const c = await course();
    const order = await orders.create(buyer, c, 'mock');
    await orders.mock(buyer, order.id, 'success');
    await orders.mock(buyer, order.id, 'success');
    const own = await orders.listForCourse(instructor, c, 1, { status: 'paid', q: 'Commerce test' });
    expect(own.total).toBe(1);
    expect(own.summary).toEqual({ paidCount: 1, grossAmount: 200000, instructorAmount: 160000 });
    expect(own.items[0].buyer?.email).toBe(`${buyer}@test.invalid`);
    expect((await orders.list(instructor, 1, 'instructor', { status: 'failed' })).total).toBe(0);
    await expect(orders.listForCourse(await user('lecturer'), c, 1, {})).rejects.toThrow();
    const [notification] = await db.$queryRaw<{ total: bigint }[]>`SELECT count(*) AS total FROM outbox WHERE payload->>'correlationId'=${order.id} AND partition_key=${lecturerExternalId}`;
    expect(Number(notification.total)).toBe(1);
  });
  it('unknown refunds retain funds; definitive failure releases once and preserves access', async () => {
    const { buyer, courseId, order } = await purchase();
    const adapter = jest.spyOn(providers, 'refund').mockResolvedValueOnce('unknown');
    let refund: { id: string };
    try {
      refund = await wallet.refund(admin, order.id, 'Test unknown refund');
    } finally {
      adapter.mockRestore();
    }
    await release(order.id);
    expect((await wallet.summary(instructor)).balances.refund_held).toBe(160000);
    expect((await wallet.summary(instructor)).balances.available).toBe(0);
    await wallet.finishRefund(refund.id, 'failure');
    await wallet.finishRefund(refund.id, 'failure');
    await release(order.id);
    expect((await wallet.summary(instructor)).balances.available).toBe(160000);
    expect((await wallet.summary(instructor)).balances.refund_held).toBe(0);
    await expect(access.requireCourse(buyer, courseId)).resolves.toBeUndefined();
  });
  it('free enrollment creates an independent grant; changing to paid preserves it', async () => {
    const buyer = await user();
    const c = await course(0);
    await access.grantFreeOrRequirePurchase(buyer, c);
    await db.$executeRaw`UPDATE course_prices SET price_vnd=200000 WHERE course_id=${c}::uuid`;
    await expect(access.requireCourse(buyer, c)).resolves.toBeUndefined();
    await expect(orders.create(buyer, c, 'mock')).rejects.toThrow();
  });
  it('unowned paid content and other users financial details are forbidden', async () => {
    const buyer = await user();
    const other = await user();
    const c = await course();
    await expect(access.requireCourse(buyer, c)).rejects.toThrow();
    await expect(access.grantFreeOrRequirePurchase(buyer, c)).rejects.toThrow();
    const o = await orders.create(buyer, c, 'mock');
    await expect(orders.detail(other, o.id)).rejects.toThrow();
    await expect(orders.mock(other, o.id, 'success')).rejects.toThrow();
  });
  it('concurrent checkout/callbacks create one order, enrollment and balanced journal', async () => {
    const buyer = await user();
    const c = await course();
    const [a, b] = await Promise.all([
      orders.create(buyer, c, 'mock'),
      orders.create(buyer, c, 'mock'),
    ]);
    expect(a.id).toBe(b.id);
    await Promise.all([orders.mock(buyer, a.id, 'success'), orders.mock(buyer, a.id, 'success')]);
    await orders.mock(buyer, a.id, 'failure');
    expect((await orders.detail(buyer, a.id)).status).toBe('paid');
    const [r] = await db.$queryRaw<
      { n: bigint; s: bigint }[]
    >`SELECT count(*) AS n,sum(amount)::bigint AS s FROM commerce_entries e JOIN commerce_journals j ON j.id=e.journal_id WHERE j.order_id=${a.id}::uuid`;
    expect(Number(r.n)).toBe(3);
    expect(Number(r.s)).toBe(0);
    expect((await access.offer(buyer, c)).owned).toBe(true);
  });
  it('price and policy updates do not change an existing order', async () => {
    const buyer = await user();
    const c = await course();
    const o = await orders.create(buyer, c, 'mock');
    await db.$executeRaw`UPDATE course_prices SET price_vnd=900000 WHERE course_id=${c}::uuid`;
    await db.$executeRaw`UPDATE commerce_policy SET instructor_bps=6000,hold_days=1`;
    const paid = await orders.mock(buyer, o.id, 'success');
    expect(paid.amount).toBe(200000);
    expect(paid.instructorAmount).toBe(160000);
    expect(paid.instructorBps).toBe(8000);
  });
  it.each(['failure', 'cancelled'] as const)(
    '%s does not grant access or record revenue',
    async (result) => {
      const buyer = await user();
      const c = await course();
      const o = await orders.create(buyer, c, 'mock');
      const r = await orders.mock(buyer, o.id, result);
      expect(r.status).toBe(result === 'failure' ? 'failed' : result);
      expect((await access.offer(buyer, c)).owned).toBe(false);
      expect((await wallet.summary(instructor)).balances.pending).toBe(0);
    },
  );
  it('a buyer can drop a pending order and buy again at the current price; a paid order cannot be dropped', async () => {
    const buyer = await user();
    const c = await course(200000);
    const first = await orders.create(buyer, c, 'mock');
    await access.setPromotion(actor(admin, 'admin'), c, campaign(140000));
    // Đơn đang chờ giữ giá lúc đặt, kể cả khi bấm mua lại.
    expect(await orders.create(buyer, c, 'mock')).toMatchObject({ id: first.id, amount: 200000 });
    await expect(orders.cancel(await user(), first.id)).rejects.toThrow();
    expect(await orders.cancel(buyer, first.id)).toMatchObject({ status: 'cancelled', payment: { status: 'cancelled' } });
    expect((await orders.cancel(buyer, first.id)).status).toBe('cancelled');
    const second = await orders.create(buyer, c, 'mock');
    expect(second.amount).toBe(140000);
    await orders.mock(buyer, second.id, 'success');
    await expect(orders.cancel(buyer, second.id)).rejects.toThrow('thanh toán');
    // Tiền tới sau khi huỷ: vào diện kiểm tra, không cấp thêm quyền.
    expect((await orders.mock(buyer, first.id, 'success')).status).toBe('review');
  });
  it('refuses a promotion whose end date has passed', async () => {
    const c = await course();
    const past = { ...campaign(), startsAt: new Date(Date.now() - 2 * 86400000).toISOString(), endsAt: new Date(Date.now() - 86400000).toISOString() };
    await expect(access.setPromotion(actor(instructor), c, past)).rejects.toThrow('đã qua');
    await expect(access.setPromotion(actor(admin, 'admin'), c, past)).rejects.toThrow('đã qua');
    await expect(access.requestPromotionsBatch(actor(instructor), { ...past, courseIds: [c], discountPercent: 10 })).rejects.toThrow('đã qua');
  });
  it('late success enters review once and never grants access; can be fully refunded', async () => {
    const buyer = await user();
    const c = await course();
    const o = await orders.create(buyer, c, 'mock');
    await db.$executeRaw`UPDATE commerce_orders SET expires_at=now()-interval '1 second' WHERE id=${o.id}::uuid`;
    await orders.mock(buyer, o.id, 'success');
    await orders.apply(
      'mock',
      {
        paymentId: o.payment.id,
        amount: o.amount,
        reference: `mock-${o.payment.id}`,
        result: 'success',
        fingerprint: randomUUID(),
      },
      true,
    );
    expect((await orders.detail(buyer, o.id)).status).toBe('review');
    expect((await access.offer(buyer, c)).owned).toBe(false);
    expect((await wallet.summary(instructor)).balances.pending).toBe(160000);
    await wallet.refund(admin, o.id, 'Late payment test');
    expect((await orders.detail(buyer, o.id)).status).toBe('refunded');
  });
  it('wrong amount is rejected without side effects', async () => {
    const buyer = await user();
    const c = await course();
    const o = await orders.create(buyer, c, 'mock');
    await expect(
      orders.apply('mock', {
        paymentId: o.payment.id,
        amount: 1,
        reference: 'invalid',
        result: 'success',
        fingerprint: randomUUID(),
      }),
    ).rejects.toThrow();
    expect((await orders.detail(buyer, o.id)).status).toBe('pending');
  });
  it('hold/reconciliation gating and repeated release do not duplicate balances', async () => {
    const { order } = await purchase();
    await wallet.releaseIncome(order.id);
    expect((await wallet.summary(instructor)).balances.available).toBe(0);
    await db.$executeRaw`UPDATE commerce_payments SET reconciled_at=NULL WHERE order_id=${order.id}::uuid`;
    await release(order.id);
    expect((await wallet.summary(instructor)).balances.available).toBe(0);
    await db.$executeRaw`UPDATE commerce_payments SET reconciled_at=now() WHERE order_id=${order.id}::uuid`;
    await Promise.all([wallet.releaseIncome(order.id), wallet.releaseIncome(order.id)]);
    expect((await wallet.summary(instructor)).balances.available).toBe(160000);
  });
  it('withdraw minimum/balance/concurrency/idempotency and recipient snapshot', async () => {
    const { order } = await purchase();
    await release(order.id);
    await wallet.recipient(instructor, recipient('Original', 'TEST-ORIGINAL'));
    await expect(wallet.withdraw(instructor, 99999, randomUUID(), 'success')).rejects.toThrow();
    await expect(wallet.withdraw(instructor, 999999, randomUUID(), 'success')).rejects.toThrow();
    const key = randomUUID();
    const results = await Promise.allSettled([
      wallet.withdraw(instructor, 100000, key, 'success'),
      wallet.withdraw(instructor, 100000, randomUUID(), 'success'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const done = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<
      Awaited<ReturnType<typeof wallet.withdraw>>
    >;
    await wallet.recipient(instructor, recipient('Changed', 'TEST-CHANGED'));
    expect((done.value.recipient as { label: string }).label).toBe('Original');
    expect((await wallet.summary(instructor)).balances.reserved).toBe(100000);
    await wallet.decide(admin, done.value.id, false, 'Rejected for test');
    expect((await wallet.summary(instructor)).balances.available).toBe(160000);
    await expect(wallet.decide(admin, done.value.id, false, 'Duplicate reject')).rejects.toThrow();
  });
  it.each(['success', 'failure', 'pending', 'timeout'] as const)(
    'mock payout %s retains/releases money correctly and survives duplicates',
    async (scenario) => {
      const { order } = await purchase();
      await release(order.id);
      await wallet.recipient(instructor, recipient('Payout', 'TEST-PAYOUT'));
      const key = randomUUID();
      const w = await wallet.withdraw(instructor, 100000, key, scenario);
      expect((await wallet.withdraw(instructor, 100000, key, scenario)).id).toBe(w.id);
      await wallet.decide(admin, w.id, true, 'Approved for test');
      await Promise.all([wallet.processPayout(w.id), wallet.processPayout(w.id)]);
      const before = (await wallet.summary(instructor)).balances;
      if (scenario === 'success') {
        expect(before.paid).toBe(100000);
        expect(before.reserved).toBe(0);
      } else if (scenario === 'failure') {
        expect(before.available).toBe(160000);
        expect(before.reserved).toBe(0);
      } else {
        expect(before.reserved).toBe(100000);
        await wallet.finishPayout(w.id, 'success');
        expect((await wallet.summary(instructor)).balances.paid).toBe(100000);
      }
      await wallet.finishPayout(w.id, 'success');
      await wallet.finishPayout(w.id, 'failure');
      expect((await wallet.summary(instructor)).balances.reserved).toBe(0);
    },
  );
  it.each(['pending', 'available', 'paid'] as const)(
    'full refund after income %s preserves ledger and independent grants',
    async (state) => {
      const { buyer, courseId, order } = await purchase();
      if (state !== 'pending') await release(order.id);
      if (state === 'paid') {
        await wallet.recipient(instructor, recipient('Refund test', 'TEST-REFUND'));
        const w = await wallet.withdraw(instructor, 160000, randomUUID(), 'success');
        await wallet.decide(admin, w.id, true, 'Approved test');
        await wallet.processPayout(w.id);
      }
      await db.$executeRaw`INSERT INTO course_access_grants(user_id,course_id,source) VALUES (${buyer}::uuid,${courseId}::uuid,'manual')`;
      const refund = await wallet.refund(admin, order.id, 'Full refund test');
      await wallet.finishRefund(refund.id, 'success');
      expect((await orders.detail(buyer, order.id)).status).toBe('refunded');
      expect((await access.offer(buyer, courseId)).owned).toBe(true);
      const b = (await wallet.summary(instructor)).balances;
      expect(b.pending).toBe(0);
      expect(b.available).toBe(0);
      expect(b.debt).toBe(state === 'paid' ? -160000 : 0);
      expect(b.paid).toBe(state === 'paid' ? 160000 : 0);
    },
  );
  it('refund removes only purchased access and future income offsets debt', async () => {
    const { buyer, courseId, order } = await purchase();
    await release(order.id);
    await wallet.recipient(instructor, recipient('Debt', 'TEST-DEBT'));
    const w = await wallet.withdraw(instructor, 160000, randomUUID(), 'success');
    await wallet.decide(admin, w.id, true, 'Approved test');
    await wallet.processPayout(w.id);
    await wallet.refund(admin, order.id, 'Refund debt test');
    await expect(access.requireCourse(buyer, courseId)).rejects.toThrow();
    const next = await purchase();
    await release(next.order.id);
    expect((await wallet.summary(instructor)).balances.debt).toBe(0);
    expect((await wallet.summary(instructor)).balances.available).toBe(0);
  });
  it('database rejects unbalanced journals and mutation of posted entries', async () => {
    const { order } = await purchase();
    await expect(
      db.$executeRaw`UPDATE commerce_entries SET amount=1 WHERE journal_id IN (SELECT id FROM commerce_journals WHERE order_id=${order.id}::uuid)`,
    ).rejects.toThrow();
    await expect(
      store.transaction(async (tx) => {
        const [j] = await tx.$queryRaw<
          { id: string }[]
        >`INSERT INTO commerce_journals(event_key) VALUES (${randomUUID()}) RETURNING id`;
        await tx.$executeRaw`INSERT INTO commerce_entries(journal_id,account,amount) VALUES (${j.id}::uuid,'clearing',1)`;
      }),
    ).rejects.toThrow();
  });
  it('keeps a published price pending until admin approves the resubmission', async () => {
    const c = await course();
    await expect(access.setPrice(actor(await user('lecturer')), c, 1)).rejects.toThrow();
    await expect(access.setPrice(actor(instructor), c, 250000)).resolves.toMatchObject({
      priceVnd: 200000,
      pendingPriceVnd: 250000,
      requiresReview: true,
    });
    expect(await access.offer(instructor, c)).toMatchObject({
      priceVnd: 200000,
      pendingPriceVnd: 250000,
    });
    expect((await access.offer(await user(), c)).pendingPriceVnd).toBeNull();
    await access.applyApprovedPrice(c, admin);
    expect(await access.offer(instructor, c)).toMatchObject({
      priceVnd: 250000,
      pendingPriceVnd: null,
    });
  });
  it('requires admin approval before applying a lecturer promotion', async () => {
    const buyer = await user();
    const c = await course(200000);
    const now = Date.now();
    const submitted = await access.setPromotion(actor(instructor), c, {
      salePriceVnd: 150000,
      label: 'Ưu đãi kiểm thử',
      startsAt: new Date(now - 60000).toISOString(),
      endsAt: new Date(now + 86400000).toISOString(),
      isActive: true,
    });

    expect(submitted).toMatchObject({ submittedForReview: true, status: 'pending' });
    expect(submitted.requestId).toBeDefined();
    expect(await access.offer(buyer, c)).toMatchObject({
      priceVnd: 200000,
      promotion: null,
    });
    await access.decidePromotionRequest(
      actor(admin, 'admin'),
      submitted.requestId!,
      true,
      'Nội dung và thời gian phù hợp',
    );

    const offer = await access.offer(buyer, c);
    expect(offer).toMatchObject({
      priceVnd: 150000,
      listPriceVnd: 200000,
      salePriceVnd: 150000,
      savingsVnd: 50000,
      discountPercent: 25,
      promotion: { label: 'Ưu đãi kiểm thử', isActive: true },
    });
    expect((await orders.create(buyer, c, 'mock')).amount).toBe(150000);

    const removal = await access.removePromotion(actor(instructor), c);
    expect(removal).toMatchObject({ submittedForReview: true, status: 'pending' });
    expect(removal.requestId).toBeDefined();
    expect((await access.offer(buyer, c)).priceVnd).toBe(150000);
    await access.decidePromotionRequest(
      actor(admin, 'admin'),
      removal.requestId!,
      true,
      'Đồng ý gỡ ưu đãi',
    );
    expect(await access.offer(buyer, c)).toMatchObject({
      priceVnd: 200000,
      listPriceVnd: 200000,
      salePriceVnd: null,
      discountPercent: 0,
      promotion: null,
    });
  });
  it('lets admin manage promotions directly without creating an approval request', async () => {
    const buyer = await user();
    const c = await course(300000);
    const now = Date.now();
    await access.setPromotion(actor(admin, 'admin'), c, {
      salePriceVnd: 240000,
      label: 'Ưu đãi do Admin quản lý',
      startsAt: new Date(now - 60000).toISOString(),
      endsAt: new Date(now + 86400000).toISOString(),
      isActive: true,
    });
    expect(await access.offer(buyer, c)).toMatchObject({
      priceVnd: 240000,
      listPriceVnd: 300000,
      promotion: { label: 'Ưu đãi do Admin quản lý' },
    });
    await access.removePromotion(actor(admin, 'admin'), c);
    expect(await access.offer(buyer, c)).toMatchObject({
      priceVnd: 300000,
      promotion: null,
    });
  });
  it('lets admin apply one campaign to multiple paid courses', async () => {
    const buyer = await user();
    const first = await course(100000);
    const second = await course(250000);
    const now = Date.now();
    await expect(access.setPromotionsBatch(actor(instructor), {
      courseIds: [first, second],
      discountPercent: 20,
      label: 'Ưu đãi theo nhóm',
      startsAt: new Date(now - 60000).toISOString(),
      endsAt: new Date(now + 86400000).toISOString(),
      isActive: true,
    })).rejects.toThrow();
    expect(await access.setPromotionsBatch(actor(admin, 'admin'), {
      courseIds: [first, second],
      discountPercent: 20,
      label: 'Ưu đãi theo nhóm',
      startsAt: new Date(now - 60000).toISOString(),
      endsAt: new Date(now + 86400000).toISOString(),
      isActive: true,
    })).toEqual({ updated: 2 });
    expect(await access.offer(buyer, first)).toMatchObject({ priceVnd: 80000 });
    expect(await access.offer(buyer, second)).toMatchObject({ priceVnd: 200000 });
  });
  it('lets a lecturer submit multiple owned courses for approval without changing public prices', async () => {
    const buyer = await user();
    const first = await course(120000);
    const second = await course(300000);
    const now = Date.now();
    const result = await access.requestPromotionsBatch(actor(instructor), {
      courseIds: [first, second],
      discountPercent: 25,
      label: 'Ưu đãi của giảng viên',
      startsAt: new Date(now - 60000).toISOString(),
      endsAt: new Date(now + 86400000).toISOString(),
      isActive: true,
    });
    expect(result.submitted).toBe(2);
    expect(result.requestIds).toHaveLength(2);
    expect(await access.offer(buyer, first)).toMatchObject({ priceVnd: 120000, promotion: null });
    expect(await access.offer(buyer, second)).toMatchObject({ priceVnd: 300000, promotion: null });
    await access.decidePromotionRequest(
      actor(admin, 'admin'),
      (await access.promotions(instructor, false)).find((item) => item.courseId === first)!.promotionRequest!.id,
      true,
      'Chương trình hợp lệ',
    );
    expect(await access.offer(buyer, first)).toMatchObject({ priceVnd: 90000 });
    expect(await access.offer(buyer, second)).toMatchObject({ priceVnd: 300000 });
  });
  function campaign(salePriceVnd = 150000) {
    return { salePriceVnd, label: 'Ưu đãi consistency', startsAt: new Date(Date.now() - 60000).toISOString(),
      endsAt: new Date(Date.now() + 86400000).toISOString(), isActive: true };
  }
  it('published courses returned for edits keep active pricing unchanged', async () => {
    const c = await course();
    await db.$executeRaw`UPDATE courses SET status='rejected' WHERE id=${c}::uuid`;
    await access.setPrice(actor(instructor), c, 300000);
    const [row] = await db.$queryRaw<{ price_vnd: number; pending_price_vnd: number }[]>`SELECT * FROM course_prices WHERE course_id=${c}::uuid`;
    expect(row).toMatchObject({ price_vnd: 200000, pending_price_vnd: 300000 });
  });
  it('a standalone proposal is replaced by the one paired with the new price', async () => {
    const c = await course();
    const proposed = await access.setPromotion(actor(instructor), c, campaign());
    await access.setPrice(actor(instructor), c, 300000, { mode: 'keep_price' });
    await expect(access.decidePromotionRequest(actor(admin, 'admin'), proposed.requestId!, true, 'Duyệt')).rejects.toThrow();
    await access.applyApprovedPrice(c, admin);
    await expect(access.decidePromotionRequest(actor(admin, 'admin'), proposed.requestId!, true, 'Duyệt')).rejects.toThrow();
    // The proposal travelled with the new price instead of staying behind, unapprovable.
    expect(await access.offer(await user(), c)).toMatchObject({ listPriceVnd: 300000, priceVnd: 150000 });
  });
  it('concurrent joint approvals apply one configuration and advance the version once', async () => {
    const c = await course();
    await access.setPrice(actor(instructor), c, 300000);
    await access.setPromotion(actor(instructor), c, campaign(240000));
    const results = await Promise.all([access.applyApprovedPrice(c, admin), access.applyApprovedPrice(c, admin)]);
    expect(results.filter((result) => result.applied)).toHaveLength(1);
    const [price] = await db.$queryRaw<{ version: number }[]>`SELECT version FROM course_prices WHERE course_id=${c}::uuid`;
    expect(price.version).toBe(2);
    expect((await access.offer(await user(), c)).priceVnd).toBe(240000);
  });
  it.each(['approve', 'reject'] as const)('joint price/promotion %s is atomic with course moderation', async (decision) => {
    const c = await course();
    await access.setPromotion(actor(admin, 'admin'), c, campaign(150000));
    await access.setPrice(actor(instructor), c, 300000, { mode: 'keep_price' });
    const proposed = await access.setPromotion(actor(instructor), c, campaign(240000));
    expect((await access.offer(await user(), c)).priceVnd).toBe(150000);
    await expect(access.decidePromotionRequest(actor(admin, 'admin'), proposed.requestId!, true, 'Duyệt riêng')).rejects.toThrow('Duyệt khóa học');
    await db.$executeRaw`UPDATE courses SET status='pending_review' WHERE id=${c}::uuid`;
    const repository = new PrismaCourseRepository(db, access);
    const entity = (await repository.findById(c))!;
    const expectedUpdatedAt = entity.updatedAt;
    expect(entity.moderate(decision, decision === 'reject' ? 'Không hợp lệ' : null).isFail).toBe(false);
    await repository.save(entity, { approve: decision === 'approve', actorId: admin, reason: 'Kiểm thử cấu hình', expectedUpdatedAt });
    const [price] = await db.$queryRaw<{ price_vnd: number; pending_price_vnd: number | null }[]>`SELECT * FROM course_prices WHERE course_id=${c}::uuid`;
    expect(price.price_vnd).toBe(decision === 'approve' ? 300000 : 200000);
    // Course rejection is about content: the price proposal stays in its own queue.
    expect(price.pending_price_vnd).toBe(decision === 'approve' ? null : 300000);
    const [promotion] = await db.$queryRaw<{ sale_price_vnd: number }[]>`SELECT * FROM course_promotions WHERE course_id=${c}::uuid`;
    expect(promotion.sale_price_vnd).toBe(decision === 'approve' ? 240000 : 150000);
    const [request] = await db.$queryRaw<{ status: string }[]>`SELECT status FROM course_promotion_requests WHERE id=${proposed.requestId}::uuid`;
    expect(request.status).toBe(decision === 'approve' ? 'approved' : 'pending');
  });
  it('rejecting linked promotion rejects its pending price and preserves public configuration', async () => {
    const c = await course();
    await access.setPromotion(actor(admin, 'admin'), c, campaign());
    await access.setPrice(actor(instructor), c, 300000, { mode: 'keep_price' });
    const request = await access.setPromotion(actor(instructor), c, campaign(250000));
    await access.decidePromotionRequest(actor(admin, 'admin'), request.requestId!, false, 'Từ chối cả cấu hình');
    expect(await access.offer(await user(), c)).toMatchObject({ listPriceVnd: 200000, priceVnd: 150000, pendingPriceVnd: null });
    await access.applyApprovedPrice(c, admin);
    expect((await access.offer(await user(), c)).priceVnd).toBe(150000);
  });
  it('rollback during course save also rolls back approved price and promotion', async () => {
    const c = await course();
    await access.setPrice(actor(instructor), c, 300000);
    const request = await access.setPromotion(actor(instructor), c, campaign(250000));
    await db.$executeRaw`UPDATE courses SET status='pending_review' WHERE id=${c}::uuid`;
    const repository = new PrismaCourseRepository(db, access);
    const entity = (await repository.findById(c))!;
    const expectedUpdatedAt = entity.updatedAt;
    entity.moderate('approve', null);
    // Ép một lỗi FK giữa transaction. Không đi qua `edit()`: sửa khoá vừa công khai giờ vào bản
    // chờ duyệt (`pending_revision`), nên tag lạ không bao giờ chạm `course_tags`.
    (entity as unknown as { props: { tagIds: string[] } }).props.tagIds = [randomUUID()];
    await expect(repository.save(entity, { approve: true, actorId: admin, reason: 'Duyệt', expectedUpdatedAt })).rejects.toThrow();
    const [row] = await db.$queryRaw<{ status: string; price_vnd: number; pending_price_vnd: number }[]>`SELECT c.status::text,p.* FROM courses c JOIN course_prices p ON p.course_id=c.id WHERE c.id=${c}::uuid`;
    expect(row).toMatchObject({ status: 'pending_review', price_vnd: 200000, pending_price_vnd: 300000 });
    const [req] = await db.$queryRaw<{ status: string }[]>`SELECT status FROM course_promotion_requests WHERE id=${request.requestId}::uuid`;
    expect(req.status).toBe('pending');
  });
  it('checkout snapshots approved prices and promotions and rejects order term mutation', async () => {
    const buyer = await user(); const c = await course();
    await access.setPromotion(actor(admin, 'admin'), c, campaign());
    await access.setPrice(actor(instructor), c, 300000, { mode: 'keep_price' });
    const o = await orders.create(buyer, c, 'mock');
    expect(o.pricingSnapshot).toMatchObject({ originalPriceVnd: 200000, discountVnd: 50000, finalAmountVnd: 150000, priceVersion: 1, promotion: { salePriceVnd: 150000 } });
    await access.applyApprovedPrice(c, admin);
    await access.setPromotion(actor(admin, 'admin'), c, campaign(240000));
    expect((await orders.mock(buyer, o.id, 'success')).pricingSnapshot).toEqual(o.pricingSnapshot);
    expect((await orders.detail(buyer, o.id)).amount).toBe(150000);
    await expect(db.$executeRaw`UPDATE commerce_orders SET amount=1 WHERE id=${o.id}::uuid`).rejects.toThrow();
  });
  const live = async (list: number, sale: number) => {
    const c = await course(list);
    await access.setPromotion(actor(admin, 'admin'), c, campaign(sale));
    return c;
  };
  // Giá lưu trên khoá đã công khai là nháp; "Gửi duyệt" khoá học (learning) mới đưa nó tới Admin.
  const send = (c: string) =>
    db.$executeRaw`UPDATE course_prices SET pending_price_requested_at=now() WHERE course_id=${c}::uuid AND pending_price_vnd IS NOT NULL`;
  const decide = async (c: string, decision: 'approve' | 'reject', reason = 'Kiểm thử') =>
    access.decidePriceReview(actor(admin, 'admin'), c, { decision, reason,
      expectedUpdatedAt: (await access.priceReview(c))!.updatedAt });

  it('refuses to change a price with a live promotion until the lecturer says what happens to it', async () => {
    const c = await live(1000000, 750000);
    await expect(access.setPrice(actor(instructor), c, 2000000)).rejects.toThrow('khuyến mãi');
    await expect(access.setPrice(actor(instructor), c, 500000, { mode: 'keep_price' })).rejects.toThrow('thấp hơn');
    await expect(access.setPrice(actor(instructor), c, 2000000, { mode: 'custom' })).rejects.toThrow();
    expect((await access.offer(instructor, c)).pendingPriceVnd).toBeNull();
  });
  it.each([
    ['keep_percent', undefined, 1500000],
    ['keep_price', undefined, 750000],
    ['custom', 1200000, 1200000],
    ['remove', undefined, null],
  ] as const)('price change with %s is reviewed and applied as one configuration', async (mode, salePriceVnd, sale) => {
    const c = await live(1000000, 750000);
    await access.setPrice(actor(instructor), c, 2000000, { mode, salePriceVnd });
    expect(await access.priceReview(c)).toBeNull();
    await send(c);
    // Course stays published and sells at the old terms while waiting.
    expect(await access.offer(await user(), c)).toMatchObject({ listPriceVnd: 1000000, priceVnd: 750000 });
    expect(await access.priceReview(c)).toMatchObject({
      current: { listPriceVnd: 1000000, promotion: { salePriceVnd: 750000 } },
      proposed: { listPriceVnd: 2000000, promotion: sale === null ? null : { salePriceVnd: sale } },
    });
    expect((await access.priceReviews()).items.map((item) => item.id)).toContain(c);
    await decide(c, 'approve');
    expect(await access.offer(await user(), c)).toMatchObject({ listPriceVnd: 2000000, priceVnd: sale ?? 2000000, salePriceVnd: sale });
    expect(await access.priceReview(c)).toBeNull();
    const [row] = await db.$queryRaw<{ status: string }[]>`SELECT status::text FROM courses WHERE id=${c}::uuid`;
    expect(row.status).toBe('published');
  });
  it('rejecting a price review keeps the public configuration', async () => {
    const c = await live(1000000, 750000);
    await access.setPrice(actor(instructor), c, 2000000, { mode: 'keep_percent' });
    await send(c);
    await expect(decide(c, 'reject', '  ')).rejects.toThrow('lý do');
    await decide(c, 'reject', 'Giá quá cao');
    expect(await access.offer(instructor, c)).toMatchObject({ listPriceVnd: 1000000, priceVnd: 750000, pendingPriceVnd: null });
  });
  it('refuses a decision on a review that changed after the admin opened it', async () => {
    const c = await course();
    await access.setPrice(actor(instructor), c, 300000);
    await send(c);
    const seen = (await access.priceReview(c))!.updatedAt;
    await access.setPrice(actor(instructor), c, 400000);
    await send(c);
    await expect(access.decidePriceReview(actor(admin, 'admin'), c, { decision: 'approve', expectedUpdatedAt: seen })).rejects.toThrow('thay đổi');
    await expect(access.decidePriceReview(actor(instructor), c, { decision: 'approve' })).rejects.toThrow();
  });
  it('a promotion-only proposal goes through the same queue', async () => {
    const c = await course();
    await access.setPromotion(actor(instructor), c, campaign());
    expect(await access.priceReview(c)).toMatchObject({ current: { promotion: null }, proposed: { listPriceVnd: 200000, promotion: { salePriceVnd: 150000 } } });
    await decide(c, 'approve');
    expect((await access.offer(await user(), c)).priceVnd).toBe(150000);
  });
  it('changing the price twice keeps the promotion proposal, scaled from the first proposal', async () => {
    const c = await live(1000000, 750000);
    await access.setPrice(actor(instructor), c, 2000000, { mode: 'keep_percent' });
    await access.setPrice(actor(instructor), c, 4000000, { mode: 'keep_percent' });
    await send(c);
    expect(await access.priceReview(c)).toMatchObject({ proposed: { listPriceVnd: 4000000, promotion: { salePriceVnd: 3000000 } } });
  });
  it('a pending promotion proposal follows a later price change instead of becoming unapprovable', async () => {
    const c = await course(1000000);
    await access.setPromotion(actor(instructor), c, campaign(750000));
    await access.setPrice(actor(instructor), c, 2000000, { mode: 'keep_percent' });
    await send(c);
    await decide(c, 'approve');
    expect((await access.offer(await user(), c)).priceVnd).toBe(1500000);
  });
  it.each(['cancel', 'resave'] as const)('lecturer can withdraw a price proposal (%s)', async (how) => {
    const c = await live(1000000, 750000);
    await access.setPrice(actor(instructor), c, 2000000, { mode: 'keep_percent' });
    if (how === 'cancel') await access.cancelPrice(actor(instructor), c);
    else await access.setPrice(actor(instructor), c, 1000000);
    expect(await access.priceReview(c)).toBeNull();
    expect(await access.offer(instructor, c)).toMatchObject({ pendingPriceVnd: null, priceVnd: 750000, promotionRequest: null });
  });
  it('a free price drops the promotion without asking', async () => {
    const c = await live(1000000, 750000);
    await access.setPrice(actor(instructor), c, 0);
    await send(c);
    expect(await access.priceReview(c)).toMatchObject({ proposed: { listPriceVnd: 0, promotion: null } });
    await decide(c, 'approve');
    expect(await access.offer(instructor, c)).toMatchObject({ priceVnd: 0, salePriceVnd: null });
  });
  it('draft course: price applies directly and the chosen promotion rule is honoured', async () => {
    const c = await live(1000000, 750000);
    await db.$executeRaw`UPDATE courses SET status='draft',published_at=NULL WHERE id=${c}::uuid`;
    await expect(access.setPrice(actor(instructor), c, 2000000)).rejects.toThrow('khuyến mãi');
    await access.setPrice(actor(instructor), c, 2000000, { mode: 'keep_percent' });
    expect(await access.offer(instructor, c)).toMatchObject({ listPriceVnd: 2000000, priceVnd: 1500000, pendingPriceVnd: null });
    await access.setPrice(actor(instructor), c, 3000000, { mode: 'custom', salePriceVnd: 1000000 });
    expect(await access.offer(instructor, c)).toMatchObject({ priceVnd: 3000000, promotionRequest: { salePriceVnd: 1000000, status: 'pending' } });
  });
  it('a saved price on a published course stays a draft until the lecturer sends it', async () => {
    const c = await course();
    await access.setPrice(actor(instructor), c, 300000);
    expect(await access.offer(instructor, c)).toMatchObject({ listPriceVnd: 200000, pendingPriceVnd: 300000 });
    expect(await access.priceReview(c)).toBeNull();
    expect((await access.priceReviews()).items.map((item) => item.id)).not.toContain(c);
    // Gửi khuyến mãi tính trên giá nháp là gửi luôn giá đó.
    await access.setPromotion(actor(instructor), c, campaign(250000));
    expect(await access.priceReview(c)).toMatchObject({ proposed: { listPriceVnd: 300000, promotion: { salePriceVnd: 250000 } } });
  });
  it('a live course resubmitted for review locks its price and shows the draft with the course', async () => {
    const c = await course();
    await access.setPrice(actor(instructor), c, 300000);
    await db.$executeRaw`UPDATE courses SET review_requested_at=now() WHERE id=${c}::uuid`;
    await expect(access.setPrice(actor(instructor), c, 400000)).rejects.toThrow('chờ duyệt');
    // Màn duyệt khoá đọc giá nháp; hàng chờ giá thì không, và không duyệt giá tách khỏi khoá được.
    expect(await access.priceReview(c)).toMatchObject({ courseStatus: 'pending_review', proposed: { listPriceVnd: 300000 } });
    expect((await access.priceReviews()).items.map((item) => item.id)).not.toContain(c);
    await expect(decide(c, 'approve')).rejects.toThrow('khóa học');
  });
  it('a price proposal on a course under content review is approved with the course only', async () => {
    const c = await course();
    await access.setPrice(actor(instructor), c, 300000);
    await send(c);
    await db.$executeRaw`UPDATE courses SET status='pending_review' WHERE id=${c}::uuid`;
    expect((await access.priceReviews()).items.map((item) => item.id)).not.toContain(c);
    expect(await access.priceReview(c)).not.toBeNull();
    await expect(decide(c, 'approve')).rejects.toThrow('khóa học');
  });
  it('a promotion on an unpublished course waits for the course and is applied by its approval', async () => {
    const c = await course();
    await db.$executeRaw`UPDATE courses SET status='draft',published_at=NULL WHERE id=${c}::uuid`;
    const queued = async () => (await access.priceReviews()).items.map((item) => item.id);
    await access.setPromotion(actor(instructor), c, campaign());
    // Khoá chưa gửi duyệt: chưa phải việc của Admin.
    expect(await access.priceReview(c)).toBeNull();
    expect(await queued()).not.toContain(c);
    await db.$executeRaw`UPDATE courses SET status='pending_review' WHERE id=${c}::uuid`;
    // Đã gửi: thấy ở màn duyệt khoá, không thành mục thứ hai, không đổi hay duyệt tách ra được.
    expect(await access.priceReview(c)).toMatchObject({ proposed: { promotion: { salePriceVnd: 150000 } } });
    expect(await queued()).not.toContain(c);
    await expect(decide(c, 'approve')).rejects.toThrow('khóa học');
    await expect(access.setPromotion(actor(instructor), c, campaign(10000))).rejects.toThrow('chờ duyệt');
    await expect(access.removePromotion(actor(instructor), c)).rejects.toThrow('chờ duyệt');
    await expect(access.requestPromotionsBatch(actor(instructor), { ...campaign(), courseIds: [c], discountPercent: 90 })).rejects.toThrow('chờ duyệt');
    const repository = new PrismaCourseRepository(db, access);
    const entity = (await repository.findById(c))!;
    const expectedUpdatedAt = entity.updatedAt;
    expect(entity.moderate('approve', null).isFail).toBe(false);
    await repository.save(entity, { approve: true, actorId: admin, reason: 'Đã duyệt', expectedUpdatedAt });
    expect(await access.offer(await user(), c)).toMatchObject({ listPriceVnd: 200000, priceVnd: 150000 });
    expect(await access.priceReview(c)).toBeNull();
  });
  it('rejecting a course keeps its promotion waiting for the next submission', async () => {
    const c = await course();
    await access.setPromotion(actor(instructor), c, campaign());
    await db.$executeRaw`UPDATE courses SET status='pending_review',published_at=NULL WHERE id=${c}::uuid`;
    const repository = new PrismaCourseRepository(db, access);
    const entity = (await repository.findById(c))!;
    const expectedUpdatedAt = entity.updatedAt;
    entity.moderate('reject', 'Thiếu nội dung');
    await repository.save(entity, { approve: false, actorId: admin, reason: 'Thiếu nội dung', expectedUpdatedAt });
    expect(await access.offer(instructor, c)).toMatchObject({ priceVnd: 200000, promotionRequest: { status: 'pending', salePriceVnd: 150000 } });
    expect((await access.priceReviews()).items.map((item) => item.id)).not.toContain(c);
  });
  it('duplicate references and conflicting query results are audited, never credit another order', async () => {
    const buyer = await user(); const c = await course(); const first = await orders.create(buyer, c, 'mock');
    const evidence = { paymentId: first.payment.id, amount: first.amount, reference: 'shared-'+randomUUID(), result: 'success' as const, fingerprint: randomUUID() };
    await orders.apply('mock', evidence, true);
    const second = await orders.create(await user(), c, 'mock');
    expect(await orders.apply('mock', { ...evidence, paymentId: second.payment.id, fingerprint: randomUUID() })).toMatchObject({ quarantined: true });
    expect((await wallet.summary(instructor)).balances.pending).toBe(160000);
    await orders.apply('mock', { ...evidence, result: 'failure', fingerprint: randomUUID() }, true);
    await release(first.id);
    expect((await wallet.summary(instructor)).balances.available).toBe(0);
    expect((await orders.detail(buyer, first.id)).status).toBe('paid');
    expect((await wallet.reconciliation()).gatewayIssues).toBeGreaterThanOrEqual(2);
    await orders.apply('mock', evidence, true);
    await release(first.id);
    expect((await wallet.summary(instructor)).balances.available).toBe(160000);
  });
  it('wrong references are detected before event deduplication; unknown payment is audited', async () => {
    const { buyer, order } = await purchase();
    expect(await orders.apply('mock', { paymentId: order.payment.id, amount: order.amount, reference: 'other-reference', result: 'success', fingerprint: `mock:${order.payment.id}:success` })).toMatchObject({ quarantined: true });
    await expect(orders.apply('mock', { paymentId: randomUUID(), amount: 1000, reference: 'unknown', result: 'success', fingerprint: randomUUID() })).rejects.toThrow();
    expect((await orders.detail(buyer, order.id)).status).toBe('paid');
    expect((await wallet.summary(instructor)).balances.pending).toBe(160000);
  });
  it('payout exception reserves balance and never sends the same withdrawal twice', async () => {
    const { order } = await purchase(); await release(order.id);
    await wallet.recipient(instructor, recipient('Test', 'TEST-AUDIT'));
    const w = await wallet.withdraw(instructor, 100000, randomUUID(), 'success');
    await wallet.decide(admin, w.id, true, 'Duyệt');
    const failing = { send: jest.fn().mockRejectedValue(new Error('timeout')) };
    const service = new WalletService(store, providers, failing);
    await service.processPayout(w.id); await service.processPayout(w.id);
    expect(failing.send).toHaveBeenCalledTimes(1);
    expect((await wallet.summary(instructor)).balances).toMatchObject({ available: 60000, reserved: 100000 });
    await service.finishPayout(w.id, 'failure'); await service.finishPayout(w.id, 'failure');
    expect((await wallet.summary(instructor)).balances).toMatchObject({ available: 160000, reserved: 0 });
  });
});

describe('Payment verification', () => {
  it('rejects invalid signatures, merchants and fractional VND', () => {
    const previous = { ...process.env };
    try {
      process.env.NODE_ENV = 'test';
      process.env.COMMERCE_MODE = 'sandbox';
      process.env.VNPAY_TMN_CODE = 'TESTMERCHANT';
      process.env.VNPAY_HASH_SECRET = 'not-a-real-credential';
      process.env.COMMERCE_PUBLIC_API_URL = 'https://example.invalid/api/v1';
      const p = new PaymentProviders();
      const fields = {
        vnp_TmnCode: 'TESTMERCHANT',
        vnp_Amount: '20000000',
        vnp_TxnRef: randomUUID(),
        vnp_TransactionNo: '123',
        vnp_ResponseCode: '00',
        vnp_TransactionStatus: '00',
      };
      expect(() => p.verify('vnpay', { ...fields, vnp_SecureHash: 'bad' })).toThrow();
      const signed = {
        ...fields,
        vnp_SecureHash: mac(vnpCanonical(fields), 'not-a-real-credential'),
      };
      expect(p.verify('vnpay', signed).result).toBe('success');
      expect(() => p.verify('vnpay', { ...signed, vnp_Amount: '1' })).toThrow();
    } finally {
      process.env = previous;
    }
  });
  it('production requires an explicit commerce opt-in', () => {
    const previous = process.env;
    // The suite loads the developer's .env (ConfigModule), which may already opt in.
    process.env = { ...previous, NODE_ENV: 'production', COMMERCE_MODE: 'mock' };
    delete process.env.COMMERCE_ENABLED;
    try {
      const p = new PaymentProviders();
      expect(p.methods()).toEqual([]);
      expect(() => p.assertMock()).toThrow();
      expect(() => p.assertEnabled()).toThrow();
      process.env.COMMERCE_ENABLED = 'true';
      expect(p.methods()).toEqual(['mock']);
      expect(() => p.assertMock()).not.toThrow();
      expect(() => p.assertEnabled()).not.toThrow();
    } finally {
      process.env = previous;
    }
  });
});
