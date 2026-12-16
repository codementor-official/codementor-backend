// Seed 5 nhóm học tập demo ngoài "Nhóm Ôn tập Cấu trúc Dữ liệu" (seed-workspace-demo.mjs).
// Chạy lại an toàn: id cố định, upsert. Cần env DATABASE_URL + AWS_* (cùng bộ với seed-workspace-demo).
//   COVER_DIR: thư mục ảnh bìa (mặc định .workspace/scratch/course-seed/thumbnails/groups)
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const prisma = new PrismaClient();
const NOW = new Date();
const DAY = 86_400_000;
const S3_BUCKET = process.env.AWS_S3_BUCKET;
// Tài liệu (và ảnh bìa) nhóm LUÔN nằm dưới `private/`, giống ObjectStorageService của
// workspace-service: bucket mở đọc công khai cho `public/*`. Env prod ghi `public/…` cho mọi service.
const S3_PREFIX = `private/${(process.env.AWS_S3_DOCUMENT_PREFIX || 'workspace-documents')
  .replace(/^\/+|\/+$/g, '')
  .replace(/^(public|private)\//, '')}`;
const COVER_DIR =
  process.env.COVER_DIR ||
  fileURLToPath(
    new URL('../../.workspace/scratch/course-seed/thumbnails/groups/', import.meta.url),
  );
const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/workspace-groups', import.meta.url));
const s3 =
  S3_BUCKET && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? new S3Client({
        region: process.env.AWS_REGION || 'ap-southeast-1',
        endpoint: process.env.AWS_S3_ENDPOINT || undefined,
        forcePathStyle: process.env.AWS_S3_FORCE_PATH_STYLE === 'true',
        credentials: {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        },
      })
    : null;

