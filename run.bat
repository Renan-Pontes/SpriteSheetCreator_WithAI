@echo off
setlocal
cd /d "%~dp0"

if not exist .venv (
    echo [SpriteSheet Creator] Criando ambiente virtual...
    python -m venv .venv
)

echo [SpriteSheet Creator] Instalando dependencias basicas...
.venv\Scripts\python.exe -m pip install -q -r requirements-core.txt

echo [SpriteSheet Creator] Iniciando servidor em http://localhost:8420 ...
start "" http://localhost:8420
.venv\Scripts\python.exe -m backend.main
