#include "codementor_pch.hpp"

namespace codementor {
nlohmann::json load_json(const char* path) {
    std::ifstream in(path);
    nlohmann::json value;
    in >> value;
    return value;
}

std::string to_line(const nlohmann::json& value) { return value.dump(); }
}  // namespace codementor
