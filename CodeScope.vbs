Option Explicit

Dim shell, files, launcher, env, resultDir, resultFile, result, handle, i, log, quote
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
launcher = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "CodeScope.cmd")
log = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%\codescope\launch.log")
Set env = shell.Environment("Process")
env("CODESCOPE_VBS_ARG_COUNT") = CStr(WScript.Arguments.Count)
For i = 0 To WScript.Arguments.Count - 1
  env("CODESCOPE_VBS_ARG_" & i) = WScript.Arguments(i)
Next
resultDir = files.BuildPath(files.GetSpecialFolder(2).Path, files.GetTempName())
files.CreateFolder resultDir
resultFile = files.BuildPath(resultDir, "exit.txt")
env("CODESCOPE_VBS_RESULT") = resultDir

On Error Resume Next
quote = Chr(34)
shell.Run quote & shell.ExpandEnvironmentStrings("%ComSpec%") & quote & _
  " /d /s /c " & quote & quote & launcher & quote & quote, 0, False
If Err.Number <> 0 Then
  result = 1
Else
  For i = 1 To 40
    WScript.Sleep 50
    If files.FileExists(resultFile) Then
      Set handle = files.OpenTextFile(resultFile)
      If Err.Number = 0 Then
        result = handle.ReadLine()
        handle.Close
        If Len(result) > 0 Then Exit For
      End If
      Err.Clear
    End If
  Next
End If
files.DeleteFolder resultDir
On Error GoTo 0
If Len(result) > 0 And result <> "0" Then
  MsgBox "CodeScope could not start. See " & log, vbExclamation, "CodeScope"
End If
