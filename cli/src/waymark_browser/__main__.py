from .windows_process import children_without_windows

children_without_windows()  # before a module takes hold of subprocess.Popen

from .cli import main  # noqa: E402

raise SystemExit(main())
