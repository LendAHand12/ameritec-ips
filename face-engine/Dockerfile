ARG BASE=python:3.12-slim@sha256:02108f5d322dd89f1c9e552442c25acb0543dfdbc455693a5599624f20d9155d

FROM ${BASE} AS runtime
LABEL amfatec.image=face-engine
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
# Every package, transitive ones too, must match a hash in the engine's lock.
COPY ai-engine/requirements-runtime.lock /tmp/requirements-runtime.lock
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements-runtime.lock
# face-auth draws the head-sequence parameters when CHALLENGE_POLICY asks for
# them; installed the way ai-engine's own Dockerfile does it.
COPY ai-engine/packages/face-auth /opt/face-auth
RUN pip install --no-cache-dir --no-deps --no-build-isolation /opt/face-auth \
 && pip uninstall -y setuptools
COPY ai-engine/engine/facetech_engine /app/facetech_engine
COPY ai-engine/deploy/amfatec/checks.json /app/checks.json
COPY face-engine/app.py /app/app.py
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin engine \
 && mkdir -p /var/log/face-engine && chown 10001:10001 /var/log/face-engine
USER 10001:10001
EXPOSE 9000
CMD ["python", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "9000", "--workers", "1", "--no-access-log"]

FROM runtime AS test
USER root
COPY ai-engine/requirements.lock /tmp/requirements.lock
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements.lock
COPY ai-engine/tests/fixtures/face.jpg /app/tests/face.jpg
COPY face-engine/tests /app/tests
USER 10001:10001
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"]
