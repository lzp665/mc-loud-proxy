' ============================================================
'  start-hidden.vbs  --  launch mc-loud-proxy with no console window
'
'  Why this file exists:
'    Double-clicking start.cmd first opens a cmd.exe console. start.ps1 detaches
'    node via WMI, but that console itself stays around (it pauses at the end),
'    so it looks like the server is running in the foreground.
'    Running the same command through wscript with window style 0 hides it.
'
'  Behaviour:
'    - normal start     -> exits silently, no window at all
'    - already running  -> exits silently
'    - start failed     -> message box with the tail of start.log
'
'  NOTE: keep this file ASCII-only and avoid line-continuation. The VBS host
'  reads BOM-less files with the ANSI code page; CJK comments plus "_" broke
'  parsing in practice (error: expected statement).
' ============================================================
Option Explicit

Dim sh, fso, here, ps1, logf, tracef, q, cmd, rc, txt, ts
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

here   = fso.GetParentFolderName(WScript.ScriptFullName)
ps1    = here & "\start.ps1"
logf   = here & "\start.log"
tracef = here & "\start-trace.log"
q      = Chr(34)
ts     = Now

Sub Trace(msg)
    On Error Resume Next
    ' keep the trace file small: truncate once it grows past ~200 KB
    If fso.FileExists(tracef) Then
        If fso.GetFile(tracef).Size > 204800 Then
            fso.CreateTextFile(tracef, True).Close
        End If
    End If
    Dim f
    Set f = fso.OpenTextFile(tracef, 8, True)
    f.WriteLine "[" & ts & "] vbs: " & msg
    f.Close
    Err.Clear
End Sub

Trace "entered, script dir=" & here

If Not fso.FileExists(ps1) Then
    Trace "start.ps1 MISSING -> abort"
    MsgBox "start.ps1 not found next to this script: " & ps1, 16, "mc-loud-proxy"
    WScript.Quit 1
End If

cmd = "cmd /c " & q & "powershell -NoProfile -ExecutionPolicy Bypass -File " & q & ps1 & q & " start > " & q & logf & q & " 2>&1" & q
Trace "running: " & cmd

rc = sh.Run(cmd, 0, True)
Trace "ps1 finished, exit=" & rc

txt = ""
If fso.FileExists(logf) Then
    On Error Resume Next
    txt = fso.OpenTextFile(logf, 1).ReadAll
    If Err.Number <> 0 Then txt = ""
    Err.Clear
    On Error GoTo 0
End If

' "already running" also counts as success (start.ps1 prints it).
If InStr(txt, "started http") = 0 And InStr(txt, "already running") = 0 Then
    Trace "FAILED, log=" & Replace(txt, vbCrLf, " | ")
    If Trim(txt) = "" Then txt = "(start.log is empty)"
    ' message boxes drop very long bodies; keep the tail where the real error is
    If Len(txt) > 1200 Then txt = "..." & Right(txt, 1200)
    MsgBox "mc-loud-proxy failed to start (exit " & rc & "):" & vbCrLf & vbCrLf & txt, 16, "mc-loud-proxy"
    WScript.Quit 1
End If

Trace "OK"
WScript.Quit 0
