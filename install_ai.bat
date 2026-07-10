@echo off
setlocal
cd /d "%~dp0"

if not exist .venv (
    echo [SpriteSheet Creator] Criando ambiente virtual...
    python -m venv .venv
)

where nvidia-smi >nul 2>nul
if %errorlevel%==0 (
    echo [SpriteSheet Creator] GPU NVIDIA detectada — instalando PyTorch com CUDA...
    .venv\Scripts\python.exe -m pip install torch --index-url https://download.pytorch.org/whl/cu121
) else (
    echo [SpriteSheet Creator] Sem GPU NVIDIA — instalando PyTorch para CPU...
)

echo [SpriteSheet Creator] Instalando dependencias de IA (diffusers, transformers...).
echo Isso pode demorar varios minutos e ocupar alguns GB de disco.
.venv\Scripts\python.exe -m pip install -r requirements.txt

echo.
echo Pronto! Rode run.bat e use o botao "Baixar modelos de IA" na interface
echo para baixar os modelos (~7 GB, apenas na primeira vez).
pause
