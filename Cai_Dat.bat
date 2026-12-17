@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   PhongCut Studio - Cai dat nhanh 1 click
echo ============================================

where uv >nul 2>&1
if errorlevel 1 (
  echo [1/3] Dang cai uv...
  powershell -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
)

set "UV_EXE=%USERPROFILE%\.local\bin\uv.exe"
if not exist "%UV_EXE%" set "UV_EXE=uv"

echo [2/3] Dang tao moi truong Python 3.11 + faster-whisper (CTranslate2 int8)...
"%UV_EXE%" venv --python 3.11 .venv
"%UV_EXE%" pip install --python .venv\Scripts\python.exe -r requirements.txt

echo [3/3] Kiem tra FFmpeg...
if not exist "bin\ffmpeg.exe" (
  where ffmpeg >nul 2>&1
  if errorlevel 1 (
    echo Khong tim thay ffmpeg.exe trong thu muc bin\ hoac PATH.
    echo Hay tai ffmpeg.exe + ffprobe.exe (gyan.dev essentials) va dat vao thu muc bin\.
  ) else (
    echo Da tim thay FFmpeg trong he thong!
  )
) else (
  echo Da co san bin\ffmpeg.exe!
)

echo.
echo Hoan tat! Hay chay Mo_PromptCut.bat de mo PhongCut Studio.
pause
