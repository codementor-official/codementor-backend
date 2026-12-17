from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

_parents = Path(__file__).resolve().parents
BACKEND_DIR = _parents[3] if len(_parents) > 3 else _parents[1]


class Settings(BaseSettings):
    # Reuse the backend ENV. A second AI-specific credential file is not needed.
    model_config = SettingsConfigDict(
        env_file=BACKEND_DIR / ".env", env_file_encoding="utf-8", extra="ignore"
    )
    port_ai: int = 3008
    mongo_uri: str = "mongodb://localhost:27017"
    mongo_db: str = "codementor"
    internal_service_token: SecretStr = SecretStr("")
    openai_api_key: SecretStr = SecretStr("")
    openai_embedding_model: str = "text-embedding-3-small"
    # `gpt-5-nano` started answering the Responses API with 404 `model_not_found` on 2026-12-12
    # (it still lists under /v1/models), which broke every quick-completion surface with a 502.
    openai_chat_model: str = "gpt-5.4-nano"
    # Tutor tách riêng: đo 2026-11-29 trên 44 câu có nhãn x 2 lượt, `gpt-5.4-nano` đạt 84/88
    # (`gpt-5-nano` 83/88), cả câu p50 2,9s thay vì 4,7s, chữ đầu 0,7s thay vì 2,8s, giá mỗi câu
    # cao hơn khoảng 18%. Đặt `AI_TUTOR_MODEL=gpt-5-nano` để quay lại.
    ai_tutor_model: str = "gpt-5.4-nano"
    # Jev (TypeSafe) — lớp quyết định của Tutor: chặn câu ngoài phạm vi, lọc đoạn, xét đủ bằng
    # chứng. TUỲ CHỌN: để trống thì Tutor chạy đúng luồng không có Jev, service vẫn khởi động
    # (chỉ một dòng warning). Khác `openai_api_key` — thiếu cái đó thì không trả lời được gì.
    typesafe_api_key: SecretStr = SecretStr("")
    ai_request_timeout_ms: int = Field(default=90000, ge=5000, le=180000)
    ai_daily_request_limit: int = Field(default=50, ge=1, le=1000)
    ai_suggest_daily_limit: int = Field(default=100, ge=1, le=2000)
    # Một run Lecter tiêu 5-15 lời gọi model (soạn đề -> solution -> chạy thử -> sửa ->
    # chạy lại), nên hạn mức của nó thấp hơn hẳn hai bề mặt kia và đếm bằng namespace
    # riêng trong `ai_usage`.
    ai_lecter_daily_limit: int = Field(default=30, ge=1, le=500)
    # Lecter trong nhóm học: người dùng đông hơn giảng viên một bậc (mỗi nhóm có chủ nhóm và
    # vài phó nhóm), còn chuỗi việc thì ngắn hơn hẳn vì không có nhánh khóa học/lộ trình.
    ai_lecter_workspace_daily_limit: int = Field(default=10, ge=1, le=200)
    # Codey cao hơn hẳn hai bề mặt kia vì nó là NHIỀU lượt NGẮN: một phiên giải bài bình thường
    # là 5-15 câu hỏi, mỗi câu một lời gọi model, không có chuỗi tool nào. Dùng chung hạn mức
    # của Lecter (10/ngày) thì học viên hết lượt trước khi giải xong bài thứ hai.
    ai_codey_daily_limit: int = Field(default=40, ge=1, le=500)
    # `minimal` | `low` | `medium` | `high`. Để biến môi trường đổi được vì đây là đánh đổi
    # giữa độ trễ và chất lượng, và nó phụ thuộc model đang dùng — không phải hằng số của code.
    ai_codey_reasoning_effort: str = "low"
    # Codey tách model khỏi `openai_chat_model` (dùng chung với các bề mặt hoàn thành nhanh): QA
    # 2026-12-17 thấy `gpt-5.4-nano` khẳng định sai "ucln(0, b) = 0" và 4/7 câu bảo học viên dán
    # code dù có tool đọc code. `gpt-5.4-mini` giữ `low` nên độ trễ gần như không đổi. Đặt
    # `AI_CODEY_MODEL=gpt-5.4-nano` để quay lại.
    ai_codey_model: str = "gpt-5.4-mini"
    # Việc suy luận (soạn đề, viết lời giải) cần model khác việc mẫu (gợi ý testcase).
    # Mặc định KHÔNG để trống nữa: rơi về `gpt-5-nano` nghĩa là Lecter chạy bằng model không
    # bám nổi một quy trình gọi tool 5 bước — nó gửi lại cùng một payload ba lần rồi bỏ cuộc,
    # để lại bài nháp chỉ có tiêu đề. Đặt biến môi trường để đổi; đặt rỗng để rơi về
    # `openai_chat_model`.
    ai_model_smart: str = "gpt-5.4-mini"
    # Lecter gọi thẳng service, không vòng lại Kong: mỗi service tự verify JWT Keycloak
    # (kong.yml không có plugin jwt) nên forward Authorization là đủ, và đi thẳng thì
    # không phải hairpin qua gateway từ bên trong mạng nội bộ.
    core_service_url: str = "http://localhost:3001"
    learning_service_url: str = "http://localhost:3002"
    recommendation_service_url: str = "http://localhost:3013"
    ai_dashboard_daily_limit: int = Field(default=5, ge=1, le=100)
    exercise_service_url: str = "http://localhost:3003"
    learning_service_url: str = "http://localhost:3002"
    judge_service_url: str = "http://localhost:3007"
    workspace_service_url: str = "http://localhost:3004"
    # Cùng tên biến mà Nest và judge-service đang dùng. KHÔNG đặt biến riêng cho
    # ai-service: hai issuer lệch nhau thì đăng nhập vẫn được mà mọi lời gọi trả 401.
    keycloak_issuer: str = ""
    keycloak_audience: str = ""
    aws_region: str = "ap-southeast-1"
    aws_s3_bucket: str = ""
    aws_access_key_id: SecretStr = SecretStr("")
    aws_secret_access_key: SecretStr = SecretStr("")
    aws_session_token: SecretStr = SecretStr("")
    aws_s3_endpoint: str = ""
    aws_s3_force_path_style: bool = False
    # Tài liệu nhóm học. Luôn đọc dưới `private/` dù env ghi `public/…` hay không có tiền tố —
    # cùng quy tắc với `ObjectStorageService` của workspace-service (xem `storage_prefix`).
    aws_s3_document_prefix: str = "workspace-documents"
    # Tài liệu riêng của người soạn nội dung. KHÔNG dùng chung `aws_s3_document_prefix`: nhánh
    # đó tên là `public/…` và được đặt quyền đọc công khai cho tài liệu nhóm học, còn đây là
    # tệp cá nhân — chỉ đọc lại qua URL đã ký.
    aws_s3_ai_upload_prefix: str = "private/ai-uploads"
    document_max_upload_mb: int = Field(default=20, ge=1)
    # Trần số tài liệu đính kèm cho MỘT lượt gửi. Frontend chặn trước, đây là hàng rào thật.
    ai_document_max_files: int = Field(default=4, ge=1, le=10)

    @property
    def configured(self) -> bool:
        return bool(self.openai_api_key.get_secret_value().strip())

    @property
    def smart_model(self) -> str:
        return self.ai_model_smart.strip() or self.openai_chat_model


settings = Settings()
