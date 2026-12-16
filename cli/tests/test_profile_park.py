from unittest.mock import Mock

from waymark_browser.cli import build_parser
from waymark_browser.ext_commands import run_profiles_cmd


def test_park_uses_profiles_action():
    client, emit = Mock(), Mock()
    client.call.return_value = {"parked": [3]}
    args = build_parser().parse_args(["profiles", "--park", "demo"])
    run_profiles_cmd(client, args, True, emit)
    client.call.assert_called_once_with("profiles", {"action": "park", "profile": "demo"})
    emit.assert_called_once_with({"parked": [3]}, True)


def test_park_does_not_mix_with_configure():
    client = Mock()
    args = build_parser().parse_args(["profiles", "--park", "demo", "--configure", "other", "--proxy", "direct"])
    try:
        run_profiles_cmd(client, args, True, Mock())
    except ValueError as error:
        assert "--park" in str(error)
    else:
        raise AssertionError("ambiguous command was accepted")
    client.call.assert_not_called()
