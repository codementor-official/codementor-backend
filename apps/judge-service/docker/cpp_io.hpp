// Phần đọc/ghi JSON của driver C++, dịch sẵn trong image. Bộ đọc và bộ ghi của nlohmann là
// template nặng; để driver tự dịch chúng thì mỗi bài nộp tốn gấp đôi thời gian biên dịch.
#include <fstream>
#include <string>

#include <nlohmann/json.hpp>

namespace codementor {
nlohmann::json load_json(const char* path);
std::string to_line(const nlohmann::json& value);
}  // namespace codementor
