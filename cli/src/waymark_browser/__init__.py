"""Command-line companion for Waymark, the open-source browser for AI agents."""

__version__ = "0.40.3"


def __getattr__(name):
    if name == "WaymarkClient":
        from .sdk import WaymarkClient
        return WaymarkClient
    raise AttributeError(name)
