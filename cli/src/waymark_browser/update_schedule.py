"""One opt-in Windows update timer per signed-in account and Waymark home."""
from __future__ import annotations

import hashlib
import os
import subprocess
from datetime import datetime, timedelta
from pathlib import Path
from xml.sax.saxutils import escape

from . import os_schedules
from .client import WaymarkError

WINDOWS = os.name == "nt"
# Task Scheduler's repetitionType.Interval is limited to P31D.
MAX_HOURS = 31 * 24

# Scheduler COM distinguishes a missing task from access denied, without parsing localized schtasks output.
# Check the registration marker and action before replacing or removing an existing task. TASK_CREATE (2)
# also refuses an entry created by somebody else between lookup and registration.
_MANAGE = r"""
$ErrorActionPreference = 'Stop'
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folder = $null
$task = $null
try {
    $folder = $service.GetFolder('\Waymark')
    $task = $folder.GetTask($env:WM_TIMER_NAME)
} catch {
    if ($_.Exception.GetBaseException().HResult -notin 0x80070002,0x80070003) { throw }
}
if ($task) {
    $def = $task.Definition
    if ($def.RegistrationInfo.Source -ne $env:WM_TIMER_NAME -or $def.Actions.Count -ne 1 -or
        $def.Actions.Item(1).Arguments -ne $env:WM_TIMER_ARGS) { throw 'An unrelated task has this name.' }
}
if ($env:WM_TIMER_OP -eq 'status') {
    if (!$task -or !$task.Enabled) { 'absent' }
    elseif (Test-Path -LiteralPath $def.Actions.Item(1).Path -PathType Leaf) { 'present' }
    else { 'stale' }  # Windows keeps a task whose program is gone, and says nothing when it does not start
} elseif ($env:WM_TIMER_OP -eq 'remove') {
    if ($task) { $folder.DeleteTask($env:WM_TIMER_NAME, 0) }
    'absent'
} elseif ($env:WM_TIMER_OP -eq 'install') {
    if ($task -and $task.Enabled -and $def.Triggers.Count -eq 1 -and $def.Triggers.Item(1).Enabled) {
        $wanted = ([xml]$env:WM_TIMER_XML).Task
        $interval = $def.Triggers.Item(1).Repetition.Interval
        if ($interval -and $def.Actions.Item(1).Path -eq $wanted.Actions.Exec.Command -and
            $def.Actions.Item(1).WorkingDirectory -eq $wanted.Actions.Exec.WorkingDirectory -and
            [Xml.XmlConvert]::ToTimeSpan($interval) -eq [Xml.XmlConvert]::ToTimeSpan($wanted.Triggers.TimeTrigger.Repetition.Interval)) {
            'present'
            return
        }
    }
    if (!$folder) { $folder = $service.GetFolder('\').CreateFolder('Waymark') }
    $flags = if ($task) { 4 } else { 2 }
    $saved = $folder.RegisterTask($env:WM_TIMER_NAME, $env:WM_TIMER_XML, $flags, $env:WM_TIMER_SID, $null, 3, $null)
    if (!$saved.Enabled) { throw 'Task Scheduler did not enable the update task.' }
    'present'
}
"""


def _run(command: list[str], **options) -> str:
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=60, **options)
    except (OSError, subprocess.SubprocessError) as error:
        raise WaymarkError(f"Could not run {command[0]}: {error}", code="ERROR") from error
    if result.returncode:
        raise WaymarkError(f"{command[0]} failed ({result.returncode}): {(result.stderr or result.stdout).strip()}", code="ERROR")
    return result.stdout.strip()


def _launcher(args: list[str]) -> Path:
    python = Path(os_schedules.quiet_python()).absolute()
    if python.name.lower() != "pythonw.exe" or not python.is_file():
        raise WaymarkError("Automatic updates need pythonw.exe beside the installed CLI's Python.", code="UNSUPPORTED")
    # A checkout on PYTHONPATH is not an installed CLI. Probe the scheduled interpreter without running the update.
    probe = "import sys; from waymark_browser.cli import build_parser; build_parser().parse_args(sys.argv[1:])"
    try:
        _run([str(python), "-E", "-c", probe, *args], cwd=python.parent)
    except WaymarkError as error:
        raise WaymarkError(f"Install a Waymark CLI with update support in {python.parent} first: {error}", code="ERROR") from error
    return python


def _xml(name: str, sid: str, python: Path, arguments: str, hours: int, now: datetime) -> str:
    first = now + timedelta(minutes=1)
    return f"""<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Waymark: update when idle</Description><Source>{name}</Source></RegistrationInfo>
  <Triggers><TimeTrigger>
    <Repetition><Interval>PT{hours}H</Interval></Repetition>
    <StartBoundary>{first:%Y-%m-%dT%H:%M:%S}</StartBoundary><Enabled>true</Enabled>
  </TimeTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{sid}</UserId>
    <LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>
  </Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>{escape(str(python))}</Command><Arguments>{escape(arguments)}</Arguments>
    <WorkingDirectory>{escape(str(python.parent))}</WorkingDirectory>
  </Exec></Actions>
</Task>"""


def _task(home: Path, operation: str, hours: int = 0) -> str:
    if not WINDOWS:
        if operation == "install":
            raise WaymarkError("Periodic Waymark updates currently require Windows.", code="UNSUPPORTED")
        return "absent"
    root = home.expanduser().resolve()
    sid = os_schedules.own_account()
    key = hashlib.sha256(f"{sid}:{os.path.normcase(str(root))}".encode()).hexdigest()
    name = "waymark-update-" + key
    args = ["update", "run", "--scheduled", "--home", str(root)]
    arguments = subprocess.list2cmdline(["-E", "-m", "waymark_browser", *args])
    env = dict(os.environ, WM_TIMER_OP=operation, WM_TIMER_NAME=name, WM_TIMER_SID=sid, WM_TIMER_ARGS=arguments)
    if operation == "install":
        python = _launcher(args)
        env["WM_TIMER_XML"] = _xml(name, sid, python, arguments, hours, datetime.now())
    shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    status = _run([str(shell), "-NoProfile", "-NonInteractive", "-Command", _MANAGE], env=env, cwd=shell.parent)
    if status not in ("present", "absent", *(["stale"] if operation == "status" else [])) or (operation == "install" and status != "present") or (operation == "remove" and status != "absent"):
        raise WaymarkError(f"Task Scheduler did not confirm {operation} of the Waymark update task.", code="ERROR")
    return status


def install(home: Path, hours: int) -> None:
    if type(hours) is not int or not 1 <= hours <= MAX_HOURS:
        raise WaymarkError(f"Windows Task Scheduler requires a whole number of hours from 1 to {MAX_HOURS}.", code="USAGE")
    _task(home, "install", hours)


def remove(home: Path) -> None:
    _task(home, "remove")


def state(home: Path) -> str:
    """present; absent, also when it is switched off; stale when it is there and the Python it starts is not."""
    return _task(home, "status")
