@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"
echo ============================================
echo   PhongCut Studio - Cai dat nhanh 1 click
echo ============================================

where node >nul 2>&1
if errorlevel 1 (
  echo [!] Chua tim thay Node.js tren may nay.
  echo     Hay tai & cai Node.js LTS tai: https://nodejs.org/
  echo     Sau do chay lai Cai_Dat.bat nhe!
  pause
  exit /b 1
)

where uv >nul 2>&1
if errorlevel 1 (
  echo [1/3] Dang cai uv...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
)

set "UV_EXE=%USERPROFILE%\.local\bin\uv.exe"
if not exist "%UV_EXE%" set "UV_EXE=uv"

echo [2/3] Dang tao moi truong Python 3.11 + faster-whisper (CTranslate2 int8)...
"%UV_EXE%" venv --python 3.11 .venv
"%UV_EXE%" pip install --python .venv\Scripts\python.exe -r requirements.txt

echo [3/3] Kiem tra & tu dong tai FFmpeg (bin\ffmpeg.exe + ffprobe.exe)...
if not exist "bin" mkdir "bin"
if exist "bin\ffmpeg.exe" if exist "bin\ffprobe.exe" (
  echo     Da co san bin\ffmpeg.exe va bin\ffprobe.exe!
  goto :DONE
)

echo     Dang tai FFmpeg win64 GPL tu GitHub CDN (toc do cao)...
set "FF_ZIP=%TEMP%\phongcut_ffmpeg_latest.zip"
set "FF_DIR=%TEMP%\phongcut_ffmpeg_extract"
set "FF_URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
if exist "%FF_ZIP%" del /f /q "%FF_ZIP%" >nul 2>&1
if exist "%FF_DIR%" rmdir /s /q "%FF_DIR%" >nul 2>&1

where curl.exe >nul 2>&1
if not errorlevel 1 (
  curl.exe -L --fail --progress-bar -o "%FF_ZIP%" "%FF_URL%"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '%FF_URL%' -OutFile '%FF_ZIP%' -UseBasicParsing"
)

if not exist "%FF_ZIP%" (
  echo [!] Tai FFmpeg that bai. Hay kiem tra mang roi chay lai Cai_Dat.bat.
  pause
  exit /b 1
)

echo     Dang giai nen ffmpeg.exe va ffprobe.exe vao thu muc bin\...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%FF_ZIP%' -DestinationPath '%FF_DIR%' -Force; $ff = Get-ChildItem -Path '%FF_DIR%' -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1; $fp = Get-ChildItem -Path '%FF_DIR%' -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1; if (-not $ff -or -not $fp) { exit 1 }; Copy-Item -LiteralPath $ff.FullName -Destination 'bin\ffmpeg.exe' -Force; Copy-Item -LiteralPath $fp.FullName -Destination 'bin\ffprobe.exe' -Force"
if errorlevel 1 (
  echo [!] Khong tim thay ffmpeg.exe/ffprobe.exe sau khi giai nen.
  pause
  exit /b 1
)

del /f /q "%FF_ZIP%" >nul 2>&1
rmdir /s /q "%FF_DIR%" >nul 2>&1
echo     Da cai thanh cong bin\ffmpeg.exe va bin\ffprobe.exe!

:DONE
echo.
echo ============================================
echo   Hoan tat 100%! Chay Mo_PromptCut.bat de mo!
echo ============================================
pause
