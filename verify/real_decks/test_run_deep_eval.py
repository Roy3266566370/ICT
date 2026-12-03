from types import SimpleNamespace

import pytest
from requests import Timeout

from run_deep_eval import ask_page_question


@pytest.mark.parametrize("answer, expected", [
    ("The Fourier transform of the Dirac impulse equals one at every frequency.", True),
    ("The Fourier transform of this function is a function of the angular frequency.", False),
    ("这个傅里叶变换的答案是 Fourier impulse 1，没有其他需解释的条件。", False),
])
def test_qa_requires_this_page_terms_and_language(answer, expected):
    def post(path, payload):
        assert path == "/api/v1/materials/test/pages/2/learning-qa"
        assert "Dirac impulse" in payload["question"]
        return SimpleNamespace(status_code=200, json=lambda: {"data": {"answer": answer}})

    result = ask_page_question(SimpleNamespace(post=post), "test", "S05")
    assert result["ok"] is expected
    assert result["http"] == 200
    assert result["elapsed_s"] >= 0


def test_qa_records_timeout():
    def post(*_args):
        raise Timeout("model timed out")

    result = ask_page_question(SimpleNamespace(post=post), "test", "S05")
    assert not result["ok"]
    assert "Timeout" in result["error"]
