# Run as the affected user after updating Waymark. Audit only unless -Repair is given.
# Never create a missing shortcut, pin/unpin an item or restart Explorer.
[CmdletBinding()]
param([switch] $Repair)

$ErrorActionPreference = 'Stop'
if (-not ('WaymarkExplorerLink' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class WaymarkExplorerLink {
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    public static extern bool GetDefaultUserProfileDirectory(StringBuilder path, ref uint length);
    [StructLayout(LayoutKind.Explicit, Size = 52)]
    public struct FileInfo { [FieldOffset(40)] public uint Links; }
    [DllImport("kernel32.dll")]
    public static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    public static extern void SHChangeNotify(int change, uint flags, string item, IntPtr unused);
}
'@
}

function Assert-LocalPath([string] $Path) {
    if ($Path -notmatch '^[a-z]:\\[^:]+$' -or [IO.Path]::GetFullPath($Path) -ne $Path -or
        [IO.DriveInfo]::new($Path.Substring(0, 3)).DriveType -ne 'Fixed') { throw "Not a local path: $Path" }
    $p = $Path.Substring(0, 3)
    foreach ($part in $Path.Substring(3).Split('\')) {
        $p = [IO.Path]::Combine($p, $part)
        if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse point: $p" }
    }
}

function Get-Digest([byte[]] $Bytes) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($hash.ComputeHash($Bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $hash.Dispose() }
}

function Read-ExplorerLink([string] $Path) {
    Assert-LocalPath $Path
    $bytes = [IO.File]::ReadAllBytes($Path)
    $item = $shell.NameSpace([IO.Path]::GetDirectoryName($Path)).ParseName('File Explorer.lnk')
    $link = $wsh.CreateShortcut($Path)
    $details = [pscustomobject]@{
        Id = $item.ExtendedProperty('System.AppUserModel.ID')
        Description = $link.Description; Target = $link.TargetPath; Arguments = $link.Arguments
        Working = $link.WorkingDirectory; Icon = $link.IconLocation; Bytes = $bytes
    }
    if ((Get-Digest $bytes) -ne (Get-FileHash -LiteralPath $Path).Hash) { throw "Changed while reading: $Path" }
    $details
}

function Test-Overwritten($Link, $Template) {
    if ($Link.Description -cne $Template.Description -or $Link.Id -notmatch '^Waymark\.Browser\.[0-9a-f]{8}$' -or
        $Link.Target -notmatch '^([a-z]:\\[^:]+)\\(app-\d+\.\d+\.\d+(?:-[\w.-]+)?)\\node_modules\\electron\\dist\\electron\.exe$') { return $false }
    $root = $Matches[1]
    $entry = "$root\$($Matches[2])\dist\app\electron-main.js"
    if ($entry -match '\s') { $entry = '"' + $entry + '"' }
    if ($Link.Working -ne [IO.Path]::GetDirectoryName($Link.Target) -or $Link.Icon -ne "$root\waymark.ico,0" -or
        $Link.Arguments -notmatch ('^' + [regex]::Escape($entry) + ' --waymark-inprocess (")?--waymark-data=([a-z]:\\[^":]+)(?(1)")$')) { return $false }
    # The installer ID includes the first eight hex digits of the normalized config path hash.
    $config = $Matches[2].TrimEnd('\').Replace('\', '/').ToLowerInvariant() + '/config.json'
    $digest = Get-Digest ([Text.Encoding]::UTF8.GetBytes($config))
    return $Link.Id -ceq "Waymark.Browser.$($digest.Substring(0, 8))"
}

function Write-CheckedBytes($Stream, $Bytes) {
    $Stream.Position = 0
    $Stream.Write($Bytes, 0, $Bytes.Length)
    $Stream.SetLength($Bytes.Length)
    $Stream.Flush($true)
    $Stream.Position = 0
    if ((Get-FileHash -InputStream $Stream).Hash -ne (Get-Digest $Bytes)) { throw 'Shortcut verification failed.' }
}

function Restore-ExplorerLink($Path, $Link, $Template, $BackupFolder) {
    Assert-LocalPath $BackupFolder
    $backup = Join-Path $BackupFolder ("Waymark-Explorer-" + [guid]::NewGuid() + '.lnk.bak')
    Assert-LocalPath $Path
    $stream = [IO.File]::Open($Path, 'Open', 'ReadWrite', 'None')
    try {
        $info = [WaymarkExplorerLink+FileInfo]::new()
        $actual = [Text.StringBuilder]::new(32768)
        if (![WaymarkExplorerLink]::GetFinalPathNameByHandle($stream.SafeFileHandle, $actual, $actual.Capacity, 0) -or
            $actual.ToString() -ne "\\?\$Path" -or
            ![WaymarkExplorerLink]::GetFileInformationByHandle($stream.SafeFileHandle, [ref]$info) -or
            $info.Links -ne 1 -or (Get-FileHash -InputStream $stream).Hash -ne (Get-Digest $Link.Bytes)) {
            throw "Not a single unchanged file: $Path"
        }
        $copy = [IO.File]::Open($backup, 'CreateNew', 'Write', 'None')
        try { $copy.Write($Link.Bytes, 0, $Link.Bytes.Length); $copy.Flush($true) } finally { $copy.Dispose() }
        if ((Get-FileHash -LiteralPath $backup).Hash -ne (Get-Digest $Link.Bytes)) { throw "Backup failed: $backup" }
        Write-Host "Verified backup for $($Path): $backup"
        try { Write-CheckedBytes $stream $Template.Bytes }
        catch { Write-CheckedBytes $stream $Link.Bytes; throw }
    } finally { $stream.Dispose() }
    [WaymarkExplorerLink]::SHChangeNotify(0x2000, 0x1005, $Path, [IntPtr]::Zero) # UPDATEITEM, PATHW | FLUSH
    $backup
}

function Invoke-ExplorerAudit($DefaultProfile, $Locations, $BackupFolder) {
    $shell = New-Object -ComObject Shell.Application
    $wsh = New-Object -ComObject WScript.Shell
    $template = Read-ExplorerLink (Join-Path $DefaultProfile 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\File Explorer.lnk')
    if ($template.Id -cne 'Microsoft.Windows.Explorer' -or $template.Target -or $template.Arguments -or
        [string]::IsNullOrWhiteSpace($template.Description) -or
        [Environment]::ExpandEnvironmentVariables($template.Icon) -ne "$env:windir\explorer.exe,0") {
        throw 'No verified File Explorer shortcut in the local Default profile.'
    }
    foreach ($folder in $Locations) {
        if ($folder -notmatch '^[a-z]:\\') { Write-Warning 'Skipping unavailable or redirected folder.'; continue }
        $path = [IO.Path]::Combine($folder, 'File Explorer.lnk')
        $status = 'Missing'; $backup = $null
        if ([IO.File]::Exists($path)) {
            $link = Read-ExplorerLink $path
            $status = 'Skipped'
            if ((Get-Digest $link.Bytes) -eq (Get-Digest $template.Bytes)) { $status = 'Original' }
            elseif (Test-Overwritten $link $template) {
                $status = 'Would repair'
                if ($Repair) {
                    $backup = Restore-ExplorerLink $path $link $template $BackupFolder
                    $status = 'Repaired'
                }
            }
        }
        [pscustomobject]@{ Status = $status; Path = $path; Backup = $backup }
    }
}

$size = [uint32] 32768
$default = [Text.StringBuilder]::new($size)
if (![WaymarkExplorerLink]::GetDefaultUserProfileDirectory($default, [ref]$size)) { throw 'Cannot locate Default profile.' }
$locations = @(
    [Environment]::GetFolderPath('Programs')
    (Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
    [Environment]::GetFolderPath('DesktopDirectory')
)
Invoke-ExplorerAudit $default.ToString() $locations ([Environment]::GetFolderPath('LocalApplicationData'))
