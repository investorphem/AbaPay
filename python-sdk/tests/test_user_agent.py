"""The SDK names itself in the User-Agent, so AbaPay can tell its payments apart."""

from abapay import __version__
from abapay.x402 import user_agent


def test_sdk_only():
    assert user_agent() == f"abapay-python/{__version__}"


def test_client_first_then_sdk():
    assert user_agent("my-agent/1.0") == f"my-agent/1.0 abapay-python/{__version__}"


def test_client_cannot_inject_header_lines():
    assert "\n" not in user_agent("evil\r\nX-Other: 1")
    assert user_agent("evil\r\nX-Other: 1").startswith("evil X-Other: 1 ")