// people: [họ tên, ngày đã tham gia, xp, số bài giải, streak]. Người đầu = chủ nhóm, người thứ hai = phó nhóm.
const GROUPS = [
  {
    slug: 'nhom-luyen-sql-co-so-du-lieu',
    name: 'Nhóm Luyện SQL & Cơ sở dữ liệu',
    topic: 'SQL & Cơ sở dữ liệu',
    description:
      'Nhóm luyện truy vấn SQL từ cơ bản đến nâng cao: JOIN, subquery, window function, chuẩn hóa lược đồ và tối ưu index. Mỗi tuần chữa một bộ đề và đọc plan EXPLAIN cùng nhau.',
    invite: 'SQLDEMO01',
    privacy: 'public',
    join: 'approval',
    age: 42,
    bio: 'Thành viên nhóm luyện SQL và Cơ sở dữ liệu.',
    people: [
      ['Nguyễn Thị Hồng Nhung', 42, 1620, 31, 8],
      ['Lê Quang Huy', 38, 1410, 27, 6],
      ['Phạm Đức Thành', 35, 1180, 23, 5],
      ['Vũ Thanh Hà', 30, 980, 19, 4],
      ['Đinh Công Danh', 27, 820, 16, 3],
      ['Trịnh Bảo Châu', 21, 640, 12, 3],
      ['Lương Minh Triết', 14, 410, 8, 2],
      ['Châu Ngọc Diệp', 6, 150, 3, 1],
    ],
    docs: [
      ['SQLBolt: bài tập từng bước', 'Truy vấn cơ bản', 'Chuỗi bài tập tương tác từ SELECT đến JOIN và aggregate. Dùng làm bài khởi động cho thành viên mới.', 'https://sqlbolt.com/', 'published'],
      ['Các loại JOIN trong PostgreSQL', 'JOIN', 'Phân biệt INNER, LEFT, RIGHT, FULL và CROSS JOIN kèm ví dụ về hàng không khớp. Chú ý điều kiện nằm ở ON hay WHERE với LEFT JOIN.', 'https://www.postgresql.org/docs/current/tutorial-join.html', 'published'],
      ['Common Table Expression và truy vấn đệ quy', 'Truy vấn nâng cao', 'Cách dùng WITH để tách truy vấn dài thành các bước dễ đọc. Có ví dụ duyệt cây danh mục bằng WITH RECURSIVE.', 'https://www.postgresql.org/docs/current/queries-with.html', 'published'],
      ['Use The Index, Luke: index hoạt động ra sao', 'Index & tối ưu', 'Giải thích B-tree, thứ tự cột trong index nhiều cột và vì sao hàm bọc cột làm mất index. Nên đọc trước buổi tối ưu truy vấn.', 'https://use-the-index-luke.com/', 'published'],
      ['Đọc kết quả EXPLAIN ANALYZE', 'Index & tối ưu', 'Các nút Seq Scan, Index Scan, Hash Join và ý nghĩa của chi phí ước tính so với thời gian thật. Kèm checklist khi plan chậm bất thường.', 'https://www.postgresql.org/docs/current/sql-explain.html', 'published'],
      ['Chuẩn hóa CSDL: 1NF đến BCNF', 'Thiết kế lược đồ', 'Tóm tắt các dạng chuẩn và khi nào nên phi chuẩn hóa có chủ đích. Ví dụ đơn hàng và chi tiết đơn hàng.', 'https://en.wikipedia.org/wiki/Database_normalization', 'published'],
      ['Transaction và mức cô lập', 'Giao dịch', 'So sánh Read Committed, Repeatable Read, Serializable và các hiện tượng dirty read, phantom read.', 'https://www.postgresql.org/docs/current/transaction-iso.html', 'published'],
      ['Ghi chú buổi chữa bài window function', 'Truy vấn nâng cao', 'Bản nháp về ROW_NUMBER, RANK và LAG trên bảng doanh thu theo tháng. Đang chờ chủ nhóm duyệt.', 'https://www.postgresql.org/docs/current/tutorial-window.html', 'pending'],
      ['Đáp án đề giữa kỳ (bản cũ)', 'Giao dịch', 'Bản đáp án có hai câu về deadlock chưa chính xác nên được ẩn chờ sửa.', 'https://www.postgresql.org/docs/current/explicit-locking.html', 'hidden'],
    ],
    chat: [
      [0, 'Chào cả nhóm. Tuần này mình ôn JOIN, thứ Sáu chữa bài lúc 20h nhé.'],
      [2, 'Em vẫn hay nhầm khi LEFT JOIN rồi lọc ở WHERE thì mất hàng NULL ạ.'],
      [1, 'Đúng lỗi kinh điển đó. Chuyển điều kiện lọc của bảng bên phải vào ON là giữ được hàng bên trái.'],
      [3, 'Mình vừa đọc xong phần EXPLAIN ANALYZE trong tab Tài liệu, dễ hiểu hơn mình tưởng.'],
      [4, 'Có ai thử index (a, b) mà truy vấn chỉ lọc theo b chưa? Plan của mình vẫn Seq Scan.'],
      [1, 'Index nhiều cột dùng được từ cột đầu tiên. Lọc riêng b thì cần index riêng hoặc đảo thứ tự cột.'],
      [5, 'Nhóm mình có bộ dữ liệu mẫu để thực hành window function không anh chị?'],
      [0, 'Mình sẽ đưa bảng doanh thu theo tháng lên tab Tài liệu cuối tuần này.'],
      [6, 'Em xin phép nộp ghi chú buổi window function, anh Huy xem giúp em với.'],
      [1, 'Mình đã đọc, hai ví dụ LAG ổn. Chị Nhung duyệt là đăng được.'],
      [7, 'Em mới vào nhóm, nên bắt đầu từ SQLBolt đúng không ạ?'],
      [0, 'Đúng rồi Diệp, làm hết SQLBolt rồi sang bài JOIN trong PostgreSQL nhé.'],
    ],
  },
  {
    slug: 'nhom-python-cho-khoa-hoc-du-lieu',
    name: 'Nhóm Python cho Khoa học dữ liệu',
    topic: 'Python & Khoa học dữ liệu',
    description:
      'Nhóm học pandas, NumPy và trực quan hóa dữ liệu bằng Python. Mỗi hai tuần làm một mini project trên bộ dữ liệu công khai và trình bày kết quả.',
    invite: 'PYDSDEMO01',
    privacy: 'public',
    join: 'approval',
    age: 40,
    bio: 'Thành viên nhóm Python cho Khoa học dữ liệu.',
    people: [
      ['Trần Thu Hiền', 40, 1730, 33, 9],
      ['Hoàng Gia Bảo', 36, 1460, 28, 7],
      ['Ngô Thanh Tùng', 33, 1240, 24, 6],
      ['Phan Ngọc Lan', 29, 1010, 20, 5],
      ['Bùi Anh Tuấn', 24, 790, 15, 4],
      ['Lâm Khả Hân', 18, 560, 11, 3],
      ['Tô Văn Hiếu', 11, 340, 6, 2],
      ['Đoàn Mỹ Linh', 5, 130, 2, 1],
    ],
    docs: [
      ['10 phút làm quen với pandas', 'pandas', 'Tạo DataFrame, chọn cột, lọc hàng và xử lý giá trị thiếu. Đủ để bắt đầu một bài phân tích nhỏ.', 'https://pandas.pydata.org/docs/user_guide/10min.html', 'published'],
      ['NumPy cho người mới bắt đầu', 'NumPy', 'Mảng ndarray, broadcasting và các phép tính theo trục. Giải thích vì sao vòng lặp Python chậm hơn thao tác vector hóa.', 'https://numpy.org/doc/stable/user/absolute_beginners.html', 'published'],
      ['GroupBy trong pandas', 'pandas', 'Mô hình tách, áp dụng, gộp (split-apply-combine) với agg và transform. Có ví dụ thống kê doanh thu theo vùng.', 'https://pandas.pydata.org/docs/user_guide/groupby.html', 'published'],
      ['Gộp và nối bảng bằng merge, concat', 'pandas', 'Khác biệt giữa merge theo khóa và concat theo trục, cách kiểm tra khóa trùng trước khi merge.', 'https://pandas.pydata.org/docs/user_guide/merging.html', 'published'],
      ['Vẽ biểu đồ với Matplotlib pyplot', 'Trực quan hóa', 'Figure, Axes, đường, cột, phân tán và cách chỉnh nhãn trục để biểu đồ đọc được.', 'https://matplotlib.org/stable/tutorials/pyplot.html', 'published'],
      ['Seaborn: biểu đồ thống kê nhanh', 'Trực quan hóa', 'Histogram, boxplot và pairplot cho phân tích khám phá, kèm lưu ý chọn thang màu cho người mù màu.', 'https://seaborn.pydata.org/tutorial.html', 'published'],
      ['Bắt đầu với scikit-learn', 'Học máy cơ bản', 'Tách train/test, fit, predict và đánh giá một mô hình phân loại đơn giản trên bộ Iris.', 'https://scikit-learn.org/stable/getting_started.html', 'published'],
      ['Mẫu notebook cho mini project số 2', 'Mini project', 'Cấu trúc notebook gồm câu hỏi, làm sạch dữ liệu, phân tích và kết luận. Đang chờ chủ nhóm duyệt.', 'https://docs.jupyter.org/en/latest/', 'pending'],
      ['Bộ dữ liệu cũ đã gỡ nguồn', 'Mini project', 'Danh sách bộ dữ liệu bị ẩn vì đường dẫn tải đã hỏng.', 'https://pandas.pydata.org/docs/user_guide/io.html', 'hidden'],
    ],
    chat: [
      [0, 'Chào mọi người, mini project số 2 mình chọn bộ dữ liệu giá thuê nhà nhé.'],
      [2, 'Dữ liệu có nhiều ô trống ở cột diện tích, mình nên điền trung vị hay bỏ hàng ạ?'],
      [1, 'Tùy tỷ lệ thiếu. Dưới 5% thì bỏ hàng cũng được, còn không thì điền trung vị theo từng quận.'],
      [3, 'Mình dùng groupby.transform để điền trung vị theo quận, chạy gọn hơn vòng lặp nhiều.'],
      [4, 'Chị Lan gửi giúp em đoạn code đó với, em đang dùng apply thấy rất chậm.'],
      [3, 'Mình sẽ đưa vào notebook mẫu trong tab Tài liệu.'],
      [5, 'Biểu đồ phân tán của em bị chồng điểm nhiều quá, nên chỉnh alpha hay đổi sang hexbin?'],
      [1, 'Hexbin hợp với hơn vài nghìn điểm. Còn ít thì alpha 0.3 là đủ.'],
      [0, 'Cuối tuần sau mỗi người trình bày 5 phút kết quả nhé.'],
      [6, 'Em chưa cài được scikit-learn trên Windows, báo lỗi build wheel.'],
      [2, 'Cập nhật pip rồi cài lại, và dùng Python 3.11 hoặc 3.12 vì bản quá mới đôi khi chưa có wheel.'],
      [7, 'Cảm ơn anh Tùng, em cài được rồi ạ.'],
    ],
  },
  {
    slug: 'nhom-lap-trinh-web-fullstack',
    name: 'Nhóm Lập trình Web Fullstack',
    topic: 'Lập trình Web',
    description:
      'Nhóm xây dựng ứng dụng web hoàn chỉnh với React ở frontend, Node.js và REST API ở backend. Cùng review code, chia sẻ cách tổ chức dự án và triển khai.',
    invite: 'WEBDEMO01',
    privacy: 'public',
    join: 'open',
    age: 36,
    bio: 'Thành viên nhóm Lập trình Web Fullstack.',
    people: [
      ['Đặng Minh Quân', 36, 1580, 30, 8],
      ['Võ Thị Kim Ngân', 33, 1390, 26, 7],
      ['Huỳnh Tấn Phát', 30, 1150, 22, 5],
      ['Dương Hải Yến', 26, 930, 18, 4],
      ['Mai Đình Khôi', 22, 720, 14, 4],
      ['Tạ Bích Ngọc', 17, 520, 10, 3],
      ['Cao Nhật Long', 12, 360, 7, 2],
      ['Lưu Phương Anh', 7, 190, 3, 1],
    ],
    docs: [
      ['React: học từ đầu', 'React', 'Component, props, state và cách React cập nhật giao diện. Bắt đầu từ ví dụ tic-tac-toe trong tài liệu chính thức.', 'https://react.dev/learn', 'published'],
      ['HTTP: tổng quan giao thức', 'Nền tảng web', 'Request, response, phương thức, mã trạng thái và header thường gặp. Nền tảng để thiết kế REST API.', 'https://developer.mozilla.org/en-US/docs/Web/HTTP/Overview', 'published'],
      ['Fetch API trong thực tế', 'JavaScript', 'Gọi API bằng fetch, xử lý lỗi HTTP (fetch không tự ném lỗi với 404) và hủy request bằng AbortController.', 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch', 'published'],
      ['Giới thiệu Node.js', 'Node.js', 'Vòng lặp sự kiện, module và vì sao Node phù hợp với tác vụ nhiều I/O.', 'https://nodejs.org/en/learn/getting-started/introduction-to-nodejs', 'published'],
      ['Routing cơ bản với Express', 'Node.js', 'Định nghĩa route, đọc tham số và body, middleware xử lý lỗi. Có ví dụ API danh sách công việc.', 'https://expressjs.com/en/starter/basic-routing.html', 'published'],
      ['Thiết kế REST API', 'API', 'Đặt tên tài nguyên, dùng đúng phương thức, phân trang và mã lỗi nhất quán.', 'https://restfulapi.net/', 'published'],
      ['JWT: khi nào nên dùng', 'Xác thực', 'Cấu trúc token, nơi lưu ở trình duyệt và rủi ro XSS so với CSRF. Nhắc vì sao không nên nhét dữ liệu nhạy cảm vào payload.', 'https://jwt.io/introduction', 'published'],
      ['Learn CSS: bố cục hiện đại', 'CSS', 'Flexbox, Grid và đơn vị tương đối để làm giao diện responsive không cần framework.', 'https://web.dev/learn/css', 'published'],
      ['Checklist review code frontend', 'Quy trình', 'Danh sách điểm cần xem khi review pull request React. Đang chờ chủ nhóm duyệt.', 'https://react.dev/learn/thinking-in-react', 'pending'],
    ],
    chat: [
      [0, 'Chào mọi người. Dự án nhóm tháng này là app quản lý công việc, React cộng Express.'],
      [2, 'Mình nhận phần API người dùng, đăng ký và đăng nhập nhé.'],
      [1, 'Ok Phát. Nhớ băm mật khẩu bằng bcrypt và đừng trả password hash về client.'],
      [3, 'Bên frontend em đang phân vân giữa Context và Redux cho state đăng nhập ạ.'],
      [0, 'Một state đăng nhập thì Context là đủ, chưa cần Redux.'],
      [4, 'Em gặp lỗi CORS khi gọi API từ localhost:5173 sang cổng 3000.'],
      [2, 'Thêm middleware cors cho origin của frontend, đừng để dấu * nếu có gửi cookie.'],
      [5, 'Em đã deploy thử frontend lên Vercel, backend thì nên lên đâu cho miễn phí?'],
      [1, 'Render hoặc Railway đều có gói thử, nhớ đặt biến môi trường thay vì commit file .env.'],
      [6, 'Mình đã mở pull request cho trang danh sách công việc, mọi người review giúp.'],
      [0, 'Tối nay mình xem. Bạn nhớ viết mô tả PR rõ phần đã thay đổi nhé.'],
      [7, 'Em mới vào, em có thể nhận việc nhỏ như sửa giao diện không ạ?'],
    ],
  },
  {
    slug: 'nhom-on-thi-mang-may-tinh',
    name: 'Nhóm Ôn thi Mạng máy tính',
    topic: 'Mạng máy tính',
    description:
      'Nhóm ôn thi môn Mạng máy tính: mô hình OSI/TCP-IP, địa chỉ IP và chia mạng con, định tuyến, DNS và bảo mật cơ bản. Chỉ thành viên được mời mới xem được nội dung.',
    invite: 'NETDEMO01',
    privacy: 'private',
    join: 'invite_only',
    age: 33,
    bio: 'Thành viên nhóm Ôn thi Mạng máy tính.',
    people: [
      ['Bùi Văn Cường', 33, 1490, 28, 7],
      ['Nguyễn Hoài Thương', 30, 1300, 25, 6],
      ['Lê Trọng Nghĩa', 27, 1090, 21, 5],
      ['Phạm Thị Tuyết Mai', 23, 870, 17, 4],
      ['Võ Hữu Đạt', 19, 660, 13, 3],
      ['Đỗ Kim Chi', 15, 470, 9, 3],
      ['Trần Gia Khánh', 9, 280, 5, 2],
      ['Hồ Thục Quyên', 4, 100, 2, 1],
    ],
    docs: [
      ['Mô hình OSI 7 tầng', 'Nền tảng', 'Chức năng từng tầng và ví dụ giao thức tương ứng. Mẹo nhớ thứ tự tầng cho câu hỏi trắc nghiệm.', 'https://en.wikipedia.org/wiki/OSI_model', 'published'],
      ['TCP: bắt tay ba bước và điều khiển luồng', 'Tầng giao vận', 'SYN, SYN-ACK, ACK, cửa sổ trượt và cách TCP xử lý mất gói. Bài hay ra trong đề thi.', 'https://en.wikipedia.org/wiki/Transmission_Control_Protocol', 'published'],
      ['Chia mạng con và CIDR', 'Địa chỉ IP', 'Cách tính số host, địa chỉ mạng và broadcast từ mặt nạ /n, kèm bảng ví dụ /24 đến /30.', 'https://en.wikipedia.org/wiki/Subnetwork', 'published'],
      ['DNS hoạt động thế nào', 'DNS', 'Quá trình phân giải tên từ resolver, root, TLD đến authoritative server và vai trò của cache.', 'https://www.cloudflare.com/learning/dns/what-is-dns/', 'published'],
      ['Định tuyến RIP và OSPF', 'Định tuyến', 'So sánh vector khoảng cách và trạng thái liên kết, cách mỗi giao thức chọn đường và hội tụ.', 'https://en.wikipedia.org/wiki/Open_Shortest_Path_First', 'published'],
      ['Beej: lập trình socket', 'Lập trình mạng', 'Hướng dẫn viết client/server TCP và UDP bằng C. Phù hợp cho phần thực hành socket.', 'https://beej.us/guide/bgnet/', 'published'],
      ['TLS/SSL và chứng chỉ số', 'Bảo mật', 'Bắt tay TLS, chuỗi chứng chỉ và vì sao trình duyệt cảnh báo khi chứng chỉ hết hạn.', 'https://www.cloudflare.com/learning/ssl/what-is-ssl/', 'published'],
      ['Bắt gói tin với Wireshark', 'Thực hành', 'Lọc theo giao thức, theo dõi một luồng TCP và đọc handshake trong gói thật. Đang chờ chủ nhóm duyệt.', 'https://www.wireshark.org/docs/wsug_html_chunked/', 'pending'],
    ],
    chat: [
      [0, 'Mọi người nhớ thi giữa kỳ vào thứ Tư tuần sau, mình ôn phần chia mạng con trước nhé.'],
      [2, 'Anh ơi, mạng 192.168.10.0/26 có bao nhiêu host dùng được ạ?'],
      [1, '/26 là 64 địa chỉ, trừ địa chỉ mạng và broadcast còn 62 host.'],
      [3, 'Mình hay quên bước tính địa chỉ broadcast, có mẹo gì không?'],
      [0, 'Lấy địa chỉ mạng cộng kích thước khối trừ 1 ở octet cuối. Ví dụ .0 + 64 - 1 = .63.'],
      [4, 'Câu bắt tay ba bước năm ngoái ra ở phần tự luận, mọi người nhớ vẽ hình luôn.'],
      [5, 'Mình đang lẫn RIP với OSPF, RIP đếm hop còn OSPF dùng chi phí đúng không?'],
      [1, 'Đúng. RIP tối đa 15 hop, OSPF dựa trên băng thông và hội tụ nhanh hơn.'],
      [6, 'Em có chụp Wireshark một lần tải trang, thấy rõ SYN, SYN-ACK, ACK ở đầu.'],
      [0, 'Hay đó Khánh, đưa ảnh lên tab Tài liệu để mọi người xem.'],
      [7, 'Em mới được mời vào nhóm, cảm ơn anh chị nhiều ạ.'],
      [1, 'Chào Quyên, có gì chưa rõ cứ hỏi ở đây nhé.'],
    ],
  },
  {
    slug: 'nhom-luyen-phong-van-thuat-toan',
    name: 'Nhóm Luyện phỏng vấn Thuật toán',
    topic: 'Thuật toán & Phỏng vấn',
    description:
      'Nhóm luyện đề phỏng vấn thuật toán: quy hoạch động, tham lam, hai con trỏ và đồ thị. Mỗi cuối tuần có một buổi mock interview chia cặp và nhận xét chéo.',
    invite: 'ALGODEMO01',
    privacy: 'public',
    join: 'approval',
    age: 31,
    bio: 'Thành viên nhóm Luyện phỏng vấn Thuật toán.',
    people: [
      ['Lý Đức Tài', 31, 1810, 36, 9],
      ['Trương Ngọc Bích', 28, 1540, 30, 7],
      ['Nguyễn Hữu Phước', 25, 1270, 25, 6],
      ['Hà Thùy Dung', 21, 1020, 20, 5],
      ['Kiều Anh Vũ', 17, 780, 15, 4],
      ['Thái Mỹ Tâm', 13, 560, 11, 3],
      ['Âu Hoàng Sơn', 8, 330, 6, 2],
      ['Quách Lệ Hằng', 3, 110, 2, 1],
    ],
    docs: [
      ['Giới thiệu quy hoạch động', 'Quy hoạch động', 'Cách nhận ra bài toán con gối nhau, viết công thức truy hồi và chuyển từ đệ quy có nhớ sang bảng.', 'https://cp-algorithms.com/dynamic_programming/intro-to-dp.html', 'published'],
      ['Bài toán cái túi (knapsack)', 'Quy hoạch động', 'Knapsack 0/1 và các biến thể, cách tối ưu bộ nhớ từ hai chiều xuống một chiều.', 'https://en.wikipedia.org/wiki/Knapsack_problem', 'published'],
      ['Thuật toán tham lam', 'Tham lam', 'Điều kiện để chọn tham lam đúng, ví dụ xếp lịch hoạt động và cách chứng minh bằng phản chứng.', 'https://en.wikipedia.org/wiki/Greedy_algorithm', 'published'],
      ['Lộ trình NeetCode theo chủ đề', 'Lộ trình luyện đề', 'Thứ tự các chủ đề từ mảng, hai con trỏ đến đồ thị và quy hoạch động, kèm đề tiêu biểu mỗi nhóm.', 'https://neetcode.io/roadmap', 'published'],
      ['Lũy thừa nhanh', 'Toán cho thuật toán', 'Tính a^n trong O(log n) và ứng dụng tính modulo. Gặp thường xuyên ở đề có số lớn.', 'https://cp-algorithms.com/algebra/binary-exp.html', 'published'],
      ['Tìm đường ngắn nhất với BFS', 'Đồ thị', 'BFS trên đồ thị không trọng số và biến thể BFS 0-1. Hay dùng trong bài mê cung và lưới.', 'https://cp-algorithms.com/graph/breadth-first-search.html', 'published'],
      ['Cách trả lời trong buổi phỏng vấn', 'Kỹ năng phỏng vấn', 'Trình tự nên theo: làm rõ đề, nêu ví dụ, đề xuất hướng giải, phân tích độ phức tạp rồi mới code.', 'https://leetcode.com/explore/', 'published'],
      ['Bảng nhận xét mock interview tuần 5', 'Kỹ năng phỏng vấn', 'Tổng hợp nhận xét chéo của tuần 5. Đang chờ chủ nhóm duyệt.', 'https://neetcode.io/practice', 'pending'],
      ['Lời giải cũ cần viết lại', 'Quy hoạch động', 'Hai lời giải DP bị ẩn vì chưa chuẩn độ phức tạp bộ nhớ.', 'https://cp-algorithms.com/dynamic_programming/knapsack.html', 'hidden'],
    ],
    chat: [
      [0, 'Chào cả nhóm. Mock interview tuần này ghép cặp: Bích với Phước, Dung với Vũ.'],
      [1, 'Ok anh Tài. Em sẽ ra đề về hai con trỏ, độ khó trung bình.'],
      [2, 'Mình hồi hộp vì phải vừa nói vừa code. Có mẹo giữ nhịp không chị?'],
      [1, 'Nói to hướng giải trước khi gõ code, interviewer cần nghe bạn nghĩ chứ không chỉ nhìn kết quả.'],
      [3, 'Bài coin change em làm bằng DP bảng, còn bản đệ quy có nhớ bị quá thời gian ở test lớn.'],
      [0, 'Thường do độ sâu đệ quy hoặc memo sai khóa. Em gửi đoạn code lên đây mình xem nhé.'],
      [4, 'Mình tổng kết nhận xét tuần trước: nhiều bạn quên phân tích độ phức tạp ở cuối.'],
      [5, 'Em hay bỏ qua trường hợp mảng rỗng, lần sau em sẽ hỏi lại ràng buộc đầu bài.'],
      [1, 'Đó là điểm cộng lớn khi phỏng vấn, hỏi ràng buộc trước khi giải.'],
      [6, 'Em mới tham gia, em nên bắt đầu từ chủ đề nào trong lộ trình NeetCode?'],
      [0, 'Bắt đầu từ mảng và băm, rồi hai con trỏ. Đừng nhảy sang DP quá sớm.'],
      [7, 'Dạ em cảm ơn anh, em sẽ làm theo lộ trình.'],
    ],
  },
];

const uuid = (prefix, index) => `${prefix}-${String(index).padStart(12, '0')}`;
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const avatar = (name) =>
  `https://api.dicebear.com/9.x/initials/svg?seed=${encodeURIComponent(name)}`;
const slug = (value) =>
  value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
const publicObjectUrl = (key) =>
  process.env.AWS_S3_PUBLIC_URL
    ? `${process.env.AWS_S3_PUBLIC_URL.replace(/\/+$/, '')}/${key}`
    : `https://${S3_BUCKET}.s3.${process.env.AWS_REGION || 'ap-southeast-1'}.amazonaws.com/${key}`;

async function putObject(key, body, contentType, { overwrite }) {
  if (!s3 || !S3_BUCKET) throw new Error('Thiếu cấu hình AWS S3 để seed nhóm học tập');
  if (!overwrite) {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: key }));
      return;
    } catch (error) {
      if (error?.$metadata?.httpStatusCode !== 404 && error?.name !== 'NotFound') throw error;
    }
  }
  await s3.send(
    new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: body, ContentType: contentType }),
  );
}

