from app.services.langs.base import camel


def test_camel_translates_snake_and_keeps_camel():
    assert camel("solve_quadratic") == "solveQuadratic"
    assert camel("countEven") == "countEven"
    assert camel("two_sum2") == "twoSum2"
