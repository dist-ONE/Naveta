from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from backend.api.routes import router as api_router
from backend.api.ws import router as ws_router, lifespan
from backend.core.config import BASE_DIR

app = FastAPI(title="Naveta API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(api_router, prefix="/api")
app.include_router(ws_router, prefix="/ws")

app.mount("/", StaticFiles(directory=str(BASE_DIR / "frontend"), html=True), name="frontend")