# Build from the repository root: docker build -f cloud/Dockerfile .
# Stage 1 builds the website (frontend/), which the service serves itself.
FROM node:22-slim AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1
WORKDIR /app
COPY cloud/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY cloud/service.py cloud/relay.py ./
COPY --from=web /web/dist ./static
EXPOSE 8080
CMD ["sh", "-c", "exec uvicorn service:app --host 0.0.0.0 --port ${PORT:-8080}"]
