"""Envelope encryption: each record gets its own AES-GCM key, wrapped by a
versioned key that may only be used for one purpose.

Keys are supplied by the caller. Missing keys are an error; none are generated.
"""

import base64
import json
import secrets

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .contracts import Unavailable


class KeyFailure(Unavailable):
    def __init__(self, code):
        super().__init__()
        self.code = code
        self.args = (code,)


class Keyring:
    def __init__(self, keys, active, *, purpose):
        if purpose not in {"template", "evaluation"}:
            raise ValueError("Explicit key purpose required")
        if (
            active not in keys
            or any(
                not isinstance(key, bytes) or len(key) != 32 for key in keys.values()
            )
            or any(
                not isinstance(version, str) or not version or len(version) > 80
                for version in keys
            )
        ):
            raise KeyFailure("KEY_UNAVAILABLE")
        self._keys, self.active, self.purpose = dict(keys), active, purpose

    def key(self, version, purpose):
        if purpose != self.purpose:
            raise KeyFailure("KEY_PURPOSE_DENIED")
        if version not in self._keys:
            raise KeyFailure("KEY_UNAVAILABLE")
        return self._keys[version]


# Schema 1 binds tenant, kind and id. Schema 2 also binds subject and owner, so a
# row moved to another subject or owner fails to open. Schema 1 rows stay readable
# until `admin rewrap` upgrades them. The schema number is authenticated, so a
# schema 2 row cannot be passed off as schema 1.
SCHEMA = 2
SCHEMAS = {1, 2}


class EnvelopeCipher:
    def __init__(self, keyring):
        self.keyring = keyring

    @property
    def active_version(self):
        return self.keyring.active

    def ready(self, required_versions=()):
        for version in {self.active_version, *required_versions}:
            self.keyring.key(version, self.keyring.purpose)
        return True

    @staticmethod
    def context(schema, tenant, kind, identity, subject=None, owner=None):
        fields = ["facetech-envelope", schema, tenant, kind, identity]
        if schema >= 2:
            if not all(isinstance(v, str) and v for v in (subject, owner)):
                raise KeyFailure("BINDING_REQUIRED")
            fields += [subject, owner]
        return json.dumps(fields, separators=(",", ":")).encode()

    @staticmethod
    def encode(value):
        return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()

    @staticmethod
    def decode(value):
        try:
            data = json.loads(value)
            if (
                set(data) != {"schema", "key_version", "wrapped", "ciphertext"}
                or type(data["schema"]) is not int
                or data["schema"] not in SCHEMAS
                or not isinstance(data["key_version"], str)
            ):
                raise ValueError()
            return data
        except (ValueError, TypeError, UnicodeError) as exc:
            raise KeyFailure("CIPHERTEXT_INVALID") from exc

    @staticmethod
    def encrypt(key, raw, aad):
        nonce = secrets.token_bytes(12)
        return base64.b64encode(nonce + AESGCM(key).encrypt(nonce, raw, aad)).decode()

    @staticmethod
    def decrypt(key, value, aad):
        try:
            raw = base64.b64decode(value, validate=True)
            return AESGCM(key).decrypt(raw[:12], raw[12:], aad)
        except (InvalidTag, ValueError, TypeError) as exc:
            raise KeyFailure("CIPHERTEXT_INVALID") from exc

    def seal(self, tenant, kind, identity, raw, *, subject, owner):
        version = self.active_version
        key = self.keyring.key(version, kind)
        context = self.context(SCHEMA, tenant, kind, identity, subject, owner)
        dek = secrets.token_bytes(32)
        return self.encode(
            {
                "schema": SCHEMA,
                "key_version": version,
                "wrapped": self.encrypt(
                    key, dek, context + b"/wrap/" + version.encode()
                ),
                "ciphertext": self.encrypt(dek, raw, context + b"/data"),
            }
        )

    def open(
        self, tenant, kind, identity, value, *, subject, owner, expected_version=None
    ):
        data = self.decode(value)
        version = data["key_version"]
        if expected_version is not None and version != expected_version:
            raise KeyFailure("CIPHERTEXT_INVALID")
        context = self.context(data["schema"], tenant, kind, identity, subject, owner)
        dek = self.decrypt(
            self.keyring.key(version, kind),
            data["wrapped"],
            context + b"/wrap/" + version.encode(),
        )
        return self.decrypt(dek, data["ciphertext"], context + b"/data")

    def rewrap(self, tenant, kind, identity, value, *, subject, owner):
        """Re-encrypt under the active key and current schema."""
        raw = self.open(tenant, kind, identity, value, subject=subject, owner=owner)
        return self.seal(tenant, kind, identity, raw, subject=subject, owner=owner)


class DataCipher(EnvelopeCipher):
    """A single-key cipher, used by tests."""

    def __init__(self, key, *, purpose="template"):
        super().__init__(Keyring({"v1": key}, "v1", purpose=purpose))


class Unkeyed:
    """For a service with no key for this purpose. Every operation fails."""

    active_version = None

    def ready(self, required_versions=()):
        raise KeyFailure("KEY_UNAVAILABLE")

    def seal(self, *args, **kwargs):
        raise KeyFailure("KEY_UNAVAILABLE")

    open = rewrap = seal
