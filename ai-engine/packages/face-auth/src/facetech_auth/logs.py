"""JSON logging to stderr, one object per line.

Each line has ts, level, logger, message and service, plus request_id during a
request and anything passed as ``extra={"fields": {...}}``. The level comes from
AMFATEC_LOG_LEVEL and defaults to info.
"""

import contextvars
import json
import logging
import os
import sys
import time

REQUEST_ID = contextvars.ContextVar("request_id", default=None)
LEVELS = {"debug", "info", "warning", "error", "critical"}


class JsonFormatter(logging.Formatter):
    def __init__(self, service):
        super().__init__()
        self.service = service

    def format(self, record):
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created))
        entry = {
            "ts": f"{stamp}.{int(record.msecs):03d}Z",
            "level": record.levelname.lower(),
            "logger": record.name,
            "message": record.getMessage(),
            "service": self.service,
        }
        request_id = REQUEST_ID.get()
        if request_id:
            entry["request_id"] = request_id
        fields = getattr(record, "fields", None)
        if isinstance(fields, dict):
            entry.update({k: v for k, v in fields.items() if k not in entry})
        if record.exc_info:
            entry["exception"] = self.formatException(record.exc_info)
        return json.dumps(entry, default=str, ensure_ascii=False)


def level():
    value = os.environ.get("AMFATEC_LOG_LEVEL", "info").lower()
    if value not in LEVELS:
        raise SystemExit("AMFATEC_LOG_LEVEL must be debug|info|warning|error|critical")
    return value


def configure(service):
    """Install the root handler. uvicorn's loggers propagate to it."""
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonFormatter(service))
    root = logging.getLogger()
    for existing in list(root.handlers):
        root.removeHandler(existing)
    root.addHandler(handler)
    root.setLevel(level().upper())
    return level()
