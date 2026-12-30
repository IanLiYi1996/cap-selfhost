FROM python:3.12-slim

# ffmpeg reads the recordings that keyframes are taken from.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ffmpeg \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml uv.lock ./

# Install locked production dependencies; --frozen fails the build if the
# lockfile is stale rather than silently re-resolving.
RUN pip install --no-cache-dir uv \
	&& uv export --frozen --no-dev --no-emit-project -o /tmp/requirements.txt \
	&& pip install --no-cache-dir -r /tmp/requirements.txt \
	&& rm /tmp/requirements.txt

# Meeting materials: LibreOffice turns Office files into PDF for page
# rendering, and the CJK fonts keep Chinese slides from rendering as boxes.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		libreoffice-writer-nogui libreoffice-impress-nogui libreoffice-calc-nogui \
		fonts-noto-cjk fonts-dejavu-core \
	&& rm -rf /var/lib/apt/lists/*

# Recognises voices people agreed to have remembered. The release tag is
# misspelled upstream.
ADD --checksum=sha256:4ff3f07cad88fb4697ecf3358ab5634f7217e8398b24bd6da43bf48dd3567423 \
	https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet152_LM.onnx \
	/models/
COPY MODEL_LICENSES.md /models/

COPY src ./src

CMD ["python", "-m", "src.main"]
