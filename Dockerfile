FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PDF2ZH_LIBRARY_DIR=/data \
    PDF2ZH_DOCKER_HOST=host.docker.internal
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 \
    && rm -rf /var/lib/apt/lists/*
COPY server/requirements.txt server/requirements.txt
RUN python -m pip install --disable-pip-version-check --no-cache-dir \
    -r server/requirements.txt "Flask>=3.1,<4" "pdf2zh_next==2.10.2" "BabelDOC==0.7.1"

COPY LICENSE NOTICE.md ./
COPY server/server.py server/
COPY server/utils/*.py server/utils/
COPY server/webui/ server/webui/
RUN groupadd --system library && useradd --system --create-home --gid library library \
    && mkdir -p /data && chown library:library /data
USER library
EXPOSE 8890
CMD ["python", "server/server.py", "--host", "0.0.0.0", "--port", "8890"]
