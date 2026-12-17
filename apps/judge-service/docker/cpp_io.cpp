#include "codementor_pch.hpp"

namespace codementor {
nlohmann::json load_json(const char* path) {
    std::ifstream in(path);
    nlohmann::json value;
    in >> value;
    return value;
}

std::string to_line(const nlohmann::json& value) {
    // Chuỗi trả về có thể là UTF-8 hỏng (vd. đảo ngược theo byte); dump() mặc định ném
    // type_error và giết driver. Thay bằng U+FFFD để case đó thành wrong_answer.
    return value.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace);
}
}  // namespace codementor