async function main() {
  const logins = await prisma.users.findMany({
    where: { email: { in: ['learner@codementor.cloud', 'workspace.member.e2e@codementor.test'] } },
  });
  if (logins.length === 0) throw new Error('Cần account Workspace E2E trong bảng users trước khi seed');
  const summary = [];
  for (const [g, def] of GROUPS.entries()) summary.push(await seedGroup(g + 1, def, logins));
  console.log(JSON.stringify(summary, null, 2));
}

async function seedGroup(n, def, logins) {
  const groupId = uuid('12000000-0000-4000-8000', n);
  const users = [];
  for (const [i, [name, joinedDays, xp, solved, streak]] of def.people.entries()) {
    const handle = slug(name);
    const email = `${handle.replaceAll('-', '.')}@codementor.test`;
    const data = {
      display_name: name,
      avatar_url: avatar(name),
      bio: def.bio,
      status: 'active',
      last_active_at: ago(Math.min(i * 2, 14)),
    };
    const user = await prisma.users.upsert({
      where: { email },
      create: {
        id: uuid(`52${String(n).padStart(6, '0')}-0000-4000-8000`, i + 1),
        email,
        handle: `demo-${handle}`,
        external_id: `workspace-demo-g${n}-${String(i + 1).padStart(2, '0')}`,
        email_verified_at: ago(joinedDays + 5),
        ...data,
      },
      update: data,
    });
    const stats = {
      xp,
      solved_count: solved,
      current_streak_days: streak,
      longest_streak_days: streak + 3,
      last_solved_on: solved ? ago(Math.max(0, 6 - streak)) : null,
    };
    await prisma.user_stats.upsert({
      where: { user_id: user.id },
      create: { user_id: user.id, ...stats },
      update: stats,
    });
    users.push({ user, joinedDays, role: i === 0 ? 'owner' : i === 1 ? 'deputy' : 'member' });
  }
  const owner = users[0].user;

  const coverKey = `${S3_PREFIX}/workspaces/${groupId}/branding/cover/${def.slug}.png`;
  await putObject(coverKey, await readFile(`${COVER_DIR}/${def.slug}.png`), 'image/png', {
    overwrite: true,
  });
  const fields = {
    name: def.name,
    description: def.description,
    topic: def.topic,
    owner_id: owner.id,
    invite_code: def.invite,
    privacy: def.privacy,
    join_policy: def.join,
    status: 'active',
    cover_key: coverKey,
    cover_url: publicObjectUrl(coverKey),
    created_at: ago(def.age),
  };
  await prisma.study_groups.upsert({
    where: { slug: def.slug },
    create: { id: groupId, slug: def.slug, ...fields, member_count: users.length },
    update: fields,
  });

  const members = [...users];
  for (const login of logins)
    members.push({ user: login, role: 'member', joinedDays: Math.max(3, def.age - 12) });
  const memberships = [];
  for (const [i, m] of members.entries()) {
    const joined = ago(m.joinedDays);
    const membership = await prisma.group_members.upsert({
      where: { group_id_user_id: { group_id: groupId, user_id: m.user.id } },
      create: {
        id: uuid(`62${String(n).padStart(6, '0')}-0000-4000-8000`, i + 1),
        group_id: groupId,
        user_id: m.user.id,
        role: m.role,
        status: 'active',
        joined_at: joined,
      },
      update: { role: m.role, status: 'active', joined_at: joined },
    });
    memberships.push({ ...m, membership });
  }

  // Cùng quyền mặc định như nhóm CTDL.
  const permissions = ['upload_doc', 'create_exercise', 'edit_exercise', 'delete_doc', 'review_submission', 'remove_member'];
  const grants = {
    deputy: new Set(['upload_doc', 'create_exercise', 'edit_exercise', 'review_submission']),
    member: new Set(['upload_doc']),
  };
  for (const role of ['deputy', 'member'])
    for (const permission of permissions)
      await prisma.group_role_permissions.upsert({
        where: { group_id_role_permission: { group_id: groupId, role, permission } },
        create: { group_id: groupId, role, permission, allowed: grants[role].has(permission) },
        update: { allowed: grants[role].has(permission) },
      });

  const documents = [];
  for (const [i, [title, topic, preview, url, status]] of def.docs.entries()) {
    const id = uuid(`22${String(n).padStart(6, '0')}-0000-4000-8000`, i + 1);
    // Nội dung dài (>= 1000 từ) để Tutor trích xuất được: scripts/fixtures/workspace-groups/<slug>/NN.txt
    const body = await readFile(`${FIXTURE_DIR}/${def.slug}/${String(i + 1).padStart(2, '0')}.txt`);
    const key = `${S3_PREFIX}/workspaces/${groupId}/seed/${String(i + 1).padStart(2, '0')}-${slug(title)}.txt`;
    await putObject(key, body, 'text/plain; charset=utf-8', { overwrite: true });
    // Người đăng xoay vòng giữa các thành viên (không tính chủ nhóm ở mọi bài cho tự nhiên).
    const uploader = i % 3 === 0 ? owner.id : users[1 + (i % (users.length - 1))].user.id;
    const data = {
      group_id: groupId,
      title,
      doc_type: 'TXT',
      topic,
      uploader_id: uploader,
      size_bytes: BigInt(body.length),
      storage_key: key,
      url: publicObjectUrl(key),
      preview_text: preview,
      status,
      ai_verdict: 'valid',
      reviewed_by: status === 'published' ? owner.id : null,
      reviewed_at: status === 'published' ? ago(Math.max(1, def.age - 8 - i * 2)) : null,
      uploaded_at: ago(Math.max(1, def.age - 6 - i * 2)),
    };
    documents.push(
      await prisma.group_documents.upsert({ where: { id }, create: { id, ...data }, update: data }),
    );
  }

  const gap = Math.max(1, Math.floor((def.age - 3) / def.chat.length));
  for (const [i, [who, content]] of def.chat.entries()) {
    const at = new Date(ago(def.age - 3 - i * gap).getTime() + (9 + (i % 10)) * 3_600_000 - 12 * 3_600_000);
    await prisma.$executeRaw`
      INSERT INTO workspace_messages (id, group_id, sender_id, content, created_at, updated_at, deleted_at)
      VALUES (${uuid(`92${String(n).padStart(6, '0')}-0000-4000-8000`, i + 1)}::uuid, ${groupId}::uuid,
        ${users[who % users.length].user.id}::uuid, ${content}, ${at}, ${at}, NULL)
      ON CONFLICT (id) DO UPDATE SET sender_id = EXCLUDED.sender_id, content = EXCLUDED.content,
        created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, deleted_at = NULL
    `;
  }

  const rows = [];
  const add = (actorId, action, targetType, targetId, createdAt) =>
    rows.push({
      id: uuid(`82${String(n).padStart(6, '0')}-0000-4000-8000`, rows.length + 1),
      group_id: groupId,
      actor_id: actorId,
      action,
      target_type: targetType,
      target_id: targetId,
      created_at: createdAt,
    });
  for (const m of memberships.slice(1))
    add(m.user.id, 'đã tham gia nhóm học tập', 'membership', m.membership.id, ago(m.joinedDays));
  for (const d of documents.filter((x) => x.status !== 'hidden'))
    add(d.uploader_id, `đã chia sẻ tài liệu “${d.title}”`, 'document', d.id, d.uploaded_at);
  await prisma.group_activities.deleteMany({ where: { group_id: groupId } });
  await prisma.group_activities.createMany({ data: rows.sort((a, b) => a.created_at - b.created_at) });

  const memberCount = await prisma.group_members.count({
    where: { group_id: groupId, status: 'active' },
  });
  await prisma.study_groups.update({
    where: { id: groupId },
    data: { member_count: memberCount, last_activity_at: ago(1), updated_at: NOW },
  });
  return { slug: def.slug, members: memberCount, documents: documents.length, chat: def.chat.length };
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
