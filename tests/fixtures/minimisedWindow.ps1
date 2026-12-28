param([string]$Action = 'check', [long]$Handle = 0)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class NativeWindow {
    [DllImport("user32")] public static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
    [DllImport("user32")] public static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr obj,int index,StringBuilder text,int length,out int needed);
    [DllImport("user32")] public static extern IntPtr GetWindow(IntPtr window, int kind);
    [DllImport("user32")] public static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32")] public static extern bool IsWindow(IntPtr window);
    [DllImport("user32")] public static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string title);
    [DllImport("user32", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr window,StringBuilder text,int length);
}
'@
$desktop = [NativeWindow]::OpenInputDesktop(0, $false, 1)
$name = New-Object Text.StringBuilder 256
$needed = 0
if ($desktop -ne [IntPtr]::Zero) {
    [void][NativeWindow]::GetUserObjectInformation($desktop, 2, $name, 512, [ref]$needed)
    [void][NativeWindow]::CloseDesktop($desktop)
}
$bar = [NativeWindow]::FindWindow('Shell_TrayWnd', $null)
$ready = $name.ToString() -eq 'Default' -and $bar -ne [IntPtr]::Zero -and [Environment]::UserInteractive
if ($Action -eq 'check') {
    @{ ready = $ready } | ConvertTo-Json -Compress
    exit
}
if (!$ready) { throw 'Desktop locked' }
$main = [IntPtr]$Handle
if (![NativeWindow]::IsWindow($main)) { throw 'Missing test window' }
$owner = [NativeWindow]::GetWindow($main, 4)
switch ($Action) {
    'minimize' { [void][NativeWindow]::ShowWindowAsync($main, 6) }
    'restore' {
        if (!$owner.ToInt64()) { throw 'No taskbar owner to restore' }
        [void][NativeWindow]::ShowWindowAsync($owner, 9)
    }
    'all' { (New-Object -ComObject Shell.Application).MinimizeAll() }
    'undo' { (New-Object -ComObject Shell.Application).UndoMinimizeAll() }
    'inspect' {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        $title = New-Object Text.StringBuilder 1024
        [void][NativeWindow]::GetWindowText($main, $title, $title.Capacity)
        $holderTitle = New-Object Text.StringBuilder 1024
        [void][NativeWindow]::GetWindowText($owner, $holderTitle, $holderTitle.Capacity)
        $shell = [Windows.Automation.AutomationElement]::FromHandle($bar)
        $buttons = $shell.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
        $button = $false
        foreach ($element in $buttons) {
            if ($title.Length -and $element.Current.Name.Contains($title.ToString())) { $button = $true; break }
        }
        @{
            owner = $owner.ToInt64()
            iconic = [NativeWindow]::IsIconic($owner)
            mainIconic = [NativeWindow]::IsIconic($main)
            visible = [NativeWindow]::IsWindowVisible($main)
            taskbar = $button
            sameTitle = $title.Length -and $holderTitle.ToString() -eq $title.ToString()
            appWindow = [bool]([NativeWindow]::GetWindowLong($owner, -20) -band 0x40000)
            toolWindow = [bool]([NativeWindow]::GetWindowLong($owner, -20) -band 0x80)
        } | ConvertTo-Json -Compress
    }
}
