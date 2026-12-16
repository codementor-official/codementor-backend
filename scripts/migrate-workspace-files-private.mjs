// Chuyển tài liệu và ảnh nhóm học còn nằm ở `public/workspace-documents/…` sang `private/…`.
//
// Vì sao: bucket mở đọc công khai cho `public/*`, nên tệp của nhóm riêng tư nằm đó là ai có link
// cũng đọc được (audit E-07). Upload thật đã vào `private/` từ 2026-12-01; còn lại là dữ liệu do
// các script seed cũ ghi thẳng vào `public/`.
//
// Mỗi tệp: COPY sang khoá mới → cập nhật Postgres (group_documents, study_groups) và Mongo
// (`ai_document_indexes.source.storageKey`, để index đã sẵn sàng không phải embed lại) → chỉ khi
// tất cả xong mới XOÁ khoá cũ. Chạy lại an toàn: dòng đã chuyển không còn khớp bộ lọc.
//
// Chạy (cần DATABASE_URL, MONGO_URI, AWS_*):
//   node scripts/migrate-workspace-files-private.mjs           # chạy thử, chỉ liệt kê
//   node scripts/migrate-workspace-files-private.mjs --apply   # chuyển thật
import { PrismaClient } from '@prisma/client';
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { MongoClient } from 'mongodb';

const APPLY = process.argv.includes('--apply');
const FROM = 'public/workspace-documents/';
const TO = 'private/workspace-documents/';
const BUCKET = process.env.AWS_S3_BUCKET;
if (!BUCKET) throw new Error('Thiếu AWS_S3_BUCKET');

const s3 = new S3Client({ region: process.env.AWS_REGION || 'ap-southeast-1' });
const prisma = new PrismaClient();
const mongo = process.env.MONGO_URI ? new MongoClient(process.env.MONGO_URI) : null;

const moved = (key) => TO + key.slice(FROM.length);
const movedUrl = (text) => (text ? text.replaceAll('/' + FROM, '/' + TO) : text);

async function exists(key) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return true;
  } catch (error) {
    if (error?.$metadata?.httpStatusCode === 404 || error?.name === 'NotFound') return false;
    throw error;
  }
}

async function copy(from, to) {
  // MetadataDirective COPY giữ nguyên Content-Type và metadata của tệp gốc.
  await s3.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      CopySource: `${BUCKET}/${from.split('/').map(encodeURIComponent).join('/')}`,
      Key: to,
      MetadataDirective: 'COPY',
    }),
  );
}

async function main() {
  const docs = await prisma.$queryRaw`
    select id, storage_key, url from group_documents where storage_key like ${FROM + '%'}`;
  // Tệp chat không có hàng riêng: chỉ nằm trong nội dung tin nhắn dưới dạng URL thô.
  const messages = await prisma.$queryRaw`
    select id, content from workspace_messages where content like ${'%/' + FROM + '%'}`;
  const chatKeys = (content) =>
    [...content.matchAll(/https?:\/\/\S+/g)]
      .map(([url]) => {
        try {
          const path = decodeURIComponent(new URL(url).pathname);
          const at = path.indexOf('/' + FROM);
          return at < 0 ? null : path.slice(at + 1);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  const groups = await prisma.$queryRaw`
    select id, cover_key, cover_url, avatar_key, avatar_url from study_groups
    where cover_key like ${FROM + '%'} or avatar_key like ${FROM + '%'}`;

  const keys = new Set(docs.map((row) => row.storage_key));
  for (const row of groups) {
    if (row.cover_key?.startsWith(FROM)) keys.add(row.cover_key);
    if (row.avatar_key?.startsWith(FROM)) keys.add(row.avatar_key);
  }
  for (const row of messages) for (const key of chatKeys(row.content)) keys.add(key);
  console.log(
    `${docs.length} tài liệu, ${groups.length} nhóm có ảnh, ${messages.length} tin nhắn, ${keys.size} tệp cần chuyển.`,
  );
  if (!APPLY) {
    for (const key of keys) console.log(`  ${key}  →  ${moved(key)}`);
    console.log('Chạy thử. Thêm --apply để chuyển thật.');
    return;
  }

  // 1. Copy trước: lỗi ở đây chưa đổi gì trong DB.
  const missing = [];
  for (const key of keys) {
    if (await exists(moved(key))) continue;
    if (!(await exists(key))) {
      missing.push(key);
      continue;
    }
    await copy(key, moved(key));
  }
  if (missing.length) console.warn(`Không thấy tệp gốc (vẫn đổi khoá trong DB): ${missing.join(', ')}`);

  // 2. Postgres trong một transaction.
  await prisma.$transaction(async (tx) => {
    for (const row of docs)
      await tx.$executeRaw`
        update group_documents set storage_key = ${moved(row.storage_key)}, url = ${movedUrl(row.url)}
        where id = ${row.id}::uuid`;
    for (const row of messages)
      await tx.$executeRaw`update workspace_messages set content = ${movedUrl(row.content)} where id = ${row.id}::uuid`;
    for (const row of groups)
      await tx.$executeRaw`
        update study_groups set
          cover_key = ${row.cover_key?.startsWith(FROM) ? moved(row.cover_key) : row.cover_key},
          cover_url = ${row.cover_key?.startsWith(FROM) ? movedUrl(row.cover_url) : row.cover_url},
          avatar_key = ${row.avatar_key?.startsWith(FROM) ? moved(row.avatar_key) : row.avatar_key},
          avatar_url = ${row.avatar_key?.startsWith(FROM) ? movedUrl(row.avatar_url) : row.avatar_url}
        where id = ${row.id}::uuid`;
  });

  // 3. Mongo: giữ index đã embed. Thiếu bước này thì lần đính kèm sau thấy khoá khác và embed lại.
  if (mongo) {
    await mongo.connect();
    const indexes = mongo.db().collection('ai_document_indexes');
    let updated = 0;
    for (const row of docs) {
      const result = await indexes.updateMany(
        { 'source.storageKey': row.storage_key },
        { $set: { 'source.storageKey': moved(row.storage_key) } },
      );
      updated += result.modifiedCount;
    }
    console.log(`Mongo: ${updated} index đổi khoá.`);
  }

  // 4. Chỉ xoá khi mọi chỗ đã trỏ sang khoá mới.
  for (const key of keys) if (!missing.includes(key)) await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
  console.log(`Đã chuyển ${keys.size - missing.length} tệp sang ${TO}.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await mongo?.close();
  });
