"""FastAPI app + static mounts + uvicorn entry (python -m backend.main)."""
from __future__ import annotations

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from backend.config import FRONTEND_DIR, OUTPUT_DIR, PORT
from backend.api.routes import router

app = FastAPI(title="SpriteSheet Creator com IA")

app.include_router(router)
app.mount("/output", StaticFiles(directory=OUTPUT_DIR))
app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True))  # mounted LAST

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=PORT)
