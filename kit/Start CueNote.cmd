@echo off
title CueNote
rem Fallback for PCs that block CueNote.exe (this file sits in app\, next to launcher.mjs). It does the same:
rem starts the local server plus Chrome with the extension. Close the CueNote Chrome window to stop.
cd /d "%~dp0.."
"%~dp0..\runtime\node.exe" "%~dp0launcher.mjs"
if errorlevel 1 pause
